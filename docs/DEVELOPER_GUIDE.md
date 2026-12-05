# ClawMinions 开发指南

本手册是**当前源码的统一阅读入口**：先说明文件与调用关系，再给出启动、配置、能力、观测、测试和扩展方法。原始理念见[项目 README](../README.md)，设计路线见[原始 MVP 设计稿](MVP_DESIGN.md)；后者包含未实现方向，不应当作现有 API 文档。

## 1. 当前实现与阅读路线

当前是 TypeScript / Node.js >=22、零第三方运行时依赖的务实实现（当前基线 `v0.1.0`）。它提供统一 Minion 实体、动态递归转授与自治团队编排（含可选递归 `org.retire` 与非打断式用户插话 `sendFromUser`）、零拷贝 `writablePaths` 写边界与客观 `AcceptanceGate` 验收门禁、事件驱动调度、OpenAI 兼容默认 SSE 流式工具循环（含 `tool.start` 预发信号、只读并发、多模态 `contentParts`、凭据掩码、`ModelErrorKind` 错误分类、截断自愈、KV 前缀缓存保活与固定步长折叠、JSON 参数修复）、`~/.clawminions` 全局 + 项目 `.clawminions` 双层资源发现、按需延迟激活的零依赖 MCP 桥接、按需只读加载的 `SKILL.md` 技能体系（`skill.load` / `/skill:<name>`）、统一插件与前端宿主桥接（`ClawPlugin` / `CliRuntimeBridge`，含 `addCommand` 与 `onModelSwitch` 联动钩子）、零依赖交互式终端界面（支持零参数待命进入、默认 `inline` 对话流 + 全套控制 `/` 命令、多行粘贴折叠/`@文件`/`!命令`/Markdown 排版、`--dashboard` 全屏四面板看板、`zh`/`en` × `ship`/`plain` 纯展示文案包、`reef`/`pink`/`yellow`/`green` 主题皮肤及 `watch` 旁路观察与 `mock` 演示）、用户自定义模型组 JSON 与独立 `limits.json` 预算解耦、CLI（支持 `--model`、`--config`、`resume` 跨进程续跑、`watch` 实时观察与 `trace` 轨迹分析）、独立可执行发行包（`clawminions.exe`）与标准 npm 包、根 SDK barrel、共享工作区原子写、零重复拷贝 Git 快照和透明文件账本。业务角色与组织策略不写在 core 内。

建议先按第 2 节打开文件，再跟第 3 节追踪一次调用。修改调度查[核心参考](reference/CORE.md)，修改 HTTP/工具协议查[模型参考](reference/MODELS.md)，修改文件/Shell/恢复查[工作区与快照参考](reference/WORKSPACE_SNAPSHOTS.md)，修改终端界面与交互前端查[终端界面参考](reference/TUI.md)。跨模块不变量见[实现契约](IMPLEMENTATION_CONTRACT.md)。

## 2. 完整文件地图

### 2.1 生产源码：48 个 TypeScript 文件和 1 个提示词

核心运行时、适配器、能力、宿主与 CLI 共 **18 个 TypeScript 文件** + **1 个提示词**，另加 `src/tui/` 终端界面前端 **30 个 TypeScript 文件**：

| 文件 | 导出 / 入口 | 职责与直接关系 |
| --- | --- | --- |
| [src/index.ts](../src/index.ts) | 根 SDK barrel | 统一重导出核心类型、Runtime、LlmRunner、适配器、能力工厂、Skill/Home 发现、插件/TUI 宿主、CLI 辅助函数与 TUI API |
| [src/host/index.ts](../src/host/index.ts) | `PluginRegistry`、`loadPluginModule`、`ClawPlugin`、`ClawPluginAPI`、`CliRuntimeBridge`、`CliTuiHost` | 零依赖统一扩展宿主：能力、斜杠命令（`addCommand`）、模型切换联动钩子（`onModelSwitch`）、模型适配器、Runner 包装、快照模式、事件/状态监听与交互 TUI 桥接 |
| [src/core/types/index.ts](../src/core/types/index.ts) | 类型与接口，见下表 | 全部模块共享的纯类型边界；不做 IO |
| [src/core/capability/index.ts](../src/core/capability/index.ts) | `CapabilityRegistry` | Runtime 使用；唯一注册、授权校验、`bundle:<name>` 展开与延迟投影 |
| [src/core/mailbox/index.ts](../src/core/mailbox/index.ts) | `Mailboxes` | Runtime 使用；双向连通、消息队列、联系人替换与清理 |
| [src/core/runtime/index.ts](../src/core/runtime/index.ts) | `Runtime implements RuntimePort` | 组合 registry/mailbox，调用 Runner，持有组织/历史/等待拓扑/递归退役/验收门禁/KV 加权预算/实时 `updateConfig` 与 `sendFromUser`，支持 `hydrate`/`continueRun` |
| [src/runners/llm-loop/index.ts](../src/runners/llm-loop/index.ts) | `LlmRunner implements Runner`、`buildSystemPrompt`、`buildStepContext`、`compactWireHistory`、`repairJsonArguments` | 调 ModelAdapter，发出 `tool.start` 后按只读批量并发+写屏障调用 context.invoke，静态前缀（含按需技能目录）+ wire 尾态注入、固定步长折叠、JSON 参数修复 |
| [src/adapters/llm/index.ts](../src/adapters/llm/index.ts) | `OpenAIAdapter implements ModelAdapter`、`ModelRequestError`、`redactSecrets`、`OpenAIAdapterOptions` | 别名配置（支持 `setModels` 热切换）→原生 fetch 默认 SSE 流式、重试/超时、多模态、凭据掩码与用量校验 |
| [src/capabilities/org/index.ts](../src/capabilities/org/index.ts) | `createOrgCapabilities(snapshot?, opts?)`、`createDiscoveryCapability`、`createNotifyUserCapability`、`compactMember` | 将 RuntimePort 包装为默认 **10 个**普通能力（可选 +3 快照能力、+`cap.activate`、按需可选 +`org.notify_user`） |
| [src/capabilities/workspace/index.ts](../src/capabilities/workspace/index.ts) | `createWorkspaceCapabilities(options?)`、`WorkspaceTracker`、`readWorkspaceSlice`、`BoundedText`、`runShell` | 6 个文件/搜索/Shell 能力（保留 `.git`/`.claw`/`.clawminions` 边界）、同目录临时文件原子写、`writablePaths` 拦截与 CAS 冲突检测 |
| [src/capabilities/mcp/index.ts](../src/capabilities/mcp/index.ts) | `connectMcpCapabilities(servers, opts?)`、`McpServerConfig`、`McpServerStatus` | 零依赖 `stdio` 与 Streamable HTTP MCP 客户端桥接（支持 `tolerant` 容错状态汇总与 `deferred` 延迟能力包） |
| [src/capabilities/skills/index.ts](../src/capabilities/skills/index.ts) | `discoverSkills`、`createSkillCapability`、`parseSkillMarkdown`、`loadSkillBody`、`formatSkillUserPrompt` | 零依赖 `SKILL.md` 技能目录扫描、按需只读加载能力 `skill.load` 与 `/skill:<name>` 提示词展开 |
| [src/adapters/snapshot/index.ts](../src/adapters/snapshot/index.ts) | `createSnapshotAdapter(workspace, mode, opts?)`、`SnapshotAdapterOptions` | noop 与零重复拷贝 git-shadow 的 capture/diff/restore |
| [src/adapters/telemetry/index.ts](../src/adapters/telemetry/index.ts) | `FileTelemetry`、`LedgerSummary` | JSONL 事件、state 原子替换、汇总计数与估算价格（支持 `setPrices` 热更新） |
| [src/cli/config.ts](../src/cli/config.ts) | `ClawConfig`、`ClawLimitsConfig`、`loadConfig(path)`、`parseLimitsConfig` | 严格校验单文件配置与独立 `limits.json` 预算配置 |
| [src/cli/home.ts](../src/cli/home.ts) | `loadClawEnvironment`、`ensureClawHomeScaffold`、`discoverModelProfiles`、`discoverPlugins`、`discoverMcpServers`、`listRecentRuns` | `~/.clawminions` 全局 + `<workspace>/.clawminions` 项目双层目录初始化、自动发现、旧本地配置平滑迁移与持久化 |
| [src/cli/trace.ts](../src/cli/trace.ts) | `analyzeRun`、`renderTraceText`、`renderTraceHtml`、`resolveRunDirectory` | 零依赖 `events.jsonl` 并发泳道、瓶颈步、KV 缓存骤降分析与离线 HTML 甘特报告 |
| [src/cli/index.ts](../src/cli/index.ts) | `main(args?, mainOptions?): Promise<number>`、`buildModelHints`、`loadDotEnvFile` | 唯一 CLI 装配入口（支持零参数交互待命、`--model`、`--config`、`resume`、`watch`、`trace` 与完整同进程热切换桥接） |
| [src/prompts/prime.txt](../src/prompts/prime.txt) | 英文初始指令资产 | 极简初始总包身份定位（同时内置编译兜底以支持单文件二进制独立运行） |

