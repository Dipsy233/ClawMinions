use serde::Serialize;
use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct BridgeProcess {
    child: Child,
    stdin: ChildStdin,
    workspace: String,
}

struct BridgeState {
    inner: Arc<Mutex<Option<BridgeProcess>>>,
    active_gen: Arc<AtomicU64>,
}

impl Default for BridgeState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(None)),
            active_gen: Arc::new(AtomicU64::new(0)),
        }
    }
}
#[derive(Serialize)]
struct BridgeStatus {
    running: bool,
    workspace: Option<String>,
}

fn find_upwards<F>(start: &Path, predicate: F) -> Option<PathBuf>
where
    F: Fn(&Path) -> Option<PathBuf>,
{
    let mut cur = Some(start);
    while let Some(dir) = cur {
        if let Some(found) = predicate(dir) {
            return Some(found);
        }
        cur = dir.parent();
    }
    None
}

/// Strip Windows verbatim prefix (`\\?\C:\...` -> `C:\...`, `\\?\UNC\...` -> `\\...`)
/// because Node.js's ESM/CJS main-module resolver fails on `\\?\` prefixed paths.
fn normalize_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", rest));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn resolve_bridge_paths(app: &AppHandle) -> Result<(PathBuf, Option<PathBuf>, String), String> {
    let mut resource_roots: Vec<PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        let clean_res = normalize_path(res_dir);
        resource_roots.push(clean_res.join("resources"));
        resource_roots.push(clean_res);
    }
    if let Ok(exe) = std::env::current_exe() {
        let clean_exe = normalize_path(exe);
        if let Some(parent) = clean_exe.parent() {
            resource_roots.push(parent.join("resources"));
            resource_roots.push(parent.to_path_buf());
        }
    }

    let node_bin = std::env::var("CLAW_NODE_BIN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
            resource_roots
                .iter()
                .map(|r| normalize_path(r.join("runtime").join(bin_name)))
                .find(|p| p.is_file())
                .map(|p| p.to_string_lossy().to_string())
        })
        .unwrap_or_else(|| "node".to_string());

    if let Ok(env_bridge) = std::env::var("CLAW_DESKTOP_BRIDGE") {
        let p = normalize_path(PathBuf::from(env_bridge));
        if p.is_file() {
            let cli = std::env::var("CLAW_CLI_ENTRY")
                .ok()
                .map(|v| normalize_path(PathBuf::from(v)));
            return Ok((p, cli, node_bin));
        }
    }

    // 1. Packaged Tauri resource_dir or adjacent resources/ folder
    for root in &resource_roots {
        let candidate = normalize_path(root.join("bridge").join("server.mjs"));
        if candidate.is_file() {
            let cli = std::env::var("CLAW_CLI_ENTRY")
                .ok()
                .map(|v| normalize_path(PathBuf::from(v)))
                .filter(|p| p.is_file())
                .or_else(|| {
                    let sdk = normalize_path(root.join("clawminions-sdk.mjs"));
                    if sdk.is_file() { Some(sdk) } else { None }
                });
            return Ok((candidate, cli, node_bin));
        }
    }

    // 2. Development workspace fallback (walk upwards from cwd / exe)
    let mut search_roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        search_roots.push(normalize_path(cwd));
    }
    if let Ok(exe) = std::env::current_exe() {
        let clean_exe = normalize_path(exe);
        if let Some(parent) = clean_exe.parent() {
            search_roots.push(parent.to_path_buf());
        }
    }

    let bridge_script = search_roots
        .iter()
        .find_map(|root| {
            find_upwards(root, |dir| {
                let a = dir.join("bridge").join("server.mjs");
                if a.is_file() {
                    return Some(normalize_path(a));
                }
                let b = dir.join("desktop").join("bridge").join("server.mjs");
                if b.is_file() {
                    return Some(normalize_path(b));
                }
                None
            })
        })
        .ok_or_else(|| {
            "未找到桌面运行桥接文件 (resources/bridge/server.mjs)。请确认安装包完整或先构建项目。"
                .to_string()
        })?;

    let cli_entry = std::env::var("CLAW_CLI_ENTRY")
        .ok()
        .map(|v| normalize_path(PathBuf::from(v)))
        .filter(|p| p.is_file())
        .or_else(|| {
            bridge_script
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.parent())
                .map(|repo| normalize_path(repo.join("dist").join("index.js")))
                .filter(|p| p.is_file())
        });

    Ok((bridge_script, cli_entry, node_bin))
}

