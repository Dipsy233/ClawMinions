# 工作区能力与快照参考

实现：[`src/capabilities/workspace/index.ts`](../../src/capabilities/workspace/index.ts)、[`src/adapters/attachments/index.ts`](../../src/adapters/attachments/index.ts)、[`src/adapters/snapshot/index.ts`](../../src/adapters/snapshot/index.ts)。工作区工具与内容寻址附件仓只依赖 Node 内置库（零第三方图像处理依赖），是编排防踩踏软边界而非 OS 安全沙箱。

共用工作区领域入口是 [`src/workspace/index.ts`](../../src/workspace/index.ts)：[`path-policy.ts`](../../src/workspace/path-policy.ts) 承载相对路径、保留目录与符号链接策略；[`file-errors.ts`](../../src/workspace/file-errors.ts) 承载工具与附件读取共用的面向模型文件错误说明。后者包含缺失文件时的协作提示，属于工作区语义，不放入业务无关的 `shared` 或 Node 平台层。

---

## 1. 路径边界、受控附件仓、写域与 CAS

- **保留目录与快照**：`localPath` 拒绝越出工作区、进入 `.git`/`.claw`/`.clawminions` 或经链接绕行（Windows 拒绝相对路径 `:`）。直接读取工作区图片保留相对路径；显式发送附件时，[内置仓](../../src/adapters/attachments/index.ts)按内容将文件暂存到 `.clawminions/attachments/<sha2>/<sha256>.<ext>`（原子写入，`0o600`）。可选 `.json` 伴随文件仅保留首个可用文件名，说明随消息而非文件存储。
- **输入与验证**：`snapshot(input, signal?)` 接受工作区相对路径或已暂存的引用。单件默认上限 8 MiB（`maxImageBytes` 同时限制图片与文本），图片须有 PNG/JPEG/GIF/WebP 文件头和正宽高，不做像素解码；文本要求有效 UTF-8 且无 TAB、LF、CR 以外的 C0/C1 控制字符，保存为 `.txt`（`text/plain`）。`resolveInput(path, { name?, caption?, signal? })` 是可信宿主入口，可导入外部图片或复用已暂存引用。`stageBytes` 仅接收图片。
- **按需读取**：短号 `att:<SHA-256 前 16 位小写 hex>` 在当前工作区唯一匹配时有效，歧义则报错，仍可用完整 `attachment://<sha256>.<ext>`。`open(input, signal?)` 一次返回已校验的暂存字节与引用；`inspect` 读取元数据，`readBytes` 也接受裸 ID，`toDataUrl` 仅处理图片并有界缓存。旧式自定义解析器未实现 `snapshot` 时，`send` 兼容原 `inspect` 契约，不保证固定工作区版本。
- **`writablePaths` 与 `protectedPaths`**：`write`/`edit` 对输入路径和工作区内链接解析出的实际路径都校验成员 `writablePaths` 及 `ctx.runtime.getGate()?.protectedPaths`，越界则发出 `workspace.denied` 并拒绝（不限制只读工具及 `shell` 内宿主机命令）。`!` 排除项优先，其中不含路径分隔符的通配排除项按任意层级文件名匹配，如 `["src/", "!*.test.ts"]` 会排除 `src/sub/a.test.ts`。
- **乐观并发冲突（`WorkspaceTracker` CAS）**：工作区内符号链接与 junction 别名共用目标文件的写队列、CAS 及写入归因路径。成员 `read`（及 `seedFiles`）登记当前读到的文件摘要（≤16 MiB 取 SHA-256，超过时取文件大小与 mtime；写后沿用相同规则）；若 `write`/`edit` 时文件已被其他成员或 `shell`/外部改动，发出 `workspace.conflict` 并拒绝，提示重新 `read`。`shell` 在 Git 仓库中通过 `git status --porcelain=v1 -z -uall` 对比前后状态，在写域内更新 `touchedFiles`。已删除且仍缺失的路径不重复归因；消失的脏记录会复查磁盘，以区分删除与恢复至干净状态。无 Git 基线时回退有界目录扫描（最多 5000 个文件），不完整的对比不登记。归因基于文件状态，不能区分所有同路径并发 shell 操作。

