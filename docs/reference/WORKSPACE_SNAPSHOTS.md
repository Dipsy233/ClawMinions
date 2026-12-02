# 工作区能力与快照适配器参考

本文按当前实现说明行为，不把设计目标当作已实现保证。两模块只依赖 Node.js 内置库及核心接口，没有第三方运行时依赖。

## 1. 源码与边界

| 文件 | 职责 |
| --- | --- |
| [workspace/index.ts](../../src/capabilities/workspace/index.ts) | 六个工作区 capability（read/write/edit/list/search/shell）、`BoundedText`、`shellEnvironmentSummary`、文件路径检查、同路径内存串行队列、shell 生命周期 |
| [snapshot/index.ts](../../src/adapters/snapshot/index.ts) | noop、私有 Git 索引/树加本地备份、非 Git 备份、恢复与差异摘要 |
| [types/index.ts](../../src/core/types/index.ts) | `CapabilityDefinition`、`Capability`、`CapabilityContext`、`SnapshotAdapter` 抽象 |
| [workspace.test.ts](../../tests/workspace.test.ts) | 独立文件、shell 与快照回归测试 |

`Capability.execute(args, context)` 接收 `Record<string, unknown>`，返回 `Promise<unknown>`；本模块实际返回下文所列普通对象。`CapabilityContext` 含 `minionId`、`workspace`、`signal: AbortSignal`、`runtime: RuntimePort` 与 `emit(event)`。工作区工具使用 `workspace` / `signal`，不直接操作组织或发送 telemetry；调用层的事件见 [模型执行参考](MODELS.md) 与 [核心参考](CORE.md)。

> [!WARNING]
> 路径检查是减少误操作的便利边界，不是安全沙箱。shell 以宿主用户身份运行，有宿主访问权限；文件检查也不防御并发替换路径、硬链接等恶意环境。框架未提供 OS 容器、权限降级或审批系统。

## 2. 工作区能力工厂

```ts
import { createWorkspaceCapabilities } from './src/capabilities/workspace/index.js';

const capabilities = createWorkspaceCapabilities({
  maxOutputChars: 16_000,
  commandTimeoutMs: 120_000,
});
```

导出签名：

```ts
createWorkspaceCapabilities(options?: {
  maxOutputChars?: number;
  commandTimeoutMs?: number;
}): Capability[]
```

| 选项 | 默认 | 校验与用途 |
| --- | ---: | --- |
| `maxOutputChars` | `16000` | 正的 JavaScript 安全整数；每个文本收集器保留的正文字符数，不含截断标记 |
| `commandTimeoutMs` | `120000` | 正的安全整数；shell 默认超时，单次调用可用 `timeoutMs` 覆盖 |

校验不提供额外的定时器最大值保护；请使用 Node.js 定时器支持的实际范围，不要传入极大超时。计数单位是 JavaScript 字符串长度（UTF-16 code unit），不是字节或 token。

所有 capability 的参数 schema 都是：`type: 'object'`、具体 `properties` / `required`、`additionalProperties: false`。字符串属性 schema 只有 `type: 'string'`，不隐含 `minLength`。正整数属性 schema 是 `{ type: 'integer', minimum: 1 }`。执行函数不运行通用 JSON Schema 验证器；它显式检查必需字符串和整数，不能把 schema 当作所有非法输入都会被拒绝的保证。例如可选布尔值只有严格 `=== true` 才启用；其他值虽不符合 schema，但直接调用时通常视为未启用。

### 2.1 文件路径规则

文件 read/write/edit 与 list 起始路径使用同一个 `localPath`：

1. `realpath(context.workspace)` 得到实际根目录，再用 `path.resolve(root, input)` 解析输入；允许根内绝对路径和相对路径。
2. 拒绝解析到根目录外的路径；拒绝任何 `.git` 路径分段。Windows 对 `.git` 比较不区分大小写，并拒绝相对路径中含 `:` 的备用数据流形式。
3. 对目标或最近已存在的祖先调用 `realpath`，拒绝符号链接解析到根外或 `.git` 的情况。仅 `ENOENT` 时向上寻找祖先；其他文件系统错误直接抛出。
4. 返回原解析路径用于后续操作，而非将路径锁定或隔离。根内普通符号链接可被文件操作跟随，仍有检查与使用之间的竞态。