终端界面前端 `src/tui/`（**30 个 TypeScript 文件**，详见[终端界面参考](reference/TUI.md)）：

| 文件 | 导出 / 入口 | 职责与直接关系 |
| --- | --- | --- |
| [src/tui/index.ts](../src/tui/index.ts) | `launchCliTui`、`watchRunTui`、`createTuiPlugin` 等 | TUI 公共 barrel（`exports["./tui"]`），串联默认布局运行与 `watch --dump` 静态输出 |
| [src/tui/term/ansi.ts](../src/tui/term/ansi.ts)、[width.ts](../src/tui/term/width.ts)、[keys.ts](../src/tui/term/keys.ts) | `detectColorDepth`、`Styler`、`visWidth`、`wrapAnsi`、`KeyParser`、`LineEditor` | 零依赖终端底座：颜色深度探测、CJK/Emoji/ANSI 精确列宽、多行粘贴折叠、输入历史、`@文件` 补全与字素级行编辑 |
| [src/tui/term/inline-screen.ts](../src/tui/term/inline-screen.ts)、[screen.ts](../src/tui/term/screen.ts) | `InlineScreen`、`DifferentialScreen`、`encodeOsc7501` | 默认滚动区 + 底部原地重绘（IME 光标定位）与备用屏逐行 Diff 刷屏（CSI 2026 / OSC 7501） |
| [src/tui/skin/types.ts](../src/tui/skin/types.ts)、[presets.ts](../src/tui/skin/presets.ts)、[loader.ts](../src/tui/skin/loader.ts) | `BUILTIN_THEMES`、`registerTheme`、`loadUserSkinConfig`、`resolveSkin`、`saveUserPreference` | `reef`/`pink`/`yellow`/`green` 调色板、小船动画、4 种头像预设、`~/.clawminions/ui.json` + `.clawminions/ui.json` 层叠合并 |
| [src/tui/i18n/words.ts](../src/tui/i18n/words.ts) | `WORD_PACKS`、`buildWords`、`tr`、`parseLanguage`、`parseStyle` | `zh`/`en` × `ship`/`plain` 四套纯展示文案包（不进入模型输入输出） |
| [src/tui/model/view-model.ts](../src/tui/model/view-model.ts)、[tree.ts](../src/tui/model/tree.ts) | `RunView`、`Phrase`、`buildForest`、`flattenForest`、`traceWaitChain` | 视图状态模型、语言无关短语 `Phrase`、成员树筛选与 `waitFor` 环路检测 |
| [src/tui/adapter/raw-event.ts](../src/tui/adapter/raw-event.ts)、[reduce.ts](../src/tui/adapter/reduce.ts)、[state.ts](../src/tui/adapter/state.ts) | `reduce`、`summarizeToolArgs`、`classifyError`、`hydrateFromState` | 事件归约、模型错误原意保留分类、KV 缓存省钱估算与 `state.json` 补全 |
| [src/tui/state/store.ts](../src/tui/state/store.ts) | `Store` | 节流订阅容器（`apply`/`hydrate`/`reset`/`setPrices`/`flush`） |
| [src/tui/source/types.ts](../src/tui/source/types.ts)、[bridge-source.ts](../src/tui/source/bridge-source.ts)、[telemetry-source.ts](../src/tui/source/telemetry-source.ts)、[mock-source.ts](../src/tui/source/mock-source.ts) | `RunSource`、`BridgeSource`、`TelemetrySource`、`MockSource` | 同进程会话/资源热控桥接、200ms 只读 `.claw` 轮询与免 API Key 双轮演示剧本 |
| [src/tui/ui/inline.ts](../src/tui/ui/inline.ts)、[markdown.ts](../src/tui/ui/markdown.ts)、[controller.ts](../src/tui/ui/controller.ts)、[top-bar.ts](../src/tui/ui/top-bar.ts)、[format.ts](../src/tui/ui/format.ts) | `runInlineApp`、`SLASH_COMMANDS`、`suggestCommands`、`renderMarkdownLines`、`runTuiApp`、`renderTopBar`、`renderSquadStrip` | 默认 inline 对话 + 全套控制 `/` 命令选择器、零依赖终端 Markdown 渲染、全屏看板主控、顶栏与实时脉搏条 |
| [src/tui/ui/chat-panel.ts](../src/tui/ui/chat-panel.ts)、[tree-panel.ts](../src/tui/ui/tree-panel.ts)、[stats-panel.ts](../src/tui/ui/stats-panel.ts)、[diff-panel.ts](../src/tui/ui/diff-panel.ts)、[receipt.ts](../src/tui/ui/receipt.ts) | `renderChatPanel`、`renderTreePanel`、`renderStatsPanel`、`renderDiffPanel`、`renderExitReceipt` | 四大看板面板（甲板/名单/统计/船舱）与退出账单回执 |

共享类型按用途分组，所有名称都导出：

| 用途 | 类型 |
| --- | --- |
| JSON / 授权 / 消息 | `JsonObject`、`CapabilityGrant`、`Message`、`ToolCall`、`ChatContentPart`、`ChatMessage`、`Usage` |
| 成员、契约与工具 | `WaitMode`、`AcceptanceGate`、`MinionSpec`、`Minion`、`CapabilityDefinition`、`Capability`、`CapabilityContext` |
| 运行 | `RunnerContext`、`RunnerResult`、`Runner`、`RuntimeLimits`、`RuntimeResult`、`RetireResult`、`RuntimeOptions`、`RuntimePort` |
| IO 端口 | `RuntimeEvent`、`Telemetry`、`SnapshotAdapter`、`ModelConfig`、`ModelErrorKind`、`ModelRetryInfo`、`ModelRequest`、`ModelResponse`、`ModelAdapter` |

### 2.2 配套文件