---

## 2. 六个工作区能力

`createWorkspaceCapabilities({ maxOutputChars = 16000, commandTimeoutMs = 120000, tracker?, attachments? })` 注册无前缀短名（通过 `aliases` 兼容 `workspace.*`）：

| 工具 | 只读 | 参数与核心行为 |
| :--- | :---: | :--- |
| `read` | 是 | `path, startLine?=1, endLine?, force?=false`；文本按 UTF-8 返回 `N\| ` 行号流（支持 ≤16 MiB 单次读+摘要复算、CRLF 归一）；反转行号区间自动交换并标记 `rangeSwapped: true`；同摘要重复读（含文本与图片 SHA-256）返回 `unchanged: true`（`force: true` 强制返回）；工作区相对路径、短号和完整暂存 URI 均可读；短号与完整 URI 共用同一已读记录，与工作区路径的 CAS 隔离。图片按魔数校验 PNG/JPEG/GIF/WebP、解析宽高并在历史中记录轻量 `image_ref`（单图上限 `MAX_WORKSPACE_IMAGE_BYTES = 8 MiB`，零 base64 落盘），行号仅用于文本；工作区图片和暂存图片均忽略 `startLine`/`endLine`，按整图读取 |
| `write` | 否 | `path, content`；同路径串行队列 → 写域/CAS 校验 → 同目录 `.claw-tmp-*` 临时文件写入 + 有界 `rename` 重试原子替换（与 `edit`、快照文件恢复共用 [平台重试逻辑](../../src/platform/atomic-files.ts)：仅 Windows 遇 `EPERM`/`EACCES`/`EBUSY` 时指数退避，最多重试 4 次；工作区写入从 10 ms 起，快照恢复从 20 ms 起；绝不退化为原位截断，重命名失败或取消时清理临时文件并保留原文件） |
| `edit` | 否 | `path, startLine?/endLine?/oldText?, newText?, replaceAll?, edits?`；≤16 MiB；支持无复抄行号编辑、多 hunk 行号倒序批处理、CRLF/智能引号/尾随空白/唯一缩进安全模糊回退（在 CRLF 文件中插入多行仍保留 CRLF；模糊替换不再改写同一行中未匹配的标点）、误粘 `"N\| "` 提示及近似行号定位（`findClosestLines` 取最多 3 个非标点特征锚点：首/最长/末行，附 ±4 行带行号上下文） |
| `ls` | 是 | `path?='.', recursive?=false`；跳过 `.git`/`.claw`/`.clawminions` 与 `.claw-tmp-*` 临时文件；对 `IGNORED_TREE_DIRS`（13 个构建/缓存目录：`node_modules`, `dist`, `build`, `coverage`, `.next`, `.turbo`, `.cache`, `.venv`, `venv`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `target`）在顶层保留列出目录项（`<dir>/`），仅在 `recursive: true` 递归遍历时跳过深入其子树；返回 `{ entries, count, truncated }` |
| `search` | 是 | `pattern, path?='.', regex?=false, caseSensitive?=false, glob?, maxMatches?=100`；跳过上述保留/忽略目录、>2 MiB 文件及二进制文件；每批最多并发读取 16 个文件，按遍历顺序逐行匹配，累计命中 `maxMatches` 即停止匹配 |
| `shell` | 否 | `command, timeoutMs?=120000`；每次采集归因基线时重新探测 Git 根目录，避免临时失败或后续初始化仓库导致长期误判；Windows 按序选用 Git Bash（`MSYS_NO_PATHCONV=1`）→ PowerShell（UTF-8）→ `cmd.exe`，非 Windows 用 `sh`；`cleanShellOutput` 剥离 ANSI 与 `\r` 进度条，stdout/stderr 各自按 `BoundedText` 保留头尾（包括未换行的超长行，跨块 CRLF 视为一次换行）；`AbortSignal`/超时终止命令树并等待清理（Windows `taskkill /T /F`，POSIX 独立进程组 `SIGKILL`）；主动脱离的进程不在保证范围内，管道占用另设收尾上限 |

