# ClawMinions

[![npm version](https://img.shields.io/npm/v/clawminions.svg)](https://www.npmjs.com/package/clawminions)
[![CI](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml/badge.svg)](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English | [简体中文](README.zh-CN.md)

**ClawMinions** is a lightweight, dynamically delegated multi-agent orchestration runtime, interactive CLI/TUI, **Tauri v2 Desktop App**, and **LAN Mobile Companion** built with **TypeScript / Node.js 22+** (`v0.4.0`, **zero third-party runtime dependencies** in the core runtime).

Give a goal to the initial entry node (`orchestrator` / Root Minion), and it decides at runtime whether to handle the task directly or assemble an autonomous crew—assigning model aliases, capabilities, and `writablePaths` file boundaries while executing concurrently via an event-driven mailbox.

---

## Screenshots

### Interactive Crew Triage & Clarification (Built-in Desktop Demo)
> No API key required: every member has a track, blocks are work and connectors are messages. When the lead needs a decision it asks with quick-pick options, and time stops until you answer.

![ClawMinions Desktop Demo - Crew Triage & Clarification](docs/show1.png)

### Scrub the Tracks to Any Moment
> Click or drag on the tracks and the team messages, file changes and previews below go back to that moment, without touching the run in progress.

![ClawMinions Desktop - Tracks & File Changes](docs/show2.png)

### Delivery & Run Ledger
> Elapsed time, speedup, rework and cost of a run, with working time and tokens per member; **团队结构** (team structure) shows hierarchy, waits and write scopes. Light and dark appearances are included.

![ClawMinions Desktop - Delivery & Run Ledger](docs/show3.png)

---

## Core Features

- **Dynamic Crew Orchestration & Delegation**: No hardcoded role pipelines or single-agent pass-through wrappers. Supports atomic crew creation via `spawn_team` (shared `brief`, team or individual `seedFiles`, `sharedCapabilities` plus per-member grants, peer links, and `waitFor` dependencies), recursive `delegable` capabilities, `standby` sleep, dependency aggregation (`waitFor` / `waitMode: "all" | "any"`), peer rework loops (`send` + `wait`), `stepBack` to yield after spawning, and per-member controls (`stop` / in-place `retry` / manual `compact`). Members with `send` and `"user"` contact can reply directly via `send({ to: "user", content })`.
- **Explicit mailbox protocol**: `send` delivers a message without ending the sender's wake. `wait` and `waitFor` track the target's normal `sleep()` event, not assistant text or incoming mail. Messages queue while waiting; busy members read new mail between tool batches and the next model request. Assistant text can appear in a member’s history and audit logs but is not sent to peers or users. `sleep()` ends one wake, not the whole run.
- **Event-Driven Scheduling & KV Prefix Caching**: Idle and waiting minions consume zero tokens. Preserves static `messages[0]` system prefixes and fixed-stride wire folding for cloud KV prefix caching, plus automatic (90% window threshold) and manual member-level context compaction (`compact.json`). **Cache hit rates and cost estimates strictly reflect cloud API usage metrics**, with optional cache-weighted token budgets (`cachedInputTokens × 0.2`).
- **Workspace Isolation, Recovery & Multimodal Images**: Per-minion `writablePaths` boundaries and optimistic concurrency conflict detection (`WorkspaceTracker` CAS), atomic temp-file writes with fuzzy edit fallback, optional `git-shadow` zero-duplicate-copy snapshots, `AcceptanceGate.protectedPaths` checks for `write` and `edit`, and a lazy content-addressed `image_ref` multimodal pipeline across CLI (`--attach`), TUI (`/attach`, `/paste`, drag-and-drop), Desktop, and Mobile (zero base64 stored in `events.jsonl` or `state.json`).
- **Multi-Protocol Models, Plugins, MCP & Skills**: Zero-dependency streaming SSE adapter natively supporting `openai-chat`, `openai-responses`, `anthropic-messages`, and `google-gemini` (mixable per alias inside a single `models` profile, with live thinking/text deltas, SSE idle-timeout recovery, custom `headers`, opt-in pricing, and secret redaction), lazy `stdio` / Streamable HTTP MCP bridge, on-demand `SKILL.md` skills, layered `AGENTS.md` instructions, and `ClawPlugin` hot-reloading (`/reload`, `setModelFetch` request hooks, and scoped plugin configs).
- **Multi-Surface Experience (TUI · Desktop · LAN Mobile)**:
  - **Interactive TUI**: Zero-dependency terminal UI (`inline` conversation stream + `--dashboard` 4-panel view, 23 `/` commands, `@file` completion, `!cmd` shell shortcuts, `/attach` & clipboard `/paste`, `en`/`zh` × `ship`/`plain` packs, and themes), plus `watch` and offline concurrency Gantt reports via `trace --html`.
  - **Tauri v2 + React 19 Desktop App** ([desktop/README.md](desktop/README.md)): Long-lived multi-workspace Host (switching workspaces never kills active runs or LAN connections), visual model profile manager (upstream `/models` fetch), 4-room IM UI with collapsible thinking/tool trace cards, quote-reply & multi-recipient pills, `Ctrl+F` search, live Artifacts drawer (`Preview` / `Diff` / `Trace`), `.clawrun.json` archive export/import, and built-in no-key Demo.
  - **Capacitor 7 + React 19 LAN Mobile Companion** ([mobile/README.md](mobile/README.md)): Signed Android APK & zero-install QR mobile web page hosted by the Desktop LAN gateway, with Bearer token pairing, SSE reconnect/replay, multi-workspace `sessionKey` routing, image upload/preview, and per-member controls.

```mermaid
flowchart TB
    User["👤 User (CLI / TUI · Desktop App · LAN Mobile)"]
    Root["🧠 Initial Coordinator (orchestrator)\nTriage · Solo or Crew · Dynamic Delegation · Fallback Supervision"]

    subgraph Org["Dynamic Multi-Agent Runtime (Concurrent · Sleep-by-Default · Mailbox-Driven)"]
        Lead["Sub-Lead / Manager\n(Optional delegation & user contact)"]
        Workers["Frontline Workers\n(Parallel execution with scoped file writes)"]
    end

    User <-->|"Goal · Attachments · Clarifications"| Root
    Root -->|"Spawn · Delegate · Hand Off"| Org
    Lead <-->|"Mailbox / waitFor dependencies"| Workers
    User <-->|"Direct messages with connected members"| Org
```

---

## Quick Start

### Requirements

- **Node.js >= 22** (required for npm install or running from source; prebuilt Desktop, Android, and standalone CLI releases bundle their own runtime)

### Option A: Prebuilt Releases (Desktop · Android · Standalone CLI)

Download ready-to-run artifacts from [GitHub Releases](https://github.com/Dipsy233/ClawMinions/releases):
- **Desktop App**: Portable ZIP (`clawminions-desktop-v*-windows-x64.zip`) or Windows NSIS installer (`ClawMinions_*_x64-setup.exe`)
- **Android Companion**: Signed release APK (`clawminions-v*-android-release.apk`)
- **Standalone CLI**: Platform release archive (`clawminions-v*-<platform>-<arch>.zip/.tar.gz`), self-updatable via `clawminions update`

### Option B: Install CLI via npm

```powershell
# Install globally from npm
npm install -g clawminions

# Or run directly without global installation
npx clawminions

# Or install globally from a local clone
npm run build
npm install -g .
```

### Option C: Run & Develop from Source

```powershell
npm install
npm run build    # Compile dist/ and single-file bundle
npm run check    # Run TypeScript typecheck + unit tests
npm test -- tests/debug    # Offline black-box tests: production backend, local model endpoint
npm run demo     # Run offline deterministic demo (no API key required; writes to .clawminions/experiments/)
```

For [backend debugging](docs/reference/TESTING.md#debug), use `npm run -s debug -- --workspace ./scratch "Your goal"` or call `openDebugSession` in-process. Both use your configured model and real tools, without the terminal UI.

### Option D: Unified Packaging (`npm run pack`)

```powershell
npm run pack -- --target=cli       # CLI library + single-file bundle (dist/)
npm run pack -- --target=release   # Standalone CLI archives (release/)
npm run pack -- --target=desktop   # Tauri desktop portable build (or add --installer)
npm run pack -- --target=android   # Capacitor Android APK (mobile/artifacts/ + release/)
npm run pack -- --target=all       # Build release + desktop + android (supports --skip-android / --force)
```

---

## Configuration & Extension Directories

Without `--config`, ClawMinions automatically initializes and scans global `~/.clawminions/` (override via `CLAWMINIONS_DIR`) and project `<workspace>/.clawminions/` (project entries override global entries with the same ID). All JSON config files support **JSONC** (`//`, `/* */` comments and trailing commas):

```text
~/.clawminions/ or <workspace>/.clawminions/
├── .env              # Optional environment variables (never overrides existing env vars)
├── AGENTS.md         # Optional layered instructions (merged from ~/.clawminions, .clawminions, and workspace root)
├── models/*.json(c)  # Model profiles (top-level defaults + per-alias overrides, mixed protocols, /model switcher)
├── compact.json      # Automatic context summaries (90% by default, request count trigger off)
├── limits.json       # Optional token/turn/step caps (0 = unlimited by default), concurrency, timeouts, and snapshot policy
├── settings.json     # Active model profile and scoped plugin / MCP / skill enablement state
├── plugins/          # Custom plugins (*.mjs/*.js or subdirectories with tools, commands, and hooks)
├── mcp/              # MCP server configs (*.json(c) or mcp.json, supports ${ENV} interpolation)
└── skills/           # Skills (skills/<name>/SKILL.md, loaded on demand via skill or /skill:<name>)
```

> Legacy `claw.config.local.json` and `.claw/` directories are automatically migrated on startup. For scripted or deterministic runs, you can also pass `--config <path>` explicitly (see [claw.config.example.json](claw.config.example.json)) to skip directory auto-discovery.

---

## Common Commands & Interactive Usage

```powershell
# Enter interactive standby TUI (/attach /paste /model /budget /plugins /mcp /skills /resume /trace /update)
clawminions

# Run a goal with a named model profile (and optional image attachments)
clawminions --model default --attach mockup.png "Implement this layout"

# Run with an explicit single-file config (ideal for scripts or isolated runs)
clawminions --config claw.config.local.json --workspace . "Your task goal"

# Resume across processes (clarifications, stopped runs, or follow-up turns)
clawminions resume latest "Clarification answer or follow-up goal"

# Watch an active run or preview the TUI offline without API keys
clawminions watch latest
clawminions watch mock              # Default inline conversation view
clawminions watch mock --dashboard  # Full-screen 4-panel dashboard

# Export concurrency swimlane & KV cache trace report
clawminions trace latest --html report.html

# Check for or install GitHub Releases updates
clawminions update --check
```

### Key CLI Flags

| Flag | Description |
| :--- | :--- |
| `--model <profile>` | Select model profile from `models/<profile>.json(c)` |
| `--config <path>` | Explicit single-file config mode (bypasses `~/.clawminions/` scan) |
| `--workspace <path>` | Set workspace root directory (defaults to current directory) |
| `--attach <path>` | Attach an image (`PNG`/`JPEG`/`GIF`/`WebP`) to the initial prompt or `resume` follow-up (repeatable) |
| `--snapshot noop\|git-shadow` | Snapshot mode (default `noop`; enable `git-shadow` for rollback support) |
| `--max-tokens <N>` | Override cache-weighted token budget cap for this run (`0` = unlimited) |
| `--dashboard` / `--plain` / `--verbose` | Switch to 4-panel dashboard, plain text output, or live event stream to `stderr` |
| `--skin <theme\|path>` / `--avatar <preset>` | Select TUI theme (`reef` / `pink` / `yellow` / `green` / JSON path) and avatar preset |

Inside the interactive TUI, type `/` to open the command palette (`/attach`, `/paste`, `/model`, `/budget`, `/stop`, `/new`, `/resume`, `/plugins`, `/mcp`, `/skills`, `/reload`, `/trace`, `/update`, `/style` (`ship` / `plain`), `/language` (`en` / `zh`), `/theme`, etc.).

Each run records structured events (`events.jsonl`), human-readable logs (`run.log`), compact metadata (`meta.json`), checkpoint state (`state.json`), and aggregated metrics (`summary.json`) under `<workspace>/.clawminions/runs/<runId>/`, and supports portable `.clawrun.json` archive export/import.

---

## Current Scope & Limitations

- **Local-First Multi-Surface Runtime**: Ships CLI/TUI, TypeScript SDK, a **Tauri v2 Desktop App** ([desktop/README.md](desktop/README.md)), and a **LAN Mobile Companion** ([mobile/README.md](mobile/README.md)) served via a local Bearer-authenticated HTTP/SSE gateway on the desktop host (plus offline `trace --html` reports). It is not a remote cloud multi-tenant SaaS scheduler.
- **Soft Orchestration Boundaries, Not an OS Sandbox**: Capability grants and `writablePaths` reduce context noise and prevent concurrent write conflicts, but do not replace OS or container isolation; `shell` and external network side effects cannot be rolled back by file snapshots.
- **4 Native Protocols + Plugin Extensibility**: `OpenAIAdapter` natively supports `openai-chat` (default), `openai-responses`, `anthropic-messages`, and `google-gemini` over HTTP/SSE; custom protocols or external CLI runners can be wired via `ClawPlugin` (`ModelAdapter` / `Runner` / `setModelFetch`).

---

## Documentation

- [Documentation Index](docs/README.md) (Chinese)
- [Developer Guide](docs/DEVELOPER_GUIDE.md): Source file map, config defaults, event/ledger schema, and extension architecture.
- [Plugin & Extension Guide](docs/reference/PLUGINS_EXTENSIONS.md): `ClawPluginAPI` reference, modular templates, and plugin testing.
- [Module References](docs/reference/CORE.md): [Core Runtime](docs/reference/CORE.md) · [Shared Layer](docs/reference/SHARED.md) · [Models & Tool Loop](docs/reference/MODELS.md) · [Workspace & Snapshots](docs/reference/WORKSPACE_SNAPSHOTS.md) · [TUI](docs/reference/TUI.md) · [Desktop](docs/reference/DESKTOP.md).
- [Implementation Contract](docs/IMPLEMENTATION_CONTRACT.md): Cross-module invariants and verification commands.
- [Offline Demos](experiments/README.md): Deterministic offline mechanism checks (`npm run demo`).
- [Desktop App Guide](desktop/README.md): Tauri v2 + React 19 desktop frontend build, packaging, and usage.
- [Mobile App Guide](mobile/README.md): Capacitor 7 + React 19 LAN companion mobile app structure and Android build.
- [CHANGELOG.md](CHANGELOG.md): Release history.
- [LICENSE](LICENSE): MIT License.