`workspace.read`、`workspace.edit` 的目标文件和 `workspace.list` 的目录不存在（ENOENT）时，错误改写为 `Not found: <path>. If another minion is expected to create it, end this turn (reply without tool calls) and wait for its message instead of polling.`，提示模型结束本轮、等消息，而不是在同一次 wake 里反复读取。不存在的工作区根、权限不足、对目录读文件等其他情况保留 Node.js 文件系统错误。write 会创建父目录，但不会替创建工作区根本身。

### 2.2 `workspace.read`

| 参数 | 必需 | 默认/语义 |
| --- | --- | --- |
| `path: string` | 是 | UTF-8 文件路径 |
| `startLine: integer >= 1` | 否 | `1`，行号从 1 开始 |
| `endLine: integer >= 1` | 否 | `Number.MAX_SAFE_INTEGER`，含末行 |

拒绝 `endLine < startLine`。读取使用 UTF-8 流，不先把全文件读入内存；按 `\n` 分行，CRLF 中的 `\r` 会保留。正文没有自动添加行号。超过 `endLine` 后结束流；读取至文件末尾时不另外扫描统计总行数。

```json
{ "path": "notes/task.txt", "startLine": 2, "endLine": 4 }
```

返回：

```ts
{
  path: string;       // 调用者原始 path
  startLine: number;  // 请求值或默认值
  endLine: number;    // Math.min(当前读取行计数, 请求末行)，不是文件总行数
  content: string;
  truncated: boolean;
}
```

请求起行在 EOF 之后时，`content` 可以为空，返回的 `endLine` 也可能小于 `startLine`。大文件/超长单行仍通过 `BoundedText` 保留头尾；提示使用 `startLine/endLine` 缩小范围。已取消的 signal 在开始时抛出；读取中取消由文件流处理。

### 2.3 `workspace.write`

| 参数 | 必需 | 语义 |
| --- | --- | --- |
| `path: string` | 是 | 工作区内目标文件 |
| `content: string` | 是 | UTF-8 全量内容；允许空字符串 |

创建父目录，直接覆盖目标文件；不是 append、不是原子 rename 写入，也没有覆盖确认。返回 `{ written: true, bytes: Buffer.byteLength(content) }`，其中 `bytes` 是 UTF-8 编码字节数。不回显正文，没有本模块设置的内容大小上限。开始及 `writeFile` 使用 signal；目录创建本身不接收 signal。

### 2.4 `workspace.edit`

| 参数 | 必需 | 默认/语义 |
| --- | --- | --- |
| `path: string` | 是 | 待编辑 UTF-8 文件 |
| `oldText: string` | 是 | 非空精确匹配，不是正则表达式 |
| `newText: string` | 是 | 替换正文；允许空字符串 |
| `replaceAll: boolean` | 否 | 默认只允许一个非重叠匹配；严格 `true` 时替换所有非重叠匹配 |

流程：检查文件大小 → 读完整文件 → 验证匹配 → 构造新正文 → 覆盖写入。

- 大于 `16 * 1024 * 1024` 字节的输入文件拒绝；等于 16 MiB 可以读取。报错建议使用有针对性的 shell 脚本。
- 空 `oldText` 报 `oldText must not be empty`。
- 未找到报 `oldText not found; read the local range first`。
- 默认模式发现第二个非重叠匹配时报歧义，要求扩大上下文或设置 `replaceAll`。匹配并不做换行标准化。
- 成功返回 `{ edited: true, replacements: number }`；默认是 `1`，全部替换按 `split(oldText).length - 1` 计数。

不是基于版本号的 compare-and-swap，不提供并发文件锁；读写之间其他进程的修改可能被覆盖。大小检查只限制原文件，替换结果可以更大。