对严格 Schema 网关的 `oldText: ""`、`startLine: 1`+`endLine: 0/1`、`endLine: 0`、`glob: ""`、`maxMatches: 0` 等占位参数自动容错。

---

## 3. 快照适配器（`createSnapshotAdapter`）

签名：`createSnapshotAdapter(workspace, mode: 'noop' | 'git-shadow', { maxSnapshots = 20, exclude? })`（`capture`/`restore`/`diff` 均接受 `AbortSignal`）。

- **`noop`**：仅内存生成校验 `noop-<UUID>`，不读写工作区；CLI 在 `noop` 模式下不注册 `snapshot`/`diff`/`restore` 工具。
- **`git-shadow`**：
  - 同进程内，同一工作区的所有内置实例按真实根路径共享串行队列（含符号链接和 junction 别名，Windows 忽略大小写）。`capture`（含淘汰）、`restore`、`diff` 按调用顺序执行，不同工作区可并行。`exclude` 和 `maxSnapshots` 仍按实例配置，每次捕获按调用者的上限淘汰工作区共享的旧快照。队列不协调其他进程或普通文件写入。
  - 工作区恰为 Git 根时，用空私有 `GIT_INDEX_FILE` + `git hash-object --no-filters` + `write-tree` 直接写入 Git 对象库（`kind: 'git-shadow'`），并经单次 `git cat-file --batch` 流式读取已入库 blob 计算一致的 SHA-256，**不创建普通 commit、不切分支、不触碰用户 `index`、保留原始 CRLF**，`.clawminions/snapshots/<id>/` 仅存 `manifest.json`（含 `entry.blob`）；每次 Git 命令上限 30s、文本 stdout 上限 16 × 1024² 个 UTF-16 码元（blob 内容走流式读取）。
  - 非 Git 目录或子目录回退文件备份（`kind: 'backup'`）；两种存储的 `manifest.json` 均限制为 16 MiB，超限则捕获失败且不淘汰旧快照；捕获成功后按 `maxSnapshots`（默认 20，`0` 关闭淘汰）自动淘汰最旧快照目录。
  - **排除规则**：固定跳过 `.git`/`.claw`/`.clawminions`、`node_modules`/`dist`/`build`/`coverage`/`.next`/`.turbo`/`.cache`/`.venv`/`venv`/`__pycache__`/`.pytest_cache`/`.mypy_cache`、`.claw-tmp-*`、`.env*`（`.env.example` 除外）、`*.pem`/`*.key`/`*.log`/`*.tsbuildinfo`、`claw.config.local.json` 及 `exclude` 额外项。
  - **`restore(id, signal?, paths?)`**：先校验 `manifest.json` 及范围内全部普通文件的快照 SHA-256（Git 暂存待替换的 blob，备份模式直接使用备份文件），校验通过后再清理和逐文件原子替换（普通文件覆盖采用同目录临时文件；整个恢复操作不是原子事务）；传 `paths` 时仅局部恢复指定路径（Windows 忽略大小写查找，写回采用快照原名），保留文件名空白（Windows 拒绝尾点或尾空格歧义路径）并预检父目录，拒绝沿符号链接或 junction 进入其他目录，不删除工作区其他新增文件；`diff(id)` 返回 `A/M/D` 路径摘要，超出 14,000 字符时保留首尾各 7,000 字符并另加截断提示。外部 shell/网络副作用不可回滚。