fn terminate_bridge_process(mut proc: BridgeProcess) {
    let _ = writeln!(proc.stdin, r#"{{"id":"_shutdown","method":"shutdown"}}"#);
    let _ = proc.stdin.flush();
    drop(proc.stdin);

    // Leave time for LAN shutdown and the host's 1.5s graceful + 0.5s forced worker stop.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        match proc.child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            Err(_) => break,
        }
    }
    let _ = proc.child.kill();
    let _ = proc.child.wait();
}

fn stop_bridge_inner(slot: &mut Option<BridgeProcess>) {
    if let Some(proc) = slot.take() {
        terminate_bridge_process(proc);
    }
}

#[tauri::command]
fn get_default_workspace() -> String {
    if let Ok(ws) = std::env::var("CLAW_WORKSPACE") {
        let trimmed = ws.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_dir() {
            return trimmed.to_string();
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let cwd = normalize_path(cwd);
        // When invoked via `tauri dev` inside desktop/ or desktop/src-tauri/, default to repo root
        if cwd.ends_with("src-tauri") {
            if let Some(root) = cwd.parent().and_then(|p| p.parent()) {
                return root.to_string_lossy().to_string();
            }
        }
        if cwd.ends_with("desktop") {
            if let Some(root) = cwd.parent() {
                return root.to_string_lossy().to_string();
            }
        }
        // When double-clicked as a standalone desktop app, avoid opening the app install folder or System32
        let exe_dir = std::env::current_exe()
            .ok()
            .map(normalize_path)
            .and_then(|p| p.parent().map(|d| d.to_path_buf()));
        let cwd_lower = cwd.to_string_lossy().to_lowercase();
        let is_install_or_sys = exe_dir.as_deref() == Some(cwd.as_path())
            || cwd == Path::new("/")
            || cwd_lower.contains("\\system32")
            || cwd_lower.contains("\\program files");
        if !is_install_or_sys {
            return cwd.to_string_lossy().to_string();
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        if Path::new(&home).is_dir() {
            return home;
        }
    }
    ".".to_string()
}

#[tauri::command]
fn bridge_status(state: State<'_, BridgeState>) -> BridgeStatus {
    let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    let is_dead = guard
        .as_mut()
        .map(|proc| !matches!(proc.child.try_wait(), Ok(None)))
        .unwrap_or(false);
    if is_dead {
        let _ = guard.take();
    }
    match guard.as_ref() {
        Some(proc) => BridgeStatus {
            running: true,
            workspace: Some(proc.workspace.clone()),
        },
        None => BridgeStatus {
            running: false,
            workspace: None,
        },
    }
}

#[tauri::command]
fn bridge_stop(state: State<'_, BridgeState>) -> Result<(), String> {
    let taken = {
        let mut guard = state.inner.lock().map_err(|_| "Bridge lock poisoned".to_string())?;
        state.active_gen.fetch_add(1, Ordering::SeqCst);
        guard.take()
    };
    if let Some(proc) = taken {
        terminate_bridge_process(proc);
    }
    Ok(())
}

#[tauri::command]
fn bridge_start(
    app: AppHandle,
    state: State<'_, BridgeState>,
    workspace: String,
    force_restart: Option<bool>,
) -> Result<BridgeStatus, String> {
    let trimmed = workspace.trim();
    if trimmed.is_empty() || !Path::new(trimmed).is_dir() {
        return Err(format!("Workspace directory does not exist: {}", trimmed));
    }
    let force = force_restart.unwrap_or(false);
    let (bridge_script, cli_entry, node_bin) = resolve_bridge_paths(&app)?;

    let mut guard = state.inner.lock().map_err(|_| "Bridge lock poisoned".to_string())?;
    if !force {
        let alive = guard
            .as_mut()
            .map(|proc| matches!(proc.child.try_wait(), Ok(None)))
            .unwrap_or(false);
        if alive {
            if let Some(proc) = guard.as_mut() {
                if proc.workspace != trimmed {
                    let message = serde_json::json!({
                        "id": "_select_workspace",
                        "method": "selectWorkspace",
                        "params": { "workspace": trimmed, "emitReady": true },
                    });
                    let line = serde_json::to_string(&message).map_err(|e| e.to_string())?;
                    writeln!(proc.stdin, "{}", line)
                        .map_err(|e| format!("Failed selecting workspace: {}", e))?;
                    proc.stdin
                        .flush()
                        .map_err(|e| format!("Failed flushing workspace selection: {}", e))?;
                    proc.workspace = trimmed.to_string();
                }
                return Ok(BridgeStatus {
                    running: true,
                    workspace: Some(proc.workspace.clone()),
                });
            }
        }
    }

    // Dead child or explicit force_restart -> clean up before respawning Host
    if guard.is_some() {
        state.active_gen.fetch_add(1, Ordering::SeqCst);
        stop_bridge_inner(&mut guard);
    }

    let my_gen = state.active_gen.fetch_add(1, Ordering::SeqCst) + 1;

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&bridge_script)
        .arg("--workspace")
        .arg(trimmed)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(cli_path) = cli_entry {
        cmd.arg("--cli-entry").arg(cli_path);
    }

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start Node bridge ({}): {}", node_bin, e))?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to attach bridge stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to attach bridge stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to attach bridge stderr".to_string())?;

    let app_out = app.clone();
    let gen_out = Arc::clone(&state.active_gen);
    let inner_out = Arc::clone(&state.inner);
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if gen_out.load(Ordering::SeqCst) != my_gen {
                break;
            }
            let trimmed_line = line.trim();
            if trimmed_line.is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(trimmed_line) {
                Ok(val) => {
                    let _ = app_out.emit("claw://message", val);
                }
                Err(_) => {
                    let _ = app_out.emit("claw://stderr", trimmed_line.to_string());
                }
            }
        }
        let mut owned_exit = None;
        let mut should_emit_exit = false;
        if let Ok(mut slot) = inner_out.lock() {
            if gen_out.load(Ordering::SeqCst) == my_gen {
                owned_exit = slot.take();
                should_emit_exit = true;
            }
        }
        if let Some(mut proc) = owned_exit {
            let _ = proc.child.wait();
        }
        if should_emit_exit && gen_out.load(Ordering::SeqCst) == my_gen {
            let _ = app_out.emit("claw://exit", serde_json::json!({ "closed": true }));
        }
    });

    let app_err = app.clone();
    let gen_err = Arc::clone(&state.active_gen);
    std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            if gen_err.load(Ordering::SeqCst) != my_gen {
                break;
            }
            if !line.trim().is_empty() {
                let _ = app_err.emit("claw://stderr", line);
            }
        }
    });

    *guard = Some(BridgeProcess {
        child,
        stdin,
        workspace: trimmed.to_string(),
    });

    Ok(BridgeStatus {
        running: true,
        workspace: Some(trimmed.to_string()),
    })
}
#[tauri::command]
fn bridge_send(state: State<'_, BridgeState>, message: Value) -> Result<(), String> {
    let mut guard = state.inner.lock().map_err(|_| "Bridge lock poisoned".to_string())?;
    let proc = guard
        .as_mut()
        .ok_or_else(|| "ClawMinions bridge is not running".to_string())?;
    let line = serde_json::to_string(&message).map_err(|e| e.to_string())?;
    writeln!(proc.stdin, "{}", line).map_err(|e| format!("Failed writing to bridge: {}", e))?;
    proc.stdin
        .flush()
        .map_err(|e| format!("Failed flushing bridge stdin: {}", e))?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(BridgeState::default())
        .invoke_handler(tauri::generate_handler![
            get_default_workspace,
            bridge_status,
            bridge_start,
            bridge_stop,
            bridge_send
        ])
        .build(tauri::generate_context!())
        .expect("error while building ClawMinions Desktop");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BridgeState>() {
                let taken = state.inner.lock().ok().and_then(|mut guard| {
                    state.active_gen.fetch_add(1, Ordering::SeqCst);
                    guard.take()
                });
                if let Some(proc) = taken {
                    terminate_bridge_process(proc);
                }
            }
        }
    });
}