### 2.5 `workspace.list`

| 参数 | 必需 | 默认/语义 |
| --- | --- | --- |
| `path: string` | 否 | `'.'`；直接调用传入非字符串也回退到 `'.'`，但这不符合 schema |
| `recursive: boolean` | 否 | 默认不递归；仅 `true` 启用 |

使用 `opendir` 逐项遍历；顺序由文件系统提供，不做字母排序。输出为相对于起始目录的换行文本：目录加 `/`，符号链接加 ` [symlink]`。递归时不跟随遍历过程中发现的符号链接；起始路径本身仍先经过 `localPath`，因此可解析一个指向根内目录的符号链接。

- `.git` 项完全不输出、不递归。
- `.claw`、`node_modules`、`dist`、`build`、`coverage` 目录仍输出一行，但不进入递归。Windows 对这些名称使用小写比较。
- 不使用 `.gitignore`，不会自动隐藏普通隐藏文件或凭据文件；这不是快照排除器。
- 每个遍历项检查 signal；目录打开本身没有可取消参数。

返回 `{ entries: string, content: string, count: number, truncated: boolean }`。`entries` 和 `content` 是相同文本，不是数组；`count` 是全部输出项数，即使正文截断仍继续扫描计数。截断时建议缩小 `path` 或关闭递归。

### 2.6 `workspace.shell`

| 参数 | 必需 | 默认/语义 |
| --- | --- | --- |
| `command: string` | 是 | 直接交给 Node.js `spawn(..., { shell: true })` |
| `timeoutMs: integer >= 1` | 否 | 工厂 `commandTimeoutMs`，默认 120000 毫秒 |

运行时设置 `cwd: context.workspace`，使用宿主平台默认 shell；Windows 不保证是 PowerShell。继承宿主环境，隐藏 Windows 控制台窗口，stdin 为 `ignore`，stdout/stderr 分别管道收集。没有交互输入、持久终端或会话环境；一次调用里的 `cd` / 环境修改不自动影响下一次调用。

正常结束和超时/中途取消均 resolve：

```ts
{
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean; // 任意一个流被截断
}
```

非零退出码不是异常。spawn 错误会 reject；执行前已经取消的 signal 直接抛出取消错误，而不是返回上述对象。

超时/中途取消处理：

- Windows 尝试 `taskkill /PID <pid> /T /F`；启动 taskkill 失败时退回对直接子进程 `SIGKILL`。
- 非 Windows 创建 detached 进程组，尝试对负 PID 发送 `SIGKILL`，失败则杀直接子进程。
- 首次停止请求后最多再等约 2 秒，销毁 stdout/stderr 管道并以 `exitCode: null` 收口；这是 best-effort 清理，不保证所有逃逸进程已消失。
- stdout/stderr 各自独立保留至 `maxOutputChars` 的头尾正文；不会因为输出量大而自动杀命令，只丢弃中间已收集文本，命令仍可占用 CPU、I/O、磁盘直至退出或被停止。

### 2.7 `BoundedText` 导出

```ts
new BoundedText(limit: number)
collector.add(text: string): void
collector.totalChars: number
collector.truncated: boolean
collector.text(guidance?: string): string
```

工厂会验证正整数，但直接构造 `BoundedText` 不额外校验。正文保留前 `ceil(limit / 2)` 与后 `floor(limit / 2)` 个字符；未超限时按原顺序还原，超限时插入省略字符数和下一步提示。标记文本在预算之外，因此返回字符串不保证 `length <= limit`。limit 为 1 时只能保留头部一个字符。

文件读取、目录列表和每个 shell 输出流均使用该机制；stdout 与 stderr 合计正文预算可达两倍 `maxOutputChars`。收集器不累积全部历史输出，但单次流 chunk 和字符串拼接仍有临时内存。列表返回重复的 `entries/content`，序列化后也会重复正文；不能把该选项理解为完整 JSON 返回值或模型 token 的硬上限。

## 3. 快照工厂与抽象 API

