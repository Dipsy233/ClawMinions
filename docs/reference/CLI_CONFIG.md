# CLI、构建分发与配置参考

实现：[`src/cli/index.ts`](../../src/cli/index.ts)（CLI 与 TUI 入口）、[`headless-runner.ts`](../../src/cli/headless-runner.ts)（非交互输出）、[`src/backend/index.ts`](../../src/backend/index.ts)（CLI 和 Debug 共用的后端装配与生命周期）、[`src/config/`](../../src/config/index.ts)（配置与环境发现）。

---

## 1. 构建与安装脚本

脚本按用途分组在 `scripts/` 下：`build/`（编译产物）、`package/`（发行包）、`install/`（安装）、`dev/`（基准）。统一入口为 `npm run pack`。

| 命令 | 作用 |
| :--- | :--- |
| `npm run check` | `tsc --noEmit -p tsconfig.json`（仅 `src/`）+ `npm test`（`node --import tsx --test`，测试文件并发为可用逻辑核数的一半向下取整，限 1–12；单测默认超时 30 秒，独立进程控制整套 90 秒硬超时并回收进程树） |
| `npm run build` | 清 `dist/` → `tsc` → `scripts/build/copy-assets.mjs` → `scripts/build/build-bundle.mjs` |
| `npm run pack -- --target=cli` | 同上（与 `release` 共用 `.clawminions-cache/cli.json`；源码、包清单/锁文件、TS 配置或构建脚本变化，或入口、类型声明、初始提示词、单文件 bundle 缺失时重新构建） |
| `npm run pack -- --target=release` | 免安装压缩包 `release/clawminions-v<ver>-<platform>-<arch>.zip/.tar.gz` |
| `npm run pack -- --target=desktop` | Tauri 桌面端便携版（转调 `desktop/scripts/package/build-desktop.mjs`） |
| `npm run pack -- --target=android` | Capacitor Android APK（转调 `mobile/scripts/build-android.mjs`，产物落盘 `mobile/artifacts/` 与 `release/`） |
| `npm run pack -- --target=all` | `release` + `desktop` + `android` 全量（可传 `--skip-android` 跳过安卓，`--force` 忽略编译缓存） |
| `npm run build:release` | 构建后直接调 `scripts/package/build-release.mjs` |
| `npm run version:set -- <ver>` / `version:check` | 同步或校验 CLI / Desktop / Tauri / Mobile（含 Android 版本号，缺文件时校验失败；`package.json`、`src/shared/update.ts`、`tauri.conf.json`、`Cargo.toml` 等）版本号 |
| `npm run dist` / `dist:install` | 一键校验、打包、冒烟测试、生成 `SHA256SUMS.txt`（`--install` 装入 `~/.clawminions/bin`；Windows 可用 `pwsh ./scripts/package/build.ps1`） |
| `npm start -- ...` | `tsx src/cli/index.ts` 开发直跑 |
| `npm run -s debug -- ...` | [Debug 模式](TESTING.md#debug)：源码直跑后端，输出结构化结果；不是 `clawminions` 子命令 |
| `npm run demo -- [dir]` | 运行 `experiments/offline-demo.ts` 离线机制演示 |
| `node scripts/dev/bench-scale.mjs` | build 后离线微基准 |

---

## 2. 子命令、常用参数与退出码

- `clawminions [options] [--] ["goal"]`：主运行（交互 TTY 省略 goal 且无 `--attach` 进入待命；`--plain`/`--verbose` 既无 goal 也无 `--attach` 报 `1`）
- `clawminions resume [runDir|state.json|latest] [options] [--] ["answer/follow-up"]`：恢复 `waiting`/`stopped`/`completed` 运行（可配合 `--attach` 追加图片引用）
- `clawminions watch [runDir|latest|mock] [--speed N] [...]`：只读旁路观察或离线演示（不调 `preflight`）；`--speed` 须为有限正数，离线演示默认 `1` 倍，低于 `0.1` 按 `0.1` 倍播放。
- `clawminions trace [runDir|latest] [--html report.html]`：并发泳道与 KV 缓存诊断
- `clawminions update [--check] [--force]`：检测 GitHub Releases (`Dipsy233/ClawMinions`) 最新版本并自动下载解压更新（`--check` 仅检测、`--force` 强制重装；设 `CLAWMINIONS_NO_UPDATE_CHECK=1` 可关闭启动自动检测）

常用参数（支持 `--opt val`、`--opt=val` 与 `--` 截断）：`--model <profile>`、`--config <path>`（相对进程 cwd，跳过目录扫描）、`--workspace <path>`、`--snapshot noop|git-shadow|<mode>`、`--max-tokens <N>`、`--attach <path>`（可重复，工作区内图片零拷贝引用、外部图片暂存至 `.clawminions/attachments/`）、`--skin`、`--avatar`、`--dashboard`、`--ascii`/`--unicode`、`--no-bell`、`--plugin <path>`、`--log <path>`、`--plain`、`--verbose`、`--version`、`-h/--help`。

`--workspace`、`--config`、`--log`、`--html` 的相对路径均独立基于 `parseCliArgs` 的 `cwd`（默认进程工作目录）解析。`--max-tokens` 须为非负安全整数，`0` 表示不限；它和 `--speed` 均不接受纯空白值。启动时显式指定的上限（包括 `0`）优先于配置文件，重载资源或分层保存其他字段不会丢失它。临时调整仅作用于内存。目录模式下，显式设置或清除分层上限、重置整层后改用文件值；`/budget save` 则把当前生效的完整预算（包括警戒值）写入目标文件。

退出码：`0`（help/trace/watch 完成、`completed`，或待命/未启动运行的 TUI 退出）、`1`（参数/配置/启动错误）、`2`（`stopped`、`waiting`，包括中止前台运行或未回答待处理问题就退出 TUI）。退出 TUI 只中断尚在运行的轮次；保留待回答问题，不追加虚假的 `runtime.stop`。`SIGINT`/`SIGTERM` 触发合作式 `runtime.stop('Interrupted by user')`。

内置 TUI 与插件宿主等待首次提交受理后再接管终端，不等待整轮完成；桥接重放启动期事件。通过 `main` 传入的 `tui(bridge, signal?)` 与首次提交并发，可监听 `abort` 释放资源。任一路失败都会关闭后端，并保留对另一路拒绝的监听。

非交互模式下，按顺序输出本次命令新增的全部用户收件，不重放旧消息。`stopped` 另报停止原因；`waiting` 给出恢复命令。

---

## 3. 配置体系与默认值

所有 JSON 配置均支持 **JSONC**（注释与尾逗号），并拒绝未知配置键（`loadConfig`、`parseLimitsConfig`、`parseCompactConfig`、`parseModelProfileObject`）。

配置与运行索引经 `writeFileAtomic` 保存时，先写同目录独占临时文件，再重命名替换目标。Windows 上遇到 `EPERM`、`EACCES` 或 `EBUSY` 最多重试 4 次；替换仍失败则保留原文件并向调用方报错，不退回原位覆写。

1. **默认双层目录模式（未传 `--config`）**：自动加载 `<workspace>/.env`、cwd `.env` 与 `~/.clawminions/.env`（不覆盖已有环境变量），扫描 `~/.clawminions/`（`CLAWMINIONS_DIR` 可覆盖）与 `<workspace>/.clawminions/`（项目级覆盖全局）：
   - `models/*.json(c)`：模型组配置，支持顶层全局字段（`model`/`protocol`/`baseUrl`/`apiKey`/`apiKeyEnv`/`headers`/`contextWindowTokens`/`maxTokens`/`stream`/`thinkingLevel`/`thinkingField`/`requestOptions`/单价）被 `models.<alias>` 继承；仅一个别名时可省 `defaultModel`。首次启动若 `models/` 为空且存在 `claw.config.local.json`，自动迁移至 `models/default.json` 与 `limits.json`。
   - `limits.json`：共享预算与运行参数（与下表一致）。`updateLimitsConfig(patch, {persist:true, scope})` 仅合并到目标层（含 `limits` 子字段），不固化其他层或会话临时值；`scope:'project', reset:true` 删除项目文件并立即重算生效配置。某层设置 `limits.maxTokens` 且同层省略 `warnTokens` 时，合并时按 80% 向下取整，不把派生值写进该层；清空上限即可一起恢复继承。文件中已有的 `warnTokens`（包括禁用提醒的 `0`）视为显式配置，需独立清空。
   - `compact.json`：自动压缩配置（见 [COMPACT.md](../design/COMPACT.md)）。
   - `settings.json`：记录 `activeModelProfile`、`promptFile` 与资源开关。项目 `enabledPlugins`/`enabledMcp`/`enabledSkills` 可逐项覆盖全局禁用，同层 `disabledPlugins`/`disabledMcp`/`disabledSkills` 优先。`switchModelProfile`、`toggleResource` 显式选择 `global` 或 `project` 只写对应层；`inherit` 仅删除项目选择或该资源的项目记录。修改全局选择不覆盖项目选择。模型文件同 ID 时项目优先；跨层保存保留源文件，删除项目文件恢复同 ID 全局文件。重命名或删除时，仅同步同层指向该文件的选择。
   - `plugins/`、`mcp/`（`mcp.json` 或 `mcp/*.json(c)`）、`skills/`（`skills/<name>/SKILL.md`）。
   - `AGENTS.md`：可选全局与项目指令（依次读取 `~/.clawminions/AGENTS.md`、`<workspace>/.clawminions/AGENTS.md` 与 `<workspace>/AGENTS.md`，默认留空；非空时注入所有成员共享的系统提示词前缀）。
   - **统一项目目录 `<workspace>/.clawminions/`**：配置项位于根目录，运行时产物位于同目录的 `runs/<runId>/`、`snapshots/`、`attachments/<sha2>/`、`latest.json`、`ui.json` 与 `.style-tip`；旧版 `.claw/` 在 `run`/`resume` 启动时自动无损迁移（冲突备份到 `.clawminions/.legacy/`），只读命令与桌面端对未迁移目录保留读取回退。
2. **显式单文件模式（`--config <path>`）**：仅加载指定文件（参考 [claw.config.example.json](../../claw.config.example.json)）与 `--plugin`，不扫描全局目录，确保黑盒脚本确定性。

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
| `promptFile` | 内置 `prompts/prime.txt`（缺失回退 `DEFAULT_PRIME_PROMPT`） | `--config` 模式相对进程 cwd 解析；目录模式 `settings.json` 相对对应配置目录解析 |

多模型别名混编、`protocol` 归一化与单价规则见 [MODELS.md](MODELS.md)；`listRecentRuns(workspace, options?)` 通过 `.clawminions/runs-index.json`（缺失/损坏时从 `meta.json` 或旧 `state.json` 自动重建；工作区搬迁后按当前运行目录修正旧路径；同一进程内按工作区串行协调索引修复与更新）按 `updatedAt` 倒序毫秒级返回并支持分页与过滤。`src/backend/resource-coordinator.ts` 负责插件/MCP/技能/配置/适配器链与 limits 热重载协调。`maxSteps`、`maxStalledSteps` 对已驻留的会话同步生效。会话持有创建时的插件和 MCP 工具实例；重载供新会话使用，旧实例在最后一个引用它的会话移除或进程退出时释放。`src/backend/runtime-bridge.ts` 构造共享的 `CliRuntimeBridge`，`src/cli/headless-runner.ts` 承载 `--plain`/`--verbose` 非交互执行，`src/backend/session-manager.ts` 管理多会话温缓存 LRU/TTL 回收（受理、执行、手动压缩和等待输入期间不驱逐会话）与工作区共享 `WorkspaceTracker` CAS；模型配置 CRUD 统一收口在 `src/config/profiles.ts`（`saveModelProfileFile` / `deleteModelProfileFile` / `readModelProfileRaw`），运行归档导入导出收口在 `src/config/run-archive.ts`。`resume`/追问复用原 `runs/<runId>/` 目录并累计账本，不再为每次续跑新建时间戳目录。桥接 `sendFromUser` 要求存在活动会话；待命或仅加载历史快照时明确报错，由调用方通过 `continueRun` 恢复会话后再发送，避免把未投递输入确认成成功。

同一桥接实例并发冷恢复同一 `runId` 时共享 Runtime。活跃 turn 的定向消息用 `sendFromUser`，不接受 `targetId` / `targetIds` 追问。`submitContinuation`（含启动）、`submitAnswer` 和 `retryMinion` 受理后才 ACK，预检失败直接拒绝；提交成功不代表完成。前两者是可选接口，返回的 `completion` 才是结算结果；`continueRun` 和 `replyQuestion` 仍等待整个 turn。运行列表在账本结算后才通知空闲。`compact` 的 `resumed` 由 Runtime 判断。