| 文件 | 用途 / 修改时注意 |
| --- | --- |
| [package.json](../package.json) | Node >=22、ESM、CLI bin（`clawminions`）、`files` 发布白名单、3 个 exports（`.`/`./cli`/`./tui`）与构建/发布 scripts；只有开发依赖 |
| [package-lock.json](../package-lock.json) | 精确依赖解析；依赖变更用 npm 更新，不手编锁文件 |
| [tsconfig.json](../tsconfig.json) | ES2023 / NodeNext、strict/noUncheckedIndexedAccess、声明与 sourceMap；只 include `src/**/*.ts` |
| [.gitignore](../.gitignore) | 忽略 node_modules/dist/release/*.tgz、私钥/本地配置/.env、.claw/日志及可选 Python 缓存；不是秘密脱敏或权限隔离 |
| [claw.config.example.json](../claw.config.example.json) | 单文件模式可复制的配置模板（含 `planner`/`manager`/`worker` 别名及显式 `"ui"` 示例）；模型是占位值，价格 0 |
| [scripts/copy-assets.mjs](../scripts/copy-assets.mjs) | 编译后递归复制 src/prompts 到 dist/prompts |
| [scripts/build-bundle.mjs](../scripts/build-bundle.mjs) | 用 esbuild 生成零依赖单文件 ESM CLI 入口 `dist/bundle/clawminions.mjs` |
| [scripts/build-release.mjs](../scripts/build-release.mjs) | 生成跨平台免安装发行包 `release/clawminions-v<ver>-<platform>-<arch>.zip/.tar.gz`（含 `clawminions.exe` 及示例模板） |
| [scripts/install.ps1](../scripts/install.ps1)、[scripts/install.sh](../scripts/install.sh) | 将 `clawminions` 一键安装至 `~/.clawminions/bin` 并初始化四大扩展目录 |
| [experiments/offline-demo.ts](../experiments/offline-demo.ts) | 三种确定性 Runner fixture；使用生产 Runtime/工具/账本，不调 LLM |
| [experiments/README.md](../experiments/README.md) | 实验运行、产物解释与尚未执行的真实模型任务卡 |
| [tests/runtime.test.ts](../tests/runtime.test.ts) | 13 个纯运行时/自定义 Runner 测试 |
| [tests/recovery.test.ts](../tests/recovery.test.ts) | 25 个失败恢复、预算折算、wait/spawn_team/standby/manager、跨进程 hydrate/continueRun、waitMode:any、热重配、递归 retire 与实时事件/用户插话测试 |
| [tests/model.test.ts](../tests/model.test.ts) | 23 个适配器/runner 协议、SSE 流式与空闲超时重试、思考别名封装、`tool.start` 预发与 `ModelErrorKind` 分类、只读并发、缓存/推理 Token、折叠、JSON 修复、凭据掩码、截断自愈与多模态测试 |
| [tests/workspace.test.ts](../tests/workspace.test.ts) | 7 个真实文件原子写/CRLF 区间读取/Shell/零重复拷贝 Git 快照（含保留配额与排除项）/noop 与 WorkspaceTracker CAS 冲突检测测试 |
| [tests/composition.test.ts](../tests/composition.test.ts) | 14 个账本（含缓存折扣估价与 `onPersistState`）、严格配置校验、根 barrel、MCP stdio/HTTP 延迟激活、`workspace.denied`/`workspace.conflict`、`ClawPlugin` 扩展、`org.spawn(stepBack)` 与 AcceptanceGate 测试 |
| [tests/cli.test.ts](../tests/cli.test.ts) | 4 个编译 CLI + 本地 HTTP 端到端、`--opt=value`/`--`/`.env` 加载、`CliRuntimeBridge` 交互会话（含 `--plain`/`--plugin`）与启动前凭据检查测试 |
| [tests/tui.test.ts](../tests/tui.test.ts) | 5 个 TUI 主题/头像/皮肤层叠、Store/Reducer/四面板 CJK 宽度对齐、`watch mock --dump`、四套文案包与 `Phrase` 中立性及 inline `/` 命令交互测试 |
| [tests/productization.test.ts](../tests/productization.test.ts) | 4 个双层目录自动发现与旧配置迁移、零参数交互待命 + `/model` 联动 `onModelSwitch` 切换配套预算 + `/skill:<name>` + `/trace`、单文件 bundle 独立运行及多行粘贴折叠/历史/`@文件`/Markdown 测试 |
| [README.md](../README.md)、[docs/README.md](README.md) | 项目入口和文档导航；本手册、实现契约、4 个 reference 与原始设计组成完整文档集 |

`dist/`、`release/`、`node_modules/`、`.claw/` 是生成物，不是额外源码。仓库提供根 API barrel [`src/index.ts`](../src/index.ts)、双层配置与扩展自动发现（`~/.clawminions` + `<workspace>/.clawminions`），不包含内置服务端或 Web 包。

## 3. 从命令行到交付的调用链

1. `main()` 解析参数并判定模式（`run` / `resume` / `watch` / `trace`）。`--help` / `--version` 直接打印并退出 0；`trace` 直接读取 `.claw/runs/<runId>/events.jsonl` 输出终端报告（及可选 `--html`）并退出 0；`watch` 调用 `watchRunTui()` 旁路轮询 `.claw/runs/<runId>` 或运行内置 `mock` 演示（传入 `--dump` 时渲染单视图并退出 0），不做 `preflight()`。
2. `run`/`resume` 先加载 `<workspace>/.env`、进程 cwd `.env`（及未传 `--config` 时的 `~/.clawminions/.env`）。若未传 `--config`，`loadClawEnvironment()` 自动初始化并扫描 `~/.clawminions/` 与 `<workspace>/.clawminions/` 下的 `models/*.json`、`limits.json`、`settings.json`、`plugins/`、`mcp/` 与 `skills/`，应用已启用插件并触发 `onModelSwitch` 钩子；若显式传入 `--config <path>`，则严格只按该单文件配置与 `--plugin` 装配。
3. 创建 `OpenAIAdapter(config.models, 重试/超时选项)`。非待命运行前对当前激活模型组全部别名调用 `preflight()`，缺凭据则直接报错退出（码 1）且不建运行目录；若在交互式 TTY 下零参数进入待命界面（`clawminions` 无目标文本），则先挂载 TUI 供用户执行 `/model`、`/budget`、`/reload` 等操作，待首次提交目标时再执行 `preflight()` 与初始化 `.claw/runs/<runId>/`。
4. 实际启动运行时生成 runId，创建 `<workspace>/.claw/runs/<runId>/` 的 `FileTelemetry`（挂载 `run.log` 观察器，`--verbose` 同步 `stderr`），写 `.claw/latest.json`。创建 `WorkspaceTracker`（`resume` 时从旧 `state.json` 恢复 `touchedByMinion`），组合 6 个 workspace 能力、10 个 org 能力、可选 3 个快照能力、已启用技能存在时的 `skill.load`、MCP/插件能力及存在 `bundle` 时的 `cap.activate`，构造 `LlmRunner` 与 `Runtime`（`resume` 模式走 `Runtime.hydrate`）。
5. 判定交互式前端：`useTui = Boolean((mainOptions.isTTY ?? (stdin.isTTY && stdout.isTTY)) && !plain && !verbose)`。启用时构建 `CliRuntimeBridge`（支持首帧事件回放、待命首轮启动、同窗口 `/new`、`/resume`、`/model`、`/budget`、`/plugins`、`/mcp`、`/skills`、`/reload`、`/trace` 及插件自定义命令），默认挂载 `launchCliTui`。正常带目标 `run` 读取 `prime.txt`（单文件二进制内置兜底），以 `name:'initial'`、`defaultModel`、全部已注册能力且 `delegable:true` 调 `start()`。
5. Runtime 从邮箱取出一批消息，在全局并发与 turn 预算内唤醒 Runner。同一成员一次最多一个 turn；无消息时睡眠，不定时调用模型。
6. LlmRunner 将信箱消息转为 user 历史，每一步通过 `buildSystemPrompt` 生成静态 `messages[0]` 系统前缀（不随步数抖动以保活 KV Cache），通过 `buildStepContext` / `attachStepContext` 在 wire 尾部临时注入易变状态（`Live teammates`、`awaitedBy`、`budgetStatus`、`Final step`），并在超长历史时按固定步长折叠旧工具输出。Adapter 以默认 SSE 流式请求发送到兼容端点。
7. 同一 assistant 回复中连续的 `readOnly: true` 工具调用并发执行，写或组织变更调用自然作为顺序屏障并保持原始 `toolCallId` 顺序；参数原生 `JSON.parse` 失败时先由 `repairJsonArguments` 兜底。Runtime 经 `context.invoke()` 检查当前授权，结果/错误写回历史；每步完成后调 `checkpoint()` 持久化 `state.json`。
8. 新成员/新消息唤醒调度器；org 操作改变组织，文件工具在 `writablePaths` 与 `WorkspaceTracker` CAS 保护下改变共享工作区。普通文本只结束 turn；必须 `org.complete`（且通过可选 `AcceptanceGate` 校验）才成为最终交付。
9. `ask_user` 进入 `waiting`（保持提问方 `waiting` 状态）并合作式取消活动 turn；TUI 通过 `bridge.replyQuestion()`（或纯文本 TTY 经同实例 `resume()`）送回提问成员，非 TTY 退出码 2 后可用 `clawminions resume` 跨进程恢复。TUI 中按 `/exit`、`q` 或 `Ctrl+C` 退出会先调用 `activeRuntime.stop()` 合作式收尾；完成/停止后等活动任务与持久化结束，CLI 写 `summary.json`，输出（纯文本模式附交付正文及）3 行摘要（`Summary` / `Log` / `State`）。

根成员 turn 失败会停止；子成员失败（重试耗尽）后保留历史、进入 `failed` 休眠，并通知最近的存活上级，直到收到新消息才再被调度。无活动任务且无人交付/提问时，有限次唤醒根处理死锁，之后停止。`state.json` 既是可读观测，也支持 `Runtime.hydrate` / `continueRun` 跨进程恢复。详细状态与 revision 规则见[核心参考](reference/CORE.md)。

## 4. 安装、构建与 CLI

```powershell
npm ci
npm run check
npm run build
npm run demo
node dist/cli/index.js --help

Copy-Item claw.config.example.json claw.config.local.json
# 修改真实模型名与端点。密钥只放本地环境，不写入示例。
$env:OPENAI_API_KEY = "your-secret"
npm start -- --config claw.config.local.json --workspace . "你的目标"
```

| script | 精确行为 |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json`；检查 src，不包含 tests/experiments |
| `npm test` | `tsx --test tests/*.test.ts`；测试/实验由 tsx 执行，不等于经过本项目 tsc include |
| `npm run check` | typecheck 成功后运行 test |
| `npm run build` | 清空 dist 后由 tsc 生成 JS/声明/map，复制提示词，并由 esbuild 生成单文件 `dist/bundle/clawminions.mjs` |
| `npm run build:release` | 执行 `build` 并打包免安装发行目录与压缩包 `release/clawminions-v<ver>-<platform>-<arch>.zip/.tar.gz` |
| `npm start -- ...` | tsx 执行 src/cli/index.ts，开发模式无需先 build |
| `npm run demo -- [path]` | tsx 执行离线实验；可传一个输出目录位置参数 |

编译后入口为 `node dist/cli/index.js ...` 或单文件 `node dist/bundle/clawminions.mjs ...`；可通过 `pwsh ./scripts/install.ps1`（或 `./scripts/install.sh` / `npm install -g .`）全局安装 `clawminions` 命令。

### 参数、路径与退出码

支持四种子命令模式：

- 主运行（交互式 TTY 下省略 `"goal"` 即进入待命会话）：`clawminions [options] [--] ["goal"]`
- 断点续跑：`clawminions resume [runDir|state.json|latest] [options] [--] ["answer or follow-up"]`
- 终端观察/演示：`clawminions watch [runDir|latest|mock] [--workspace path] [--skin reef|pink|yellow|green|path] [--avatar preset] [--dashboard] [--ascii|--unicode] [--no-bell] [--speed N] [--dump view]`
- 轨迹诊断：`clawminions trace [runDir|latest] [--workspace path] [--html report.html]`

| 参数 | 默认 / 语义 |
| --- | --- |
| `--help` / `-h` | 出现在 `--` 前任何位置即打印帮助并返回 0，不读取配置、不访问模型 |
| `--version` / `-v` | 出现在 `--` 前任何位置即打印版本号并返回 0 |
| `--model profile` | 指定使用 `~/.clawminions/models` 或 `<workspace>/.clawminions/models` 下的 `<profile>.json` 模型组 |
| `--config path` | 显式指定单个 JSON 配置文件（相对**进程 cwd**）；传入时跳过 `~/.clawminions` 目录自动扫描，保持确定性单文件行为 |
| `--workspace path` | 进程 cwd；相对路径用 resolve 变绝对路径，作为共享文件目录 |
| `--snapshot noop\|git-shadow\|<plugin-mode>` | 覆盖 `limits.json` / `config.snapshot`；缺省 `noop`（支持插件注册的自定义快照模式） |
| `--max-tokens N` | 覆盖 `limits.maxTokens`（并按 80% 重算 `warnTokens`；`resume` 模式下也会传递为续跑预算上限） |
| `--skin theme\|path` | 覆盖 TUI 主题（`reef` \| `pink` \| `yellow` \| `green` 或主题别名）或加载自定义皮肤 JSON 文件（`resolveSkin` 默认 `reef`） |
| `--avatar preset` | 覆盖 TUI 头像预设（`kaomoji` \| `claw` \| `minimal` \| `none`，默认 `kaomoji`） |
| `--dashboard` | 使用全屏四面板看板（`layout: 'dashboard'`）替代默认的 `inline` 对话流 |
| `--ascii` / `--unicode` | 强制指定 TUI 字符集（缺省自动检测：Windows 无 `WT_SESSION`/`TERM_PROGRAM`/`VSCODE_PID` 时用 `ascii`，否则 `unicode`） |
| `--no-bell` | 禁用 `org.ask_user` 暂停时的终端响铃（`\x07`） |
| `--speed N` | 仅 `watch mock` 模式：回放倍速（`Math.max(0.1, Number(value) || 1)`） |
| `--dump inline\|chat\|tree\|stats\|diff\|receipt` | 仅 `watch` 模式：跑完数据流后向 stdout 打印单次静态渲染并退出 0 |
| `--plugin path` | 可重复指定；动态加载扩展插件模块（在自动扫描插件与 `config.plugins` 之后按顺序执行） |
| `--log path` | 额外将带时间戳的可读事件日志写入指定路径（默认始终写入 `.claw/runs/<runId>/run.log`） |
| `--html path` | 仅 `trace` 模式：输出离线单文件 HTML 并发泳道与甘特报告 |
| `--plain` | 即使处于交互式 TTY 且已注册 TUI 宿主，也强制禁用 TUI，保持纯文本静默输出（亦支持 `--plain=true\|false\|1\|0`） |
| `--verbose` | 显式将实时事件流镜像输出到 stderr 并禁用 TUI（亦支持 `--verbose=true\|false\|1\|0`） |
| 其他非选项参数 | 主运行用空格连接为 goal；`resume` 首项为 `<runDir\|state.json\|latest>`，其余连接为答复或新一轮目标；`watch`/`trace` 首项为可选目标 |

支持 `--opt value` 与 `--opt=value` 两种写法，以及 `--` 结束选项解析（`--` 之后的 `--help` / `--verbose` 等均原样进入目标文本）；选项缺值报错，未知 `--*` 报错。非交互或 `--plain`/`--verbose` 下主运行无目标时打印帮助并返回 1；交互式 TTY 下无目标进入待命 TUI（未启动运行直接退出返回 0）。

| 退出码 | 实际路径 |
| --- | --- |
| `0` | help、`trace` 完成、`watch` 完成，或 Runtime 返回 completed |
| `1` | 无目标、`resume` 缺目标、非法选项，或顶层抛错（配置/JSON/启动等）；可执行入口向 stderr 打印 `ClawMinions: ...` |
| `2` | Runtime stopped（预算、死锁、失败、中断或未完成时提前退出 TUI），或非 TTY 下 waiting |

SIGINT 与 SIGTERM 均调 `runtime.stop('Interrupted by user')`，是合作式停止而非强杀。非交互澄清会明确提示续跑命令（`clawminions resume "<stateDirectory>" "<answer>"`）并退出 2；跨进程可通过 `clawminions resume` 恢复 `waiting` 澄清、`stopped` 提预算续跑或 `completed` 多轮续写。进入 start/run 的 try/finally 后会 finish 账本并输出 3 行精简摘要（`Summary` / `Log` / `State`）；在读配置、构造适配器或读 prompt 时提前失败，不保证产生完整 summary。

## 5. 配置：双层目录中心、单文件模式与真实默认值

支持两种配置入口（类型与解析见 [config.ts](../src/cli/config.ts)、[home.ts](../src/cli/home.ts)、[ModelConfig](../src/core/types/index.ts)）：

1. **默认双层目录模式（未传 `--config`）**：自动扫描全局 `~/.clawminions/`（可用 `CLAWMINIONS_DIR` 覆盖）与项目 `<workspace>/.clawminions/`（同名项项目覆盖全局）：
   - `models/*.json`：每份 JSON 代表一套模型组（含 `defaultModel`、`models`、可选展示名 `name`/`description` 与插件可读元数据 `meta`；单别名时 `defaultModel` 可省略）；
   - `limits.json`：独立共享的预算与运行上限（`limits`、`maxSteps`、超时/重试、`snapshot` 等，亦支持顶层扁平书写 `maxTokens` 等字段）；
   - `settings.json`：持久化 `activeModelProfile`、`disabledPlugins`、`disabledMcp`、`disabledSkills`、`promptFile`；
   - `plugins/`：扫描单文件 `*.{mjs,js,cjs,ts}` 或含 `package.json`/`index.*`/`plugin.*` 的一级子目录；
   - `mcp/`：扫描 `mcp.json` 与 `mcp/*.json`（兼容单服务对象或 `{ mcpServers }`，支持 `${ENV}` 插值）；
   - `skills/`：扫描 `skills/<name>/SKILL.md`（或 `<name>.md`），提取 YAML frontmatter 的 `name` 与必填 `description`。
2. **显式单文件模式（传入 `--config <path>`）**：仅读取指定 JSON 文件（见[示例](../claw.config.example.json)），不扫描 `~/.clawminions/`，用于独立黑盒回归与脚本化确定性运行。

| 字段 | 缺省行为 / 校验 |
| --- | --- |
| `defaultModel` | 必填非空字符串；models 中必须有对应的真值条目；这是别名，不是供应商模型 ID |
| `models` | 必填非数组对象；每条 `.model` 必须非空字符串；未知模型字段被 `loadConfig` 拒绝 |
| `models[alias].model` | 实际发送的模型名称；alias 是任意配置键（如 `planner`/`manager`/`worker`），成员仅持有 alias |
| `.description` | 可选字符串；由 CLI `buildModelHints` 结合价格倍率格式化为路由提示，仅展示给持有委派权的成员 |
| `.baseUrl` | 未提供时 `https://api.openai.com/v1`；truthy 值经 URL + HTTP(S) 检查；adapter 追加 `/chat/completions`（若已以此结尾则不追加） |
| `.apiKey` / `.apiKeyEnv` | adapter 优先直接 apiKey，否则读取 apiKeyEnv 指定的环境变量；配置了变量但缺值会报错；可不配置认证以接本地端点 |
| `.headers` | 自定义字符串键值头；adapter 再设置 content-type，有有效 key 时再设置 Bearer Authorization |
| `.stream` | 可选布尔，默认 `true`（SSE 流式请求，附 `stream_options.include_usage`）；传 `false` 走非流式 JSON |
| `.thinkingLevel` / `.thinkingField` | 可选非空字符串；底层思考等级统一绑定在模型别名配置中（Agent 侧不感知或选择 `thinkingLevel`）。非空且不为 `"none"` 时按 `thinkingField`（默认 `reasoning_effort`）发送 |
| `.requestOptions` | 可选 JSON 对象；provider 专有请求字段原样透传合并到 chat completions 请求体 |
| `.inputCostPerMillion` / `.cachedInputCostPerMillion` / `.outputCostPerMillion` | 可选、有限非负数；`cachedInputCostPerMillion` 用于服务商缓存命中部分的折扣估价（缺省回退 `inputCostPerMillion`），未配置价格按 0 估价 |
| `limits` | 值须安全整数，除 maxDeadlockWakeups/warnTokens 可为 0 外均 >=1；未知键会被 loadConfig 拒绝 |
| `maxSteps` | 单次 wake 最多模型步骤；正安全整数，默认 20 |
| `maxStalledSteps` | 连续多少步只重复本次 wake 中已出现过的相同调用且结果不变（或语义连续全报错步数达上限）时暂停 wake；正安全整数，默认 3 |
| `requestTimeoutMs` / `streamIdleTimeoutMs` | 单次模型 HTTP 尝试总超时（默认 300000）与 SSE 分片空闲假死超时（默认 90000）；均为正安全整数，超时可重试 |
| `maxRetries` | 瞬时失败的重试次数；非负整数，默认 2，0 关闭 |
| `retryBaseDelayMs` | 指数退避基数（1×、2×、4×…，减去最多 25% 抖动）；正安全整数，默认 1000 |
| `maxRetryDelayMs` | 可接受的最长等待（含服务端 Retry-After）；更长则直接失败；正安全整数，默认 30000 |
| `maxOutputChars` | 工作区文本输出保留字符基数；正安全整数，**库默认 16000，示例显式 12000**；截断提示另计 |
| `commandTimeoutMs` | shell 缺省超时；正安全整数，**库默认 120000，示例显式 30000** |
| `snapshot` / `snapshotMaxCount` / `snapshotExclude` | `snapshot` 默认 `noop`（可选 `git-shadow`，CLI 参数优先）；`snapshotMaxCount` 控制保留快照目录数（默认 20，0 关闭自动 GC）；`snapshotExclude` 追加排除路径段名 |
| `promptFile` | 可选自定义初始指令文件（非空字符串）；相对**进程 cwd**，不是配置所在目录或 workspace；默认按模块位置读 src/dist/prompts/prime.txt |
| `mcpServers` | 可选对象；按服务键配置 `stdio`（`command`/`args?`/`env?`/`cwd?`）或 HTTP（`url`/`headers?`）MCP 服务端，默认作为 `deferred: true` 能力包挂载 |
| `plugins` | 可选非空字符串数组；在单文件配置模式下按顺序显式加载自定义 `ClawPlugin` 模块（相对/绝对路径或包名；默认双层目录模式则自动扫描 `plugins/`） |
| `ui` | 可选非数组 JSON 对象；`loadConfig` 原样透传给 `bridge.uiConfig`，由内置 TUI 按 `UserSkinConfig` 解析（`language`/`style`/`layout`/`theme`/`colors`/`avatar`/`charset`/`seals`/`behavior.labels`，优先级高于 `.claw/ui.json` 与 `~/.clawminions/ui.json`、低于 `--skin` 等 CLI 参数）。**`resolveSkin` 代码默认 `theme:'reef'`、`language:'zh'`、`style:'ship'`、`layout:'inline'`、`avatar:'kaomoji'`；`claw.config.example.json` 中显式配置 `"theme":"pink"` 作为定制示例** |

Runtime limits 缺省是 `maxMinions:32`、`maxConcurrent:4`、`maxTurns:100`、`maxTokens:250000`、`warnTokens:floor(maxTokens*0.8)`、`maxDeadlockWakeups:1`。`loadConfig` 会拒绝顶层、`models[alias]`、`limits` 与 `mcpServers[name]` 中的未知配置键，防止拼写错误静默失效。maxMinions 含根与已退役成员，额度不因 retire 回补。maxTurns 在启动 turn 前计数，最后一个允许 turn 可以运行完。预算消耗将服务商已命中的 KV 缓存（`cachedInputTokens`）按 `0.2x` 权重折算（未缓存输入与输出按 `1.0x` 计，账本 `usage.totalTokens` 保持原始精确统计）。`warnTokens`（0 关闭）首次达到时发一次收尾提醒（总包已下放 `org.complete` 并休眠时直达活跃/等待中的交付负责人），并在 wire 尾部动态展示实时剩余额度（临近硬停线升级为 `FINAL CALL BEFORE HARD STOP`）。`maxTokens` 在 usage 返回/事件后生效：不再启动新 wake、新模型请求或 spawn，正在执行的步骤做完后停止；它不是调用前的费用硬限额，在途请求可能超出。

直接调用库绕过 `loadConfig` 时，仍由各模块构造器校验所需边界。Adapter 的 URL、环境变量、响应上限和 wire 工具名细节见[模型参考](reference/MODELS.md)。

## 6. 组织与快照能力

[createOrgCapabilities](../src/capabilities/org/index.ts) 返回 **10 个**组织能力；传入 SnapshotAdapter 时再加 `org.snapshot/diff/restore` 共 **13 个**（CLI 在 noop 模式下不传，避免为无效工具支付 schema 开销）；若已注册能力中存在 `bundle` 分组，CLI 会额外注册 `cap.activate`（`createDiscoveryCapability()`）。它们均是普通注册工具；schema 的 `additionalProperties:false` 是模型描述，**执行链没有通用 JSON-schema validator**。下面列出 schema 参数（`?` 为可选）；执行函数只做部分显式检查，实际组织约束由 Runtime 继续验证。

`MinionSpec` 的必需字段为 `name/instructions/model/capabilities`；grant 结构为 `{name:string, delegable?:boolean, deferred?:boolean}`（或简写能力名字符串，默认 `delegable:false`；支持 `"bundle:<name>"` 整体展开）。schema 中可选 `writablePaths:string[]`、`manager:string`、`contacts:string[]`、`start:'now'|'standby'`、`waitFor:string[]`、`waitMode:'all'|'any'`、`initialMessage:string`（`org.spawn`/`org.spawn_team` 另支持 `seedFiles` 与顶层 `gate`）。TypeScript spec 另外支持 `metadata`，但 org.spawn/configure 暴露的 JSON schema 没列出它；不要宣称模型 schema 已支持任意 metadata。

| 工具 | 参数 | 结果 / 约束 |
| --- | --- | --- |
| `org.list` | `id?` | `readOnly`；无 id：紧凑名单（id/name/model/writablePaths?/status/parentId、能力名、可转授能力名、contacts、截断的 note 与 lastError），不含 instructions/history；有 id（支持唯一名）：该成员完整 spec（去掉 history）。不做局部联系人可见性过滤 |
| `org.spawn` | `name, instructions, model, capabilities, writablePaths?, manager?, contacts?, start?, waitFor?, waitMode?, initialMessage?, seedFiles?, gate?` | 紧凑成员视图（不回显 instructions）；预算耗尽后拒绝；操作方须持有 org.spawn，每项子授权须可转授，联系人须存活、受 lifetime 额度限制；默认连向 `manager`（缺省为操作方），支持 `start:"standby"` 0-Token 待命、`waitFor`/`waitMode` 等待上游落定后自动唤醒及可选客观验收门禁 `gate` |
| `org.spawn_team` | `members[], gate?, stepBack?` | `{members, gateActive?, steppingBack?}`；单次原子批量建队，批内成员可在 `contacts`/`manager`/`waitFor` 中任意顺序前向互指；可选顶层 `gate`；`stepBack:true` 建队后立即结束本次唤醒休眠并释放并发槽位 |
| `org.configure` | `targetId, patch`（支持 `name/instructions/model/writablePaths/capabilities/contacts/waitFor/waitMode/initialMessage`）`, gate?` | 紧凑成员视图；自己/后代可管理；授权仍按**操作方**可转授子集校验；`contacts` 替换非上级关系并自动保留与 `parentId` 的连接；支持 `waitFor`/`waitMode` 热重配（含已提前 `idle` 目标自动结算）；`initialMessage` 改值不投递 |
| `org.retire` | `targetId, recursive?` | `{retired:true, retiredIds?, inProgress?, undelivered?}`：返回被裁撤成员正在处理和仍在排队的消息（每条正文截到 2000 字符）以便转派，并记为 dead letter；自己/后代；中断目标、清邮箱/联系人；默认只退役目标本人，`recursive:true` 时一并递归退役其全部存活后代（跨已退役中间节点仍可达）；退役根会停止任务 |
| `org.connect` | `leftId, rightId` | `{connected:true}`；两端存活（支持 ID 或唯一名），操作方管理至少一个端点；添加双向关系 |
| `org.send` | `toId?, toIds?, content, yield?` | 单目标 `{queued:true, recipientStatus, yielding?}`，多播 `{queued:true, recipients, yielding?}`；支持 `toIds` 群发与 `yield:true` 立即休眠，自动附带发件人客观 `touchedFiles`；目标须存活且已连通，允许自发消息 |
| `org.wait` | `minionIds?, mode?` | `{waiting, pending, settled?}`；等待指定成员（缺省为所有运行/排队/等待中的直接子成员）落定；`mode:"all"`（默认）全部落定后批量唤醒，`mode:"any"` 首个落定即唤醒并附 `[Still active: ...]`；自动透传未发 `org.send` 的叶子末轮回复与 `touchedFiles` |
| `org.ask_user` | `question` | `{waitingForUser:true}`；任何持有者都可发起，不限根；保持提问者 `waiting` 状态、暂停并中断活动 turn |
| `org.complete` | `output` | `{delivered:true}`；任何持有者可交付，不限根；若配置了 `AcceptanceGate`（`requiredFiles`/`forbiddenPatterns`/`protectedPaths`/`command`），先自动全量校验，未通过则抛出违规项列表打回修补 |
| `cap.activate` | `bundle?, names?` | 可选（仅存在 `bundle` 能力时注册）；将已持有但标记 `deferred:true` 的能力包或工具名激活，使下步加载其 schema |
| `org.snapshot` | `label?` | `{id}`；捕获共享工作区；无目标成员参数 |
| `org.diff` | `snapshotId` | `readOnly`；`{diff}`；A/M/D 摘要，不是完整 patch |
| `org.restore` | `snapshotId, lesson, targetId?` | `{restored:true,historyReset:true}`；target 默认操作方；先校验非空 id/lesson 和自己/后代关系，再恢复共享文件并重置 `WorkspaceTracker` CAS 状态，再清该目标历史/邮箱并排 lesson |

string 辅助检查要求非空/非空白，但保留原文本。spawn 要求 capabilities 数组；configure 要求 patch 为非数组对象。Runtime 再验证 spec、重复/未知授权、delegable 布尔、存活关系和管理链。普通调用仍须经过 `context.invoke()`，直接拿 RuntimePort 不是自带管理员权限。

**恢复作用域不要混淆：**snapshot 对同一共享工作区生效，targetId 只选择重置谁的会话历史；其他成员的文件不会因此隔离，其他活动写入也不会被恢复过程全局锁住。noop 的 restore 不改文件，但经 org.restore 仍会重置目标历史、发 lesson 和 `snapshot.restored`。git-shadow 的排除项、备份持久化、Git 根判定、非原子边界见[工作区与快照参考](reference/WORKSPACE_SNAPSHOTS.md)。

## 7. 事件、状态与账本

实现见 [FileTelemetry](../src/adapters/telemetry/index.ts)。CLI 构造 `new FileTelemetry(<workspace>/.claw, config.models, observer?)`，并把其 persistState 作为 Runtime 回调。

| 文件 | 写入方式 / 内容 |
| --- | --- |
| `.claw/runs/<runId>/events.jsonl` | 每条 emit 同步 append 一行，带 runId，缺 timestamp 时补 ISO 时间；可由 `clawminions trace` 分析 |
| `.claw/runs/<runId>/run.log` | 带时间戳的人类可读事件流（模型步数、Token/缓存、工具调用/错误、组织变更、澄清提问） |
| `.claw/runs/<runId>/state.json` | JSON 先写 state.json.tmp，再 rename 替换；Runtime 串行排持久化；含组织、历史、状态、`waitStates`、`acceptanceGate`、`touchedByMinion`、`queuedMessages`（前 100 条预览）、`deadLetters`、`budget`，支持 `clawminions resume` 恢复 |
| `.claw/runs/<runId>/summary.json` | `finish()` 写入当前 FileTelemetry 实例的汇总；`summary()` 只返回结构化克隆和当前 elapsedMs |
| `.claw/latest.json` | `{runId, directory}`，指向最近一次 CLI 运行 |

runId 形如 `2026-12-01T12-00-00-000Z-a1b2c3`。每个实例内存计数从零开始，不从旧事件重算计数。CLI 每次运行用新目录，所以不同运行的事件不会混在一起；直接构造 FileTelemetry 并复用同一目录时，仍是追加 events、覆盖 state/summary。

### 当前生产路径发出的事件

| 来源 | type / 关键 data |
| --- | --- |
| Runtime 生命周期 | `runtime.start` 的 goal/limits/resumedFrom?/continuedFromPhase?；`runtime.complete` 的 output；`runtime.stop` 的 reason；`runtime.deadlock` 的 wakeup；`runtime.persistence_error` 的 error |
| Runtime 组织与预算 | `minion.spawn`（含根成员 `parentId:null`）的 name/model/parentId/spawnedBy?/capabilities/writablePaths?/contacts?/start?/waitFor?/waitMode?/initialMessage?/instructionsPreview；`minion.configure` 的 actorId/fields；`minion.wait` 的 pending/mode?；`wait.settled` 的 settledBy/mode/stillActive?；`minion.retire` 的 actorId/retiredIds?/undelivered/inProgress；`budget.minions`；`budget.warning` 的 used/warnTokens/maxTokens；`budget.tokens` 的 used/warnTokens/maxTokens/rawTotalTokens/exhausted |
| Runtime 邮箱/用户 | `mailbox.connect` 的 leftId/rightId；`mailbox.send` 的 to/messageId/content/metadata；`user.question` 的 question/interrupted；`user.resume` 的 answer/resumedPeers；`user.notify` 的 message（可选 `org.notify_user`）；`history.reset` 的 actorId/lesson；`mailbox.dead_letter` 的 messageId/from/reason |
| Runtime turn | `minion.wake` 的 messages/concurrent；`minion.turn` 的 durationMs、Runner 返回 usage；`minion.error` 的 error/handedBack；`minion.sleep` 的 durationMs |
| LlmRunner | `model.complete` 的 durationMs/usage（含可选 `cachedInputTokens`/`reasoningTokens`），data.step/toolCount/promptCharacters/toolDescriptionCharacters/requestBytes/attempts；`model.retry` 的 attempt/maxRetries/delayMs/error/status?/kind?；`model.error` 的 error/aborted/status?/kind?；`tool.start` 的 name/toolCallId/arguments/target?；`tool.complete` / `tool.error` 的 name/toolCallId/arguments/target?（错误另有 error/aborted）；`tool.skipped` 的 name/toolCallId/arguments（前 1000 字符）；`runner.yield` 的 reason（model_done/aborted/max_steps/stalled/error_loop/maxTokens 等）/steps |
| 工作区 / 门禁 / 快照 | `workspace.denied` 的 path/writablePaths；`workspace.conflict` 的 path/lastWriter/expectedVersion/actualVersion；`gate.set`、`gate.passed`、`gate.rejected`（count/failures）；`snapshot.created` / `snapshot.restored` 的 snapshotId/targetId |

RuntimeEvent 还允许 timestamp/minionId/model 等通用字段；不是每种事件都有每个字段。Runner 的 model.complete 使用**请求时捕获的别名**，避免进行中 configure 把既有 usage 记到新模型。tool.* 是 LlmRunner 的观测；自定义 Runner 直接 invoke 不会自动得到同样工具时长统计。

### LedgerSummary 全字段

| 字段 | 计算规则 / 解读 |
| --- | --- |
| `elapsedMs` | 当前 telemetry 实例开始至读 summary 的墙钟毫秒 |
| `modelMs` / `toolMs` | 匹配的 model / tool 完成或错误事件 durationMs 之和；并发会重叠，不应与墙钟直接相加 |
| `maxConcurrent` | 当前生产路径按 minion.wake 加活跃集合、minion.sleep 移除后的峰值；不是 HTTP 并发数 |
| `turns` | minion.wake 次数；亦兼容 `turn.start/started` 命名，扩展时别双发造成双计 |
| `modelRequests` / `failedModelRequests` | model.complete + model.error 次数（含被中断的请求）/ 其中 model.error 次数。一次 wake 可以有多次请求，成本乘数是请求次数而不是 turn 数 |
| `modelRetries` | model.retry 次数；HTTP 尝试数约等于 modelRequests + modelRetries |
| `requestsByMinion` / `requestsByModel` | 上述请求按成员/模型别名拆分 |
| `requestBytes` | 成功请求的请求体 UTF-8 字节数之和（adapter 实测，含工具 schema） |
| `toolCalls` | 匹配 tool 完成/错误事件次数，含失败尝试，不仅成功动作 |
| `toolsSkipped` | 因 wake 被中断而未执行的工具调用数（tool.skipped） |
| `errors` | type 包含 error 或 failed 就加一；同一失败可被不同层记录，不是去重根因数 |
| `restores` | snapshot.restored 事件次数（原 `retries` 字段改名，HTTP 重试见 modelRetries） |
| `runId` | 构造时传入的 runId（CLI 总会传） |
| `completed` | 收到 runtime.complete（亦兼容 runtime.completed/task.completed）后为 true |
| `usage` | 只累加带 usage 的 `model.*` 事件；字段 inputTokens/outputTokens/totalTokens 及可选 `cachedInputTokens`/`reasoningTokens` |
| `byMinion` / `byModel` | 按事件成员/模型别名拆分上述 usage；缺相应键时不会生成对应分组 |
| `promptCharacters` | 累加 event.data.promptCharacters；生产 runner 是每次成功响应对应请求中 message.content 长度之和 |
| `toolDescriptionCharacters` | 累加 data.toolDescriptionCharacters；生产 runner 为每次成功响应对应 capability 定义 JSON.stringify 长度 |
| `estimatedCost` | 每个带模型别名的 usage：`(未缓存输入*输入单价 + 缓存命中输入*缓存单价 + outputTokens*输出单价)/1000000`（未配 `cachedInputCostPerMillion` 时回退输入单价，未配置价格按 0） |

model/tool 时长兼容 end/ended/complete/completed/response（tool 为 result）及 error 等后缀；实际生产用 complete/error。完整正则以源码为准。字符指标不含所有 HTTP 编码/工具调用结构，不是分词器结果；价格单位由配置约定，也不含供应商额外计费。

Runtime 自己的总预算与 FileTelemetry 不应混淆：Runtime 先从 model usage 事件计；若本 wake 没发带 usage 的 model 事件，才从 RunnerResult.usage 回退，所以失败前已经成功的模型调用仍占预算且不双算。**自定义 Runner 只返回 usage 会影响 Runtime，但 telemetry Token 仍为 0**，需按约定发 model 事件。Telemetry 回调异常被 Runtime 隔离；persistState 失败则记录 persistence_error、停止并中断，不承诺文件系统故障时账本完整。

事件、history、state 可能包含用户目标、消息、工具结果、文件内容等秘密；忽略 Git 不等于脱敏、加密、访问控制或防篡改。不要上传未经检查的 `.claw`。

## 8. 测试与验收地图

当前 8 个测试文件共 **95 个测试**；测试名是检索精确行为的入口，不代表穷举了所有输入或实际供应商兼容性。

| 文件 / 数量 | 目标与主要边界 |
| --- | --- |
| [runtime.test.ts](../tests/runtime.test.ts) / 13 | 任意名称/别名递归团队；spawn/configure 拒绝未持有/不可转授放大；未连通发送与无关管理拒绝；活动期邮件留待下 turn 且跨成员并发；空闲不轮询/有限死锁；澄清续跑；成员/turn/token 预算；未授权 invoke 与透明状态；历史重置抵挡过期返回；live 配置与失败前 usage；event/aggregate 不双计；contacts 替换和 lifetime 退役额度；请求时别名记账 |
| [recovery.test.ts](../tests/recovery.test.ts) / 25 | 失败挂起/交还/dead letter、裁撤返还与 `recursive:true` 递归子树退役、预算收尾、暂停续跑、死锁名单；唤醒内实时预警与中途 checkpoint；`org.wait` 批量汇入/多级递归与叶子自动交付；`org.spawn_team`、`waitFor`/`waitMode:"any"`、`start:"standby"`、`manager` 移交与退居二线预算路由；`Runtime.hydrate` + `continueRun`；KV 缓存 `0.2x` 预算加权；`org.configure` 保留 `parentId` 与 `reconcileIdleWaiters`；`runtime.start`/根 `minion.spawn`/`user.question.interrupted`/`user.resume.answer`/`wait.settled`/`budget.tokens` 与运行中非打断式 `sendFromUser` |
| [model.test.ts](../tests/model.test.ts) / 23 | 本地假 HTTP 往返、可读 wire 工具名与别名路由；用户自定义分级别名封装思考等级与 `requestOptions`；`tool.start` 预发信号与 `ModelErrorKind` 错误分类；坏 JSON/未知工具反馈与 `repairJsonArguments` 修复；未知 alias/HTTP 诊断、HTML 错误页精简与 API Key/Bearer 凭据掩码；`finish_reason=length` 截断用量记账与分块自愈；多模态 `contentParts` 往返；524/单次超时/`streamIdleTimeoutMs` 流空闲假死重试与退避中断；preflight；部分历史/停滞/语义 `error_loop` 暂停；SSE 流式重组与 `reasoning_content` 同轮回传；固定步长 `compactWireHistory`；静态 `buildSystemPrompt` + wire 尾态；`cachedInputTokens`/`reasoningTokens` 解析；连续只读工具并发 + 写屏障 |
| [workspace.test.ts](../tests/workspace.test.ts) / 7 | 真实临时文件原子写/精确编辑/区间读取/CRLF 归一化与无换行末行/头尾截断；shell 输出/超时/abort；脏 tracked/staged/untracked 零重复拷贝 Git 快照（含 CRLF 字节保真、`maxSnapshots` 自动 GC、`exclude` 与 `AbortSignal`）保持 HEAD/branch/index；unborn Git、非 Git fallback、noop；`WorkspaceTracker` 跨成员 CAS 乐观冲突检测与改动文件追踪 |
| [composition.test.ts](../tests/composition.test.ts) / 14 | 账本 usage 单计、并发/耗时/价格（含 `cachedInputCostPerMillion` 与 `onPersistState`）/字符/缓存与推理 Token 聚合；`loadConfig` 未知配置键拦截（支持 `ui`/`plugins`）；根 SDK barrel 导出；零依赖 MCP stdio/HTTP 桥接与延迟能力包激活；`workspace.denied`/`workspace.conflict` 结构化事件；可选 `org.notify_user`；`ClawPlugin` / `PluginRegistry` / `loadPluginModule` 生命周期；`org.spawn(stepBack)`、`seedFiles`/`buildModelHints`、`touchedFiles`、`trace`、`writablePaths` 与 `AcceptanceGate` |
| [cli.test.ts](../tests/cli.test.ts) / 4 | before hook 编译 dist 并复制提示词；子进程执行编译 CLI 两次，经本地假 HTTP 调文件工具、最终交付，核对两个独立 run 目录、latest.json、state/events/summary 与 16 个默认工具；`--opt=value`、`--` 结束选项与 `.env` 自动加载；`CliRuntimeBridge` 异步首帧事件回放、`replyQuestion`、`continueRun`、`--plugin` 与 `--plain` 降级；缺凭据变量时退出 1 且不建 .claw |
| [tui.test.ts](../tests/tui.test.ts) / 5 | `reef`/`pink`/`yellow`/`green` 主题、同 `runId` 确定性 `kaomoji` 头像与自定义皮肤覆盖；Store/Reducer/状态水合/阻塞链检测及四面板 CJK/ANSI 列宽对齐；编译 CLI `watch mock --dump stats` 全内置主题验证；`zh`/`en` × `ship`/`plain` 文案包完整性与 `Phrase` 语言无关渲染（错误括号保留原文）；`inline` 布局滚动区写入、`/` 模糊命令提示、选项选择器、dashboard 浮层及 `.claw/.style-tip` 首次提示 |
| [productization.test.ts](../tests/productization.test.ts) / 4 | `~/.clawminions` + `.clawminions` 双层自动发现、旧本地配置平滑迁移、`skill.load` 与静态提示词隔离、MCP `${ENV}` 插值；零参数交互待命 TUI、`/model` 触发插件 `onModelSwitch` 联动切换配套预算 JSON、插件自定义斜杠命令、`/skill:<name>` 点名执行与 `/trace` 导出；单文件 bundle `clawminions.mjs` 独立端到端交付；`LineEditor` 多行粘贴折叠/输入历史/`@文件`补全与零依赖 Markdown 渲染 |

建议改动后运行 `npm run check && npm run build`，再跑 `npm run demo`；改 CLI 或 TUI 还查 `node dist/cli/index.js --help` 与 `node dist/cli/index.js watch mock --dump inline`。测试会建临时文件/运行 shell/Git，但不需要真实密钥。CLI 测试本身也运行 tsc，不改变“项目 typecheck 只 include src”的事实。

离线实验的 single/dynamic/recursive 使用脚本化 Runner，不使用 LlmRunner 或 OpenAIAdapter。它验证实际调度、授权、文件与组织机制，usage/modelMs/prompt 字符为 0 是正常的。真实模型卡需要用户配置端点/凭据和人工质量验收；当前不能把离线或本地 HTTP 成功写成 live model 通过。详见[实验说明](../experiments/README.md)。

## 9. 按现有边界扩展

### 9.1 添加一个能力

1. 在 `src/capabilities/<name>/index.ts` 返回 `Capability`（或数组），只导入共享类型；用 `execute(args, context)` 访问 workspace/signal/runtime/emit。
2. 为模型写清 JSON schema，也在 execute 中显式校验实际输入。不要假设 schema 自动执行；IO 要有输出/超时/取消边界。
3. 可在 CLI 内置数组中装配，或封装为 `ClawPlugin` 放入 `~/.clawminions/plugins/`（或 `<workspace>/.clawminions/plugins/`）自动加载。CLI 会给根全部注册能力，若希望更少授权需改装配策略并测试。
4. 为子成员安排 `{name,delegable}`；只有上游可转授时才能赋予下游，注册不代表全员可用。
5. 在对应 tests 添加成功/坏参数/未授权/取消用例；若发新事件，同时核对账本是否识别。

```typescript
import type { Capability } from '../../core/types/index.js';

export const echoCapability: Capability = {
  name: 'example.echo',
  description: 'Return a short supplied string.',
  parameters: {
    type: 'object', properties: { text: { type: 'string' } },
    required: ['text'], additionalProperties: false,
  },
  async execute(args, context) {
    if (context.signal.aborted) throw new Error('Aborted');
    if (typeof args.text !== 'string' || args.text.length > 1000) {
      throw new Error('text must be a string of at most 1000 characters');
    }
    return { text: args.text };
  },
};
```

示例路径是假定新模块所在位置，不是仓库现有文件。不要在能力内导入 concrete Runtime，也不要绕开 invoke 偷调用未授权动作。

### 9.2 替换 Runner

实现 `Runner.run(context):Promise<RunnerResult>`，构造 Runtime 时替换 runner。context 提供一次唤醒的 messages、history，和 live minion/capabilities、workspace、signal、invoke、emit；Runner 自己不拥有持久组织状态。

- 处理 signal 并将其传给外部调用；不要假设 Runtime 能强制终止不合作的 promise。
- 不直接修改 context.history；复制、扩展并返回新的 history。resetHistory 的 revision 能丢弃旧结果，不代替自定义 Runner 正确清理副作用。
- 自己维持 assistant/tool IDs 完整协议，尤其是问用户/交付后 signal 已中断而同一响应仍有未处理 calls 时。
- 每次真实模型响应发带 usage 的 model.complete，用请求时捕获 alias；返回 aggregate 可保留，但 Runtime 不会重复计。若要复用账本工具时间，按约定发 tool.complete/error。
- 普通返回 text 不交付；通过 `context.invoke('org.complete', {output})` 且持有授权才完成任务。

离线实验是最小自定义 Runner 例子，但没有生产 LLM 的历史/协议/usage 逻辑，不能直接当完整模型 Runner 模板。生产行为参考 [LlmRunner](../src/runners/llm-loop/index.ts) 与[模型参考](reference/MODELS.md)。

### 9.3 添加模型供应商 / 快照 / 遥测 / 统一插件（`ClawPlugin`）

- **统一插件与前端宿主（[`src/host/index.ts`](../src/host/index.ts) 与 [`src/tui/index.ts`](../src/tui/index.ts)）：**支持放入 `~/.clawminions/plugins/`、`<workspace>/.clawminions/plugins/` 自动发现，或经 `config.plugins`、`--plugin <path>`、`main(args, { plugins, tui })` 挂载 `ClawPlugin`（`setup(api)` 函数或 `{ name, setup }` 对象，可选返回清理回调）。`ClawPluginAPI` 暴露 `addCapability`（带 `bundle` 时默认 `deferred`，可设 `{ immediate: true }`）、`addCommand`（向 TUI 注册自定义斜杠命令）、`onModelSwitch`（在启动激活或执行 `/model` 切换时回调 `{ profile, getLimits, setLimits, loadLimitsFile }`，支持按模型组 `meta` 联动切换自定义预算 JSON）、`setModelAdapter`、`setRunner`、`addSnapshotMode`、`onEvent`、`onState` 与 `setTuiHost(bridge => ...)`。未注册自定义 `tuiHost` 时，交互式 TTY 默认挂载内置 `launchCliTui`；非 TTY、`--plain` 或 `--verbose` 下自动退回静默纯文本 CLI。
- **模型：**实现 `ModelAdapter.complete(ModelRequest):Promise<ModelResponse>`，输入是内部别名、ChatMessage、CapabilityDefinition、可选 signal；输出必须是 assistant 消息和完整 Usage。供应商格式/工具名转换留在 adapter，signal/响应大小/错误诊断也由实现负责。把新 adapter 传给 LlmRunner（或经 `api.setModelAdapter` 注入）；不要为多模型引入固定角色档位。
- **快照：**实现 `SnapshotAdapter.capture/diff/restore` 后传给 createOrgCapabilities（或经 `api.addSnapshotMode` 注册自定义模式名）。该接口本身不负责 history，org.restore 完成文件恢复后才调用 Runtime.resetHistory。说明真实恢复范围、排除项、持久化与外部副作用边界，并测试恢复前的权限校验。
- **遥测：**实现 `Telemetry.emit(event)` 可换日志接收器；`persistState` 是 RuntimeOptions 的独立可选回调（`FileTelemetry` 支持 `onPersistState` 同步转发内存快照），不是 Telemetry 接口方法。不要把异步持久化失败误认为普通遥测可忽略错误。

## 10. 已知限制与证据边界

- 内置实时 Web UI 未实现（已有 `clawminions trace --html` / `/trace` 离线甘特报告与内置零依赖终端 TUI）；刻意不做远程调度或多租户。显式传入 `--config <path>` 时跳过 `~/.clawminions/` 自动扫描，以保证自动化回归环境的纯净确定性。
- `clawminions watch <runDir>` 为只读轮询（200ms 间隔），不支持直接回复澄清或继续追单（需通过 `clawminions resume`）；`watch mock` 为内置离线脚本剧本；`inline` 中执行 `/style`、`/language`、`/theme` 会写入 `~/.clawminions/ui.json`，且首次打开某工作区会在 `.claw/.style-tip` 写入提示标记。
- `OpenAIAdapter` 默认 SSE 流式（含 `streamIdleTimeoutMs` 空闲超时重试、多模态 `contentParts`、错误凭据掩码与 `finish_reason=length` 用量记账），但不引入重型官方 SDK 或本地分词器；取消依赖 `AbortSignal`。兼容性以端点实际行为为准。
- `clawminions resume`（`Runtime.hydrate` + `continueRun`）可跨进程恢复 `state.json` 中的成员历史、`waitStates`、`acceptanceGate` 与 `touchedByMinion`，但不保证恢复崩溃瞬间尚未落盘的在途请求或进程外副作用；没有分布式/事务型 outbox。
- 所有成员共享一个目录：虽有同目录临时文件原子替换、同路径内存串行队列、`WorkspaceTracker` 乐观 CAS 冲突检测与 `writablePaths` 写边界拦截，但**这些均是进程内编排软边界，不是 OS 沙箱或跨进程文件锁**。Shell 可触及宿主机，网络/进程/外部副作用不被快照撤销。
- `org.retire` 默认只裁撤目标本人（需传 `recursive: true` 才一并退役后代）；不响应中断的自定义 Runner/工具可能让等待结束变慢或挂起。
- git-shadow 依赖可读写权限，恢复无跨成员全局写锁、排除项按内置及 `snapshotExclude` 名称规则而非任意 `.gitignore` 解释；Git 根目录会向 Git object 库写入 blob/tree（不创建普通 commit），`.claw/snapshots` 默认保留最近 20 个快照，Git 对象库本身不自动 `git gc`，重要工作区先做独立备份。
- 输出截断保留数与最终含提示文本长度不同；文件编辑上限 16 MiB，大文件要用范围/外部工具。diff 是摘要而非 patch。
- `.claw` 运行账本保持明文可读（不做加密/防篡改，虽对模型错误消息做常见凭据掩码，仍勿直接公开含敏感工作区正文的 `.claw`）；计数不等价供应商账单。自定义组件若不发标准事件，部分指标为空或低估。
- 仓库内自动测试与离线/本地假 HTTP 验证代码机制；真实模型黑盒回归在独立测试仓库（见 [README](../README.md)）按版本记录，更大团队不保证对所有任务都更快更省。

## 11. 文档维护清单

每次功能变更，按实际 diff 同步，不重写原始设计历史：

- [ ] 新增/删除源码、配置、脚本、提示词、实验或测试文件：更新本手册文件地图与测试计数。
- [ ] 改类型/导出/依赖关系：同步对应 reference 与实现契约；示例能按当前模块路径导入。
- [ ] 改默认值：同时检查库缺省、CLI fallback、配置模板的**显式值**，不要把三者混成一个默认。
- [ ] 改参数或校验：更新 CLI/config/org 表，明确 schema 描述与实际运行时校验的差异。
- [ ] 改事件/usage：检查 Runtime 预算与 FileTelemetry 两套计数，更新字段、错误/中断与成本语义。
- [ ] 改文件/Shell/快照：更新范围/排除/非原子/取消限制，不把 best-effort 写成强保证。
- [ ] 运行 check/build；相关场景运行 demo 或模块测试。记录“真服务商/本地 HTTP/脚本化”证据类别，不补写未执行通过。
- [ ] 检查仓库相对链接和锚点，保持 README → docs/README → 本手册 → 参考的阅读路径可达。

[返回文档导航](README.md) · [核心参考](reference/CORE.md) · [模型参考](reference/MODELS.md) · [工作区与快照](reference/WORKSPACE_SNAPSHOTS.md)