```ts
import { createSnapshotAdapter } from './src/adapters/snapshot/index.js';

const snapshot = createSnapshotAdapter(workspace, 'git-shadow');
const id = await snapshot.capture('before-change');
// 现在才执行需要回退保障的工作区变更。
console.log(await snapshot.diff(id));
// 显式决定恢复；将删除范围内后来新建的文件。
await snapshot.restore(id);
```

```ts
createSnapshotAdapter(workspace: string, mode: 'noop' | 'git-shadow'): SnapshotAdapter

interface SnapshotAdapter {
  capture(label?: string): Promise<string>;
  restore(id: string): Promise<void>;
  diff(id: string): Promise<string>;
}
```

工厂同步返回适配器；路径存在性等检查在异步操作时进行。未知 mode 抛出 `Unknown snapshot mode: ...`。快照 API 没有 `AbortSignal` 参数，也没有通用超时；只有内部单个 Git 命令有 30 秒超时。

同一个本地快照适配器实例用 Promise 队列串行执行 capture/restore/diff，一项失败不会永久阻断后续项。不同实例、shell、其他文件写入者不共享锁。建议调用方在捕获/恢复期间自行停止会改工作区的其他任务。

### 3.1 `noop`

- `capture()` 生成 `noop-<UUID>`，在该实例的内存 Set 中记录 ID，不读写工作区、不保留 label。
- `restore(id)` 仅校验 ID 是否由当前实例生成，不改文件。
- `diff(id)` 返回固定说明 `Noop snapshot: workspace changes are not captured or restored.`，不是变更计算。
- 新实例/进程无法恢复以前的 noop ID；未知 ID 抛出 `Unknown noop snapshot`。
- CLI 在 noop 模式下根本不注册 `org.snapshot/diff/restore`（`createOrgCapabilities()` 不传适配器），因为这三个工具什么也回退不了，每次请求却都要携带它们的 schema。noop 适配器仍可供库调用方和离线实验使用。

### 3.2 `git-shadow` 的实际流程

此模式实际总是先做本地文件备份，再根据工作区是否为 Git 仓库根目录选择是否额外生成 Git 树；恢复与 diff 均依赖本地备份/manifest，不依赖树对象。

1. `realpath(workspace)`；建立真实目录 `.claw/snapshots`。`.claw` 或 `.claw/snapshots` 若为符号链接或非目录则拒绝，防止把运行态存储重定向出去。
2. 生成 `snapshot-<UUID>` 目录；扫描未排除项，记录普通文件、目录和符号链接，按相对路径排序。符号链接只 `readlink` 记录目标，不递归跟随；其他特殊文件类型不捕获。
3. 每个普通文件复制到快照目录的 `file-<扫描索引>`，对备份文件流式计算 SHA-256。目录可为空；符号链接只记入 manifest。
4. 用 `git rev-parse --show-toplevel` 检查是否恰好为该实际工作区根。不是仓库根、普通非 Git 目录、Git 不可用或探测失败均使用 `kind: 'backup'` 的本地备份回退。Git 子目录工作区不会自动扩展到整个父仓库。
5. 若是仓库根，设独立 `GIT_INDEX_FILE=<快照目录>/index`，依次 `read-tree --empty`、`hash-object -w`、`update-index -z --index-info`、`write-tree`。文件 blob 来自刚复制的备份；符号链接 blob 来自目标字符串。Git 模式为 `120000` / `100755` / `100644`。成功后删除私有 index，manifest 保留 tree ID。
6. 写 `manifest.json`，返回 ID。过程中抛错会删除该快照目录；已经写入 Git 对象库的 blob/tree 可能仍存在。

**不执行普通提交、不切分支、不改变 HEAD，也不接触用户真实 index。** 使用空私有索引，不要求已有 HEAD，因此支持 unborn 仓库，不需要配置 Git 作者身份。它会向 Git 对象数据库写入 blob/tree，因此“无痕”是指不污染提交历史/分支/用户索引，不是指仓库完全没有新对象。

