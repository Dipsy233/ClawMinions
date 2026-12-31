# CLI、构建分发与配置参考

实现：[`src/cli/index.ts`](../../src/cli/index.ts)（CLI 与 TUI 入口）、[`headless-runner.ts`](../../src/cli/headless-runner.ts)（非交互输出）、[`src/backend/index.ts`](../../src/backend/index.ts)（CLI 和 Debug 共用的后端装配与生命周期）、[`src/config/index.ts`](../../src/config/index.ts)（配置读写与校验）、[`backend/resources/environment.ts`](../../src/backend/resources/environment.ts)（应用环境聚合）、[`src/runs/index.ts`](../../src/runs/index.ts)（运行历史、索引与归档）、[`src/workspace/index.ts`](../../src/workspace/index.ts)（工作区布局与旧目录迁移）、[`src/updates/index.ts`](../../src/updates/index.ts)（版本检测与更新）。

---

## 1. 构建与安装脚本

脚本按用途分组在 `scripts/` 下：`build/`（编译产物）、`package/`（发行包）、`install/`（安装）、`dev/`（基准）。统一入口为 `npm run pack`。

| 命令 | 作用 |
| :--- | :--- |
| `npm run typecheck` | 只做增量类型检查，不写 `dist/`，状态保存在 `.clawminions-cache/typecheck.tsbuildinfo` |
| `npm run check` | `npm run build`（含 `src/` 类型检查）+ `npm test`（`node --import tsx --test`，测试文件并发为可用逻辑核数的一半向下取整，限 1–12；单测默认超时 30 秒，独立进程控制整套 90 秒硬超时并回收进程树） |
| `npm run build` | [`build-cli.mjs`](../../scripts/build/build-cli.mjs) 强制清 `dist/` → `tsc` → 单文件 bundle；成功后刷新 `.clawminions-cache/cli.json` |
| `npm run pack -- --target=cli` | 与 CLI 回归共用上述缓存；CLI 源码（不含 `src/presentation/web/`）、包清单/锁文件、TS 配置、构建脚本、Node 版本或 `dist/` 文件内容变化时重编。`--force` 强制重编 |
| `npm run pack -- --target=release` | 同 `dist`，默认先完整构建并测试，再生成免安装压缩包 `release/clawminions-v<ver>-<platform>-<arch>.zip/.tar.gz`；`--skip-check` 跳过测试并允许复用 CLI 编译缓存 |
| `npm run pack -- --target=desktop` | Tauri 桌面端便携版（转调 `desktop/scripts/package/build-desktop.mjs`） |
| `npm run pack -- --target=android` | Capacitor Android APK（转调 `mobile/scripts/build-android.mjs`，产物落盘 `mobile/artifacts/` 与 `release/`） |
| `npm run pack -- --target=all` | `release` + `desktop` + `android` 全量（可传 `--skip-android` 跳过安卓，`--force` 忽略编译缓存） |
| `npm run build:release` | 构建后直接调 `scripts/package/build-release.mjs` |
| `npm run version:set -- <ver>` / `version:check` | 同步或校验 CLI / Desktop / Tauri / Mobile（含 Android 版本号，缺文件时校验失败；`package.json`、`src/updates/index.ts`、`tauri.conf.json`、`Cargo.toml` 等）版本号 |
| `npm run dist` / `dist:install` | 一键校验、打包、冒烟测试、生成 `SHA256SUMS.txt`（`--install` 装入 `~/.clawminions/bin`；Windows 可用 `pwsh ./scripts/package/build.ps1`） |
| `npm start -- ...` | `tsx src/cli/index.ts` 开发直跑 |
| `npm run -s debug -- ...` | [Debug 模式](TESTING.md#debug)：源码直跑后端，输出结构化结果；不是 `clawminions` 子命令 |
| `node scripts/dev/bench-scale.mjs` | build 后离线微基准 |

CLI 编译缓存会检查 `dist/` 内容，发行包缓存只检查暂存入口和所需压缩包是否存在，不逐文件校验包内内容。若手动改动过发行产物，或在自动选择编译器时更换了 Bun、GCC 等工具链，请用 `npm run pack -- --target=release --force` 重建。

---

## 2. 子命令、常用参数与退出码

- `clawminions [options] [--] ["goal"]`：主运行（交互 TTY 省略 goal 且无 `--attach` 进入待命；`--plain`/`--verbose` 既无 goal 也无 `--attach` 报 `1`）
- `clawminions resume [runDir|state.json|latest] [options] [--] ["answer/follow-up"]`：恢复 `waiting`/`stopped`/`completed` 运行（可配合 `--attach` 追加附件）
- `clawminions watch [runDir|latest] [...]`：只读观察真实运行账本（不调 `preflight`）；`--dump inline|chat|tree|stats|diff|receipt` 可输出对应视图后退出。
- `clawminions trace [runDir|latest] [--html report.html]`：并发泳道与 KV 缓存诊断
- `clawminions update [--check] [--force]`：免安装归档渠道检测 GitHub Releases (`Dipsy233/ClawMinions`) 并校验下载后安装（`--check` 仅检测、`--force` 强制重装但不跳过校验）；标准 npm 安装只显示 npm 检查/更新命令，不覆盖为归档。设 `CLAWMINIONS_NO_UPDATE_CHECK=1` 可关闭启动自动检测。
- `clawminions trust [--allow|--revoke] [--workspace <path>]`：默认只读查看工作区信任状态；`--allow` 显式批准该工作区真实路径下的项目插件、项目 MCP 与本地 `.env`，`--revoke` 撤销。记录存于固定 `~/.clawminions/workspace-trust/<sha256(realpath)>.json`，不从环境、项目配置或 `CLAWMINIONS_DIR` 取得授权；撤销影响后续加载/重载，既有会话资源需结束会话或重启释放。全局扩展与显式 `--config`/`--plugin`/SDK 资源仍按主动调用处理；详见 [插件与扩展参考](PLUGINS_EXTENSIONS.md)。

常用参数（支持 `--opt val`、`--opt=val` 与 `--` 截断）：`--model <profile>`、`--config <path>`（相对进程 cwd，跳过目录扫描）、`--workspace <path>`、`--snapshot noop|git-shadow|<mode>`、`--max-tokens <N>`、`--attach <path|uri>`（可重复）、`--skin`、`--avatar`、`--dashboard`、`--ascii`/`--unicode`、`--no-bell`、`--plugin <path>`、`--log <path>`、`--plain`、`--verbose`、`--version`、`-h/--help`。

`--attach` 接受本地 PNG、JPEG、GIF、WebP 图片路径或当前工作区已暂存的 `attachment://<sha256>.<ext>` 图片、文本引用。本地图片不论工作区内外，均按内容暂存到 `.clawminions/attachments/`；不支持直接上传本地文本文件。非交互输出在每条消息后按顺序列出 `[image: URI]` 或 `[text: URI]`，不展开文件正文。

`--model` 指 `models/<ID>.json(c)` 的**模型组 ID**，不是组内 `models.<alias>` 的模型别名；显式 ID 不存在或为空时报错，不回落到默认组。匹配忽略大小写与首尾空白。未显式指定时仍按已保存选择/就绪组回退。`--config` 与 `--model` 互斥；单文件模式请在文件内设置 `defaultModel`。

`--workspace`、`--config`、`--log`、`--html` 的相对路径均独立基于 `parseCliArgs` 的 `cwd`（默认进程工作目录）解析。`--max-tokens` 须为非负安全整数，`0` 表示不限，不接受纯空白值。启动时显式指定的上限（包括 `0`）优先于配置文件，重载资源或分层保存其他字段不会丢失它。临时调整仅作用于内存。目录模式下，显式设置或清除分层上限、重置整层后改用文件值；`/budget save` 则把当前生效的完整预算（包括警戒值）写入目标文件。

退出码：`0`（help/trace/watch 完成、`completed`，或待命/未启动运行的 TUI 退出）、`1`（参数/配置/启动错误）、`2`（`stopped`、`waiting`，包括中止前台运行或未回答待处理问题就退出 TUI）。退出 TUI 只中断尚在运行的轮次；保留待回答问题，不追加虚假的 `runtime.stop`。`SIGINT`/`SIGTERM` 触发合作式 `runtime.stop('Interrupted by user')`。

内置 TUI 与插件宿主等待首次提交受理后再接管终端，不等待整轮完成；桥接重放启动期事件。通过 `main` 传入的 `tui(bridge, signal?)` 与首次提交并发，可监听 `abort` 释放资源。任一路失败都会关闭后端，并保留对另一路拒绝的监听。

非交互模式下，按顺序输出本次命令新增的全部用户收件，不重放旧消息。`stopped` 另报停止原因；`waiting` 给出恢复命令。

---

## 3. 配置体系与默认值

单文件配置、模型组、预算、压缩和 `settings.json` 均支持 **JSONC**（注释与尾逗号）。`loadConfig`、`parseLimitsConfig`、`parseCompactConfig`、`parseModelProfileObject` 拒绝未知顶层键；`settings.json` 只读取已知字段，保存补丁时保留其他字段。

配置与运行索引经 `writeFileAtomic` 保存时，先写同目录独占临时文件，再重命名替换目标。Windows 上遇到 `EPERM`、`EACCES` 或 `EBUSY` 最多重试 4 次；替换仍失败则保留原文件并向调用方报错，不退回原位覆写。

自动 `.env` 先按来源信任隔离：`<workspace>/.env` 与 cwd `.env` 分别需要各自目录的显式信任（同一实际文件仅处理一次），`--config` 不豁免。全局目录来自启动父环境或默认宿主配置，按用户主动配置加载其 `.env`；显式 `CLAWMINIONS_DIR` 即使位于仓库内也保留该边界，不按路径子树降级为项目信任。未批准的本地候选不会阻止同一实际文件通过全局来源加载；单文件模式不加载全局 `.env`。未批准的本地 `.env` 跳过并提示，可改用全局配置、父进程环境或显式 `trust --allow`。已载入 `process.env` 的值不会因撤销信任自动清除，需重启进程。

来源检查通过后，自动 `.env` 仍只加载业务/API 等非宿主控制变量且不覆盖已有环境。`CLAWMINIONS_DIR`、`HOME`/`USERPROFILE`、`PATH` 等宿主路径与启动变量必须由父进程显式设置（完整保留键以实现为准）；过滤是附加约束，不替代来源信任，项目不能通过 `.env` 改变全局扩展来源或信任根。

1. **默认双层目录模式（未传 `--config`）**：按上述来源信任与过滤规则加载 `<workspace>/.env`、cwd `.env` 与 `~/.clawminions/.env`，扫描 `~/.clawminions/`（`CLAWMINIONS_DIR` 可覆盖）与 `<workspace>/.clawminions/`（项目级覆盖全局）：
   - `models/*.json(c)`：模型组配置，支持顶层全局字段（`model`/`protocol`/`baseUrl`/`apiKey`/`apiKeyEnv`/`headers`/`contextWindowTokens`/`maxTokens`/`stream`/`thinkingLevel`/`thinkingField`/`requestOptions`/单价）被 `models.<alias>` 继承；仅一个别名时可省 `defaultModel`。首次启动若 `models/` 为空且存在 `claw.config.local.json`，自动迁移至 `models/default.json` 与 `limits.json`。
   - `limits.json`：共享预算与运行参数（与下表一致）。`updateLimitsConfig(patch, {persist:true, scope})` 仅合并到目标层（含 `limits` 子字段），不固化其他层或会话临时值；`scope:'project', reset:true` 删除项目文件并立即重算生效配置。某层设置 `limits.maxTokens` 且同层省略 `warnTokens` 时，合并时按 80% 向下取整，不把派生值写进该层；清空上限即可一起恢复继承。文件中已有的 `warnTokens`（包括禁用提醒的 `0`）视为显式配置，需独立清空。
   - `compact.json`：自动压缩配置（见 [COMPACT.md](../design/COMPACT.md)）。
   - `settings.json`：记录 `activeModelProfile`、`promptFile` 与资源开关。项目 `enabledPlugins`/`enabledMcp`/`enabledSkills` 可逐项覆盖全局禁用，同层 `disabledPlugins`/`disabledMcp`/`disabledSkills` 优先。`switchModelProfile`、`toggleResource` 显式选择 `global` 或 `project` 只写对应层；`inherit` 仅删除项目选择或该资源的项目记录。修改全局选择不覆盖项目选择。模型文件同 ID 时项目优先；跨层保存保留源文件，删除项目文件恢复同 ID 全局文件。重命名或删除时，仅同步同层指向该文件的选择。
   - `plugins/`、`mcp/`（`mcp.json` 或 `mcp/*.json(c)`）、`skills/`（`skills/<name>/SKILL.md`）。自动发现的项目插件/MCP 默认不执行，需先 `clawminions trust --allow --workspace <path>`；资源开关仅控制启用状态，不构成信任授权。
   - `AGENTS.md`：可选全局与项目指令（依次读取 `~/.clawminions/AGENTS.md`、`<workspace>/.clawminions/AGENTS.md` 与 `<workspace>/AGENTS.md`，默认留空；非空时注入所有成员共享的系统提示词前缀）。
   - **统一项目目录 `<workspace>/.clawminions/`**：配置项位于根目录，运行时产物位于同目录的 `runs/<runId>/`、`snapshots/`、`attachments/<sha2>/`、`latest.json` 与 `ui.json`；旧版 `.claw/` 在 `run`/`resume` 启动时自动无损迁移（冲突备份到 `.clawminions/.legacy/`），只读命令与桌面端对未迁移目录保留读取回退。
2. **显式单文件模式（`--config <path>`）**：模型与扩展仅加载指定文件（参考 [claw.config.example.json](../../claw.config.example.json)）与 `--plugin`，不扫描全局目录；本地 `.env` 仍须满足上述来源信任要求，确保黑盒脚本确定性。

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `limits.*` | `maxConcurrent: 5`，`maxDeadlockWakeups: 1`，`maxMinions`/`maxTurns`/`maxTokens` 默认 `0`（不限） | `warnTokens` 省略时为 `maxTokens` 的 80% 向下取整，显式 `0` 禁用提醒 |
| `maxSteps` | `0`（不限制） | 单次 wake 最大模型请求数 |
| `maxStalledSteps` | `3`（`0` 关闭） | 连续无工具进展的步数上限（含纯文本或空响应）（注：`LlmRunner` 的 `maxConsecutiveErrorSteps` 独立默认 `max(maxStalledSteps + 1, 4)`，仅将 `maxStalledSteps` 设 `0` 不会关闭独立的错误保护） |
| `maxOutputChars` / `commandTimeoutMs` | `16000` / `120000` | 工作区输出截断基数与 shell 默认超时（ms） |
| `requestTimeoutMs` / `streamIdleTimeoutMs` | `300000` / `90000` | 单次模型请求总超时与 SSE 流空闲假死超时（ms） |
| `maxRetries` / `retryBaseDelayMs` / `maxRetryDelayMs` | `2` / `1000` / `30000` | 瞬时故障重试次数与退避上限（ms） |
| `snapshot` / `snapshotMaxCount` | `'noop'` / `20` | 快照模式与 `.clawminions/snapshots` 最多保留目录数（`0` 关闭自动淘汰） |
| `runsMaxCount` | `0`（不限） | `.clawminions/runs` 最多保留运行目录数（`0` 关闭自动淘汰；当前/受保护运行永不删除） |
| `promptFile` | 内置 `DEFAULT_PRIME_PROMPT`（`src/backend/orchestrator-instructions.ts`） | `--config` 模式相对进程 cwd 解析；目录模式 `settings.json` 相对对应配置目录解析 |

多模型别名混编、`protocol` 归一化与单价规则见 [MODELS.md](MODELS.md)；`listRecentRuns(workspace, options?)` 通过 `.clawminions/runs-index.json`（缺失/损坏时从 `meta.json` 或旧 `state.json` 自动重建；工作区搬迁后按当前运行目录修正旧路径；同一进程内按工作区串行协调索引修复与更新）按 `updatedAt` 倒序毫秒级返回并支持分页与过滤。

[`coordinator.ts`](../../src/backend/resources/coordinator.ts) 协调后端资源热重载。`maxSteps`、`maxStalledSteps` 对已驻留的会话同步生效；插件和 MCP 工具则由会话持有创建时的实例，新实例供新会话使用，旧实例在最后一个引用它的会话移除或后端关闭时释放。

- [`plugin-loading.ts`](../../src/backend/resources/plugin-loading.ts) 按自动发现、配置文件、CLI 路径、内联的顺序装配插件。
- [`mcp-loading.ts`](../../src/backend/resources/mcp-loading.ts) 按来源检查信任、连接服务器并生成状态。单文件配置中的 `enabled: false` 表示禁用且不连接。目录模式支持后台连接；若被重载或关闭取消，旧连接结果不再发布。

`src/backend/bridge/controller.ts` 构造共享的 `CliRuntimeBridge`，`src/cli/headless-runner.ts` 承载 `--plain`/`--verbose` 非交互执行，`src/backend/sessions/manager.ts` 管理多会话温缓存 LRU/TTL 回收（受理、执行、手动压缩和等待输入期间不驱逐会话）与工作区共享 `WorkspaceTracker` CAS；模型配置 CRUD 统一收口在 `src/config/profiles.ts`（`saveModelProfileFile` / `deleteModelProfileFile` / `readModelProfileRaw`），运行历史列表与索引收口在 `src/runs/index.ts`，归档导入导出由其中的 `src/runs/archive.ts` 实现，保留策略由 `src/runs/retention.ts` 实现；跨配置与运行产物的路径布局及旧目录迁移归 `src/workspace/index.ts`。`resume`/追问复用原 `runs/<runId>/` 目录并累计账本，不再为每次续跑新建时间戳目录。桥接 `sendFromUser` 要求存在活动会话；待命或仅加载历史快照时明确报错，由调用方通过 `continueRun` 恢复会话后再发送，避免把未投递输入确认成成功。

同一桥接实例并发冷恢复同一 `runId` 时共享 Runtime。活跃 turn 的定向消息用 `sendFromUser`，不接受 `targetId` / `targetIds` 追问。`submitContinuation`（含启动）、`submitAnswer` 和 `retryMinion` 受理后才 ACK，预检失败直接拒绝；提交成功不代表完成。前两者是可选接口，返回的 `completion` 才是结算结果；`continueRun` 和 `replyQuestion` 仍等待整个 turn。运行列表在账本结算后才通知空闲。`compact` 的 `resumed` 由 Runtime 判断。

---

## 4. 发布链与更新渠道

- 先 `npm run version:set -- <ver>` 并提交，再创建对应的规范 `v<ver>` 标签。Release 工作流接受标签推送或手动指定**已有标签**，不从当前分支推测版本，也不在 CI 中改写版本。`scripts/package/release-metadata.mjs` 验证标签、提交内 `package.json`、检出的 HEAD 与调用方 SHA 一致，`version:check` 校验各端版本；标签推送固定事件 `github.sha`，手动入口解析指定标签，构建与 GitHub Release 固定已验证 SHA。写入 Release 前重新获取远端标签，若已移动或删除则停止。
- 非草稿 GitHub Release 完成后显式调用可复用 `publish.yml`，不依赖 `GITHUB_TOKEN` 创建 Release 再触发 `release.published`。npm 工作流也允许手动指定已有已发布 Release 标签，用于补发/发布已转正的草稿；拒绝草稿、版本/SHA 或 prerelease 标记不一致。稳定版使用 npm `latest`，预发布版使用 `next`；OIDC Trusted Publishing 或 `NPM_TOKEN` 仍需仓库外配置。并发组按标签串行；不自动重发已经存在的 npm 版本。
- CI 除原有跨平台验证外，只有一个 Linux Chromium 作业，安装浏览器系统依赖并运行桌面/移动浏览器回归；失败时保留 Playwright 诊断产物。
- 标准 npm 安装（含解析后的 npm 启动符号链接）运行 `clawminions update` 时仅提示 `npm view clawminions version` 与 `npm install -g clawminions@latest`；本地依赖省略 `-g`，npx 可用 `npx clawminions@latest`。该命令不把 GitHub 版本误当作 npm 已发布版本，也不写入归档安装目录。
- 免安装归档更新要求同一 Release 含适配本机的 CLI 归档和 `SHA256SUMS.txt`，清单中该文件必须有且只有一个合法 SHA-256；下载后、解压/写入安装目录前比对。缺清单、缺条目、重复条目、下载失败或摘要不符均拒绝安装；`--force` 不绕过校验。`--check` 不下载归档或清单。清单验证提供发行内容完整性，不替代独立签名或发布账户安全。缺平台归档时提示发布页与另选 npm 渠道，不自动切换。