内部 Git 子进程清除继承的 `GIT_DIR`、`GIT_COMMON_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE` 路由变量，使用 `GIT_OPTIONAL_LOCKS=0`；其他宿主环境/Git 配置仍存在。每个命令 stdout 超过 1 MiB 会失败，stderr 只保留末 8192 字符；单命令 30 秒超时。Git 探测失败可以回退，但已确认仓库后的写树步骤失败会令 capture 失败，不再悄悄回退。

### 3.3 排除规则

规则按**每个路径分段的名称**应用，不读取 `.gitignore`；Windows 不区分大小写，其他平台区分。以下名称在任意层级都会被排除（即使碰巧是普通文件名）：

| 类别 | 名称/规则 |
| --- | --- |
| 元数据、运行态与构建/依赖目录名 | `.git`、`.claw`、`node_modules`、`dist`、`build`、`coverage`、`.next`、`.venv`、`venv`、`__pycache__` |
| 环境文件 | 所有以 `.env` 开头的名称，唯独 `.env.example` 例外 |
| 后缀 | `.pem`、`.key`、`.log`、`.tsbuildinfo` |
| 本地配置名 | `claw.config.local.json` |

捕获、恢复扫描与 diff 使用相同规则。排除项的变更不显示、不恢复、不删除；不要依赖回退保护这些文件。反之，清单之外的凭据文件仍可能被复制进 `.claw` 和 Git 对象库；这不是完整的秘密识别/DLP 系统。工作区能力 read/list 与快照的排除规则不同。

### 3.4 持久化格式与校验

成功快照目录示意：

```text
.claw/snapshots/snapshot-<UUID>/
  manifest.json
  file-0
  file-3
  ...
```

`file-N` 的编号来自包含目录/符号链接在内的扫描结果，因此不一定连续。私有 `index` 只在 capture 写树时临时存在。

manifest 结构（内部实现格式，非另行版本化的公共扩展 API）：

```ts
{
  version: 1;
  id: string;
  label?: string;
  kind: 'git-shadow' | 'backup';
  tree?: string;
  entries: Array<{
    path: string; // / 分隔的相对路径
    kind: 'file' | 'symlink' | 'directory';
    mode: number;
    backup?: string; // 普通文件 file-N
    target?: string; // 符号链接目标
    hash?: string;   // 普通文件备份 SHA-256
  }>;
}
```

快照 ID 只接受 `/^snapshot-[a-f0-9-]+$/`。加载时要求真实快照目录、非符号链接的普通 manifest 文件（不大于 16 MiB）、版本/ID/entries 正确，检查路径安全、entry 种类、整数 mode、文件 backup/hash、链接 target、重复路径，以及每个父路径确为 manifest 内的目录而不是符号链接。Windows 还拒绝路径中的 `:`。这些是本地完整性/误操作检查，不是防御恶意宿主进程的安全边界。

本地备份跨实例/进程保存在工作区，可用同根新适配器按 ID 加载；没有公开枚举快照、删除、配额、保留策略或 GC API。manifest 写入不是事务性提交；进程崩溃可能留不完整目录。capture 没有 manifest 大小预检，极大目录可能生成超过加载上限的 manifest。

### 3.5 `restore(id)` 的准确语义

> [!CAUTION]
> restore 会覆盖已捕获文件并删除捕获之后新增的**非排除范围**文件；不是只撤销最后一次工具调用。shell 的网络请求、数据库操作、工作区外写入等副作用无法由它回滚。

恢复顺序：

1. 加载并验证 manifest；所有普通备份文件必须是真实普通文件、非符号链接，SHA-256 必须匹配。校验成功前不开始删除工作区内容。
2. 扫描当前工作区；对于非目录项，若快照没有该路径、种类改变，或当前项为符号链接，删除该项。现存普通文件在后面被覆盖。
3. 当前目录按路径长度从深到浅处理：快照仍要求目录则保留；否则尝试 `rmdir`。新目录若因含排除项而非空，允许保留；若该路径需要改成文件/链接却无法清空，则报错，不递归删除排除项。
4. 按浅到深创建快照目录；恢复文件和符号链接。普通文件复制自备份；非 Windows 对普通文件恢复 `mode & 0o777`，Windows 不额外 chmod。链接用保存的 target 重新 `symlink`，不读取链接指向的内容。

因此支持普通文件/目录/链接类型翻转，但有权限、排除子项等限制。重建符号链接可能需要 OS 权限；不保证原有 Windows junction 类型完全还原。目录 mode、时间戳、所有者、ACL、扩展属性和硬链接关系不保证保持。

真实 Git index 在 capture/diff/restore 中都**保持不触碰**：若调用者期间没有另做 Git 操作，原 staged/unstaged 分层自然保留；若其他进程在 capture 后修改了 index 或 HEAD，restore 不把它们倒回捕获时。快照只恢复工作区文件，不是 Git 元数据备份。

恢复不是原子事务。后续复制/权限/文件系统错误会 reject，但之前已执行的删除/覆盖不会自动撤销；操作期间其他写入者也可能造成不一致。快照不自动清除 agent 历史，需由调用方组合，例如组织层 restore；详见 [开发指南](../DEVELOPER_GUIDE.md)。

### 3.6 `diff(id)`

返回相对捕获状态的**路径级摘要**，不是 unified diff，不调用 `git diff`：

```text
M src/task.ts
A output/new.txt
D removed.txt
```

- `A`：现在有、快照没有；`D`：快照有、现在没有。
- `M`：种类变化；普通文件 SHA-256 或任一可执行位 `mode & 0o111` 变化；符号链接目标变化。
- 目录也会产生 A/D；目录 mode 和非执行权限位变化不比较。
- 没有差异时返回 `No workspace changes.`。
- 摘要正文保留最多 14000 字符（头尾各 7000），外加截断标记和缩小路径查看的提示。API 本身没有路径过滤参数；需用工作区工具另行检查具体路径。
- diff 会扫描条目、流式 hash 当前普通文件；返回文本有界不等于扫描时间或条目数组内存有固定上限。

## 4. 验证映射与未覆盖边界

[workspace.test.ts](../../tests/workspace.test.ts) 当前有四个命名测试：

| 测试名 | 自动断言覆盖 |
| --- | --- |
| `file capabilities support exact edit, ranged reads and bounded head-tail output` | 写文件、行范围读取、精确编辑及找不到时拒绝、大文件头尾截断、目录列表 |
| `shell truncates stdout/stderr, enforces timeout and accepts abort` | 两个流截断、命令超时及时收口、执行前已 abort |
| `git-shadow captures/restores tracked, dirty and untracked files without branch/index changes` | 独立已提交仓库内 staged+unstaged+untracked、捕获前后 index 字节、HEAD/分支/提交数不变、恢复新增删除、`.env` 排除 |
| `snapshots support unborn Git, non-Git fallback and explicit noop` | unborn 初始暂存文件、index 字节保持、普通非 Git 目录备份、noop 不改工作区 |

运行：

```sh
npx tsx --test tests/workspace.test.ts
npm run check
```

Git 测试只在临时隔离 fixture 中初始化仓库，并以单次 `git -c user.name=... -c user.email=...` 提交测试基线；不能拿当前开发仓库试恢复。另有构建后 CLI 假 HTTP 服务装配验收，见 [cli.test.ts](../../tests/cli.test.ts)，证明文件工具经 adapter/runner/runtime/CLI 可连通，不代表真实模型 provider 验收。

下列行为来自源码检查或作者隔离 smoke，不应误称为以上四项测试已全部自动覆盖：in-flight abort 的完整进程树清理、文件/目录类型翻转、所有符号链接/跨平台权限场景、并发写入、失败中途恢复、超大 manifest、全部排除规则、任意宿主 shell 差异和 Git GC。没有通过此模块实现命令审批、OS 沙箱、快照自动重试、上下文重置、工作树隔离或远程副作用回滚。
