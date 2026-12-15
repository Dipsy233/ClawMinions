# ClawMinions 开发指南

本手册是**当前源码（`v0.1.0`）的架构总览与文件地图**：说明模块划分、完整文件索引、端到端调用链、已知系统边界与文档维护规范。各子模块的参数、协议、事件字段与测试细则已拆分至 `docs/reference/` 下的专章文档。

---

## 1. 模块参考索引（按需阅读）

| 模块 / 主题 | 参考文档 | 主要覆盖内容 |
| --- | --- | --- |
| 核心运行时 | [reference/CORE.md](reference/CORE.md) | 统一 `Minion` 模型、能力授权校验、邮箱与等待拓扑、KV 加权预算、停止与跨进程恢复 |
| 组织与快照能力 | [reference/ORG_CAPABILITIES.md](reference/ORG_CAPABILITIES.md) | 扁平组织工具（8 个）、可选快照（`snapshot`/`diff`/`restore`）、`activate_tools`、`notify_user` 与 `"user"` 联系人交付契约 |
| 模型与工具循环 | [reference/MODELS.md](reference/MODELS.md) | 多协议 `OpenAIAdapter`（`openai-chat`/`openai-responses`/`anthropic-messages`/`google-gemini`）SSE 流式/重试/超时/掩码、`LlmRunner` 静态前缀与固定步长折叠、只读并发 |
| 工作区与快照 | [reference/WORKSPACE_SNAPSHOTS.md](reference/WORKSPACE_SNAPSHOTS.md) | 6 个工作区能力、`writablePaths` 写边界、`WorkspaceTracker` CAS 与零拷贝 `git-shadow` |
| 终端界面（TUI） | [reference/TUI.md](reference/TUI.md) | 默认 `inline` 对话流、`/` 命令与选项菜单、`--dashboard` 看板、皮肤、文案包与 `watch` |
| CLI、构建与配置 | [reference/CLI_CONFIG.md](reference/CLI_CONFIG.md) | npm scripts、独立发行包、CLI 参数与退出码、`~/.clawminions` + `.clawminions` 配置默认值 |
| 事件、账本与轨迹 | [reference/TELEMETRY_TRACE.md](reference/TELEMETRY_TRACE.md) | `.claw/runs/<runId>/` 产物、`RuntimeEvent` 全目录、`LedgerSummary` 计算规则与 `trace` |
| 插件、MCP 与扩展 | [reference/PLUGINS_EXTENSIONS.md](reference/PLUGINS_EXTENSIONS.md) | 添加能力、替换 `Runner`/`ModelAdapter`、`ClawPlugin`、`CliRuntimeBridge`、MCP 与 `SKILL.md` |
| 测试与验收边界 | [reference/TESTING.md](reference/TESTING.md) | 12 个测试文件（150 项测试）覆盖地图、本地验证命令与离线/本地 HTTP/真模型证据边界 |
| 跨模块不变契约 | [IMPLEMENTATION_CONTRACT.md](IMPLEMENTATION_CONTRACT.md) | 依赖倒置红线、公开导出与运行时不变量 |

---

## 2. 完整文件地图

### 2.1 生产源码：50 个 TypeScript 文件 + 1 个提示词

核心运行时、适配器、能力、宿主与 CLI 共 **20 个 TypeScript 文件** + **1 个提示词**，另加 `src/tui/` 终端界面前端 **30 个 TypeScript 文件**（`src/tui/` 逐文件分层见 [reference/TUI.md](reference/TUI.md#2-模块分层srctui-共-30-个文件)）：

| 文件 | 导出 / 入口 | 职责与直接关系 |
| --- | --- | --- |
| [`src/index.ts`](../src/index.ts) | 根 SDK barrel | 统一重导出核心类型、`Runtime`、`LlmRunner`、适配器、能力工厂、Skill/Home 发现、插件/TUI 宿主、CLI 辅助函数与 TUI API |
| [`src/host/index.ts`](../src/host/index.ts) | `PluginRegistry`、`loadPluginModule`、`resolvePluginDirectoryEntry`、`ClawPlugin`、`ClawPluginAPI`、`CliRuntimeBridge`、`CliTuiHost` | 零依赖统一扩展宿主：能力、斜杠命令（`addCommand`）、模型切换联动钩子（`onModelSwitch`）、模型适配器、Runner 包装、快照模式、事件/状态监听、热重载重置（`reset`）与多会话交互 TUI 桥接 |
| [`src/core/types/index.ts`](../src/core/types/index.ts) | 共享纯类型边界 | 全部模块共享的边界类型与端口接口；不做 IO |
| [`src/core/capability/index.ts`](../src/core/capability/index.ts) | `CapabilityRegistry` | `Runtime` 使用；唯一注册、授权校验、`bundle:<name>` 展开与延迟投影 |
| [`src/core/mailbox/index.ts`](../src/core/mailbox/index.ts) | `Mailboxes` | `Runtime` 使用；双向连通、消息队列、联系人替换与清理 |
| [`src/core/runtime/index.ts`](../src/core/runtime/index.ts) | `Runtime implements RuntimePort` | 组合 registry/mailbox，调用 Runner，持有组织/历史/等待拓扑/递归退役/验收门禁/KV 加权预算/实时 `updateConfig` 与 `sendFromUser`，支持 `hydrate`/`continueRun` |
| [`src/runners/llm-loop/compact.ts`](../src/runners/llm-loop/compact.ts) | [成员上下文压缩](design/COMPACT.md) | 估算输入、完整工具组切分、增量摘要及跨唤醒前缀校验 |
| [`src/runners/llm-loop/index.ts`](../src/runners/llm-loop/index.ts) | `LlmRunner implements Runner`（含 `setCompactConfig`）、`buildSystemPrompt`、`buildStepContext`、`compactWireHistory`、`repairJsonArguments` | 调 `ModelAdapter`，发出流式 `model.start`/`model.delta`（`ephemeral: true`）与 `tool.start` 后按只读批量并发 + 写屏障调用 `context.invoke`，静态前缀 + wire 尾态注入、固定步长折叠、JSON 参数修复 |
| [`src/adapters/llm/index.ts`](../src/adapters/llm/index.ts) | `OpenAIAdapter`（`MultiProtocolAdapter`）`implements ModelAdapter`、`ModelRequestError`、`SUPPORTED_MODEL_PROTOCOLS`、`normalizeModelProtocol`、`resolveProtocolEndpoint`、`redactSecrets`、`OpenAIAdapterOptions` | 别名配置（支持 `setModels` 热切换与按别名路由协议）→ 原生 `fetch` 默认 SSE 流式（含 `onDelta` 实时分片）、重试/超时、凭据掩码与用量校验 |
| [`src/adapters/llm/protocols.ts`](../src/adapters/llm/protocols.ts) | 多协议编解码器 | `openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini` 四大协议请求构造、SSE 增量重组（含 `thinking`/`text` 分片回调）、云端缓存计费指标归一化与签名重放 |
| [`src/capabilities/org/index.ts`](../src/capabilities/org/index.ts) | `createOrgCapabilities(snapshot?, opts?)`、`createDiscoveryCapability`、`createNotifyUserCapability`、`compactMember` | 将 `RuntimePort` 包装为默认 8 个扁平组织能力（可选 +3 快照能力、+`activate_tools`、+`notify_user`；均兼容 `org.*`/`cap.activate` 旧名） |
| [`src/capabilities/workspace/index.ts`](../src/capabilities/workspace/index.ts) | `createWorkspaceCapabilities(options?)`、`WorkspaceTracker`、`readWorkspaceSlice`、`BoundedText`、`runShell` | 6 个无前缀文件/搜索/Shell 能力（`read`/`write`/`edit`/`ls`/`search`/`shell`，兼容 `workspace.*`；保留 `.git`/`.claw`/`.clawminions` 边界）、原子写、模糊编辑回退、`writablePaths` 拦截与 CAS 冲突检测 |
| [`src/capabilities/mcp/index.ts`](../src/capabilities/mcp/index.ts) | `connectMcpCapabilities(servers, opts?)`、`McpServerConfig`、`McpServerStatus` | 零依赖 `stdio` 与 Streamable HTTP MCP 客户端桥接（支持 `tolerant` 容错状态汇总与 `deferred` 延迟能力包） |
| [`src/capabilities/skills/index.ts`](../src/capabilities/skills/index.ts) | `discoverSkills`、`createSkillCapability`、`parseSkillMarkdown`、`loadSkillBody`、`formatSkillUserPrompt` | 零依赖 `SKILL.md` 技能目录扫描、按需只读加载能力 `skill`（兼容 `skill.load`）与 `/skill:<name>` 提示词展开 |
| [`src/adapters/snapshot/index.ts`](../src/adapters/snapshot/index.ts) | `createSnapshotAdapter(workspace, mode, opts?)`、`SnapshotAdapterOptions` | `noop` 与零重复拷贝 `git-shadow` 的 capture/diff/restore |
| [`src/adapters/telemetry/index.ts`](../src/adapters/telemetry/index.ts) | `FileTelemetry`、`LedgerSummary` | JSONL 事件（跳过 `ephemeral: true` 帧）、非阻塞 `persistStateAsync` / 同步 `persistState` 状态替换、汇总计数（含续跑 `cumulativeUsage`）与估算价格（支持 `setPrices` 热更新） |
| [`src/cli/config.ts`](../src/cli/config.ts) | `ClawConfig`、`ClawLimitsConfig`、`loadConfig(path)`、`parseLimitsConfig` | 严格校验单文件配置与独立 `limits.json` 预算配置 |
| [`src/cli/home.ts`](../src/cli/home.ts) | `loadClawEnvironment`、`ensureClawHomeScaffold`、`discoverModelProfiles`、`discoverPlugins`、`discoverMcpServers`、`loadCompact`、`readCompactFile`、`listRecentRuns` | `~/.clawminions` 全局 + `<workspace>/.clawminions` 项目双层目录初始化、自动发现、旧本地配置平滑迁移与大状态头快速扫描（`listRecentRuns`） |
| [`src/cli/trace.ts`](../src/cli/trace.ts) | `analyzeRun`、`renderTraceText`、`renderTraceHtml`、`resolveRunDirectory` | 零依赖 `events.jsonl` 并发泳道、组队前工作量、跨成员读取与交接诊断、瓶颈步、KV 缓存骤降分析与离线 HTML 甘特报告 |
| [`src/cli/index.ts`](../src/cli/index.ts) | `main(args?, mainOptions?): Promise<number>`、`buildModelHints`、`loadDotEnvFile` | 唯一 CLI 装配入口（支持零参数交互待命、`--model`、`--config`、`resume`、`watch`、`trace` 与同进程热切换桥接） |
| [`src/prompts/prime.txt`](../src/prompts/prime.txt) | 英文初始指令资产 | 极简初始协调节点身份定位（同时内置编译兜底以支持单文件二进制独立运行） |
| [`src/tui/index.ts`](../src/tui/index.ts) 等 30 个文件 | `launchCliTui`、`watchRunTui`、`createTuiPlugin` 等 | 终端交互前端（`exports["./tui"]`），涵盖 `term/`、`skin/`、`i18n/`、`model/`、`adapter/`、`state/`、`source/`、`ui/` |

共享核心类型分组（均从 [`src/core/types/index.ts`](../src/core/types/index.ts) 导出）：

- **JSON / 授权 / 消息**：`JsonObject`、`CapabilityGrant`、`Message`、`ToolCall`、`ChatContentPart`、`ChatMessage`、`Usage`
- **成员 / 契约 / 工具**：`WaitMode`、`AcceptanceGate`、`MinionSpec`、`Minion`、`CapabilityDefinition`、`Capability`、`CapabilityContext`
- **运行**：`RunnerContext`、`RunnerResult`、`Runner`、`RuntimeLimits`、`RuntimeResult`、`RetireResult`、`SpawnTeamOptions`、`RuntimeOptions`、`RuntimePort`
- **IO 端口**：`RuntimeEvent`、`Telemetry`、`SnapshotAdapter`、`ModelProtocol`、`ModelConfig`、`ModelErrorKind`、`ModelRetryInfo`、`ModelStreamDelta`、`ModelRequest`、`ModelResponse`、`ModelAdapter`

### 2.2 配套文件

| 文件 | 用途 / 修改注意 |
| --- | --- |
| [`package.json`](../package.json) | Node >=22、ESM、CLI bin（`clawminions`）、`files` 发布白名单、3 个 exports（`.`/`./cli`/`./tui`）与构建/发布 scripts；无运行时第三方依赖 |
| [`package-lock.json`](../package-lock.json) | 精确依赖解析；依赖变更用 npm 更新，不手编锁文件 |
| [`tsconfig.json`](../tsconfig.json) | ES2023 / NodeNext、`strict`/`noUncheckedIndexedAccess`、声明与 sourceMap；只 include `src/**/*.ts` |
| [`.gitignore`](../.gitignore)、[`.gitattributes`](../.gitattributes) | 忽略 `node_modules`/`dist`/`release`/`*.tgz`、私钥/本地配置/`.env`、`.claw/`、`.clawminions/` 与 `tmp/`，并统一行尾换行策略 |
| [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)、[`.github/workflows/publish.yml`](../.github/workflows/publish.yml) | GitHub Actions 跨平台 CI 校验与带 Provenance 溯源的 npm 发布流水线 |
| [`LICENSE`](../LICENSE) | MIT 开源协议文本 |
| [`claw.config.example.json`](../claw.config.example.json) | 单文件模式可复制的配置模板（含 `planner`/`manager`/`worker` 别名及显式 `"ui"` 示例）；模型为占位值，默认不预设价格 |
| [`scripts/bench-scale.mjs`](../scripts/bench-scale.mjs) | 构建后运行的离线性能基准，覆盖输出缓冲、大文件、提前命中搜索、输入重绘、重复工具结果及长日志分析 |
| [`scripts/copy-assets.mjs`](../scripts/copy-assets.mjs) | 编译后递归复制 `src/prompts` 到 `dist/prompts` |
| [`scripts/build-bundle.mjs`](../scripts/build-bundle.mjs) | 用 `esbuild` 生成零依赖单文件 ESM CLI 入口 `dist/bundle/clawminions.mjs` |
| [`scripts/build-release.mjs`](../scripts/build-release.mjs) | 生成跨平台免安装发行包 `release/clawminions-v<ver>-<platform>-<arch>.zip/.tar.gz`（含 `clawminions.exe` 及示例模板） |
| [`scripts/dist.mjs`](../scripts/dist.mjs)、[`scripts/build.ps1`](../scripts/build.ps1) | 一键自动编译与产出流水线（`npm run dist` / `pwsh ./scripts/build.ps1`）：串联校验、编译打包、独立发行包、烟测、生成 `SHA256SUMS.txt` 及可选 `--install` |
| [`scripts/install.ps1`](../scripts/install.ps1)、[`scripts/install.sh`](../scripts/install.sh) | 将 `clawminions` 一键安装至 `~/.clawminions/bin` 并初始化四大扩展目录 |
| [`experiments/offline-demo.ts`](../experiments/offline-demo.ts) | 三种确定性 Runner fixture；使用生产 `Runtime`/工具/账本，不调 LLM |
| [`experiments/seed-bench.mjs`](../experiments/seed-bench.mjs) | 相同输入下对照两个构建的预载建队耗时，不启动模型 |
| [`experiments/peer-handoff.mjs`](../experiments/peer-handoff.mjs) | 准备双表库存任务，独立验收同伴交接路径与最终结果，不自行请求模型 |
| [`experiments/replay.mjs`](../experiments/replay.mjs) | 复用外部单成员轨迹，执行生产运行时、文件工具、澄清恢复和独立验收 |
| [`experiments/README.md`](../experiments/README.md) | 离线实验说明、归档回放、真实模型任务卡与[黑盒回归记录](../experiments/2026-12-13-live.md) |
| `tests/*.test.ts`（12 个文件，150 项测试） | 完整测试清单见 [reference/TESTING.md](reference/TESTING.md) |
| [`desktop/README.md`](../desktop/README.md) | 独立 **Tauri v2 + React 19 + Vite 6** 桌面端前端（含 [`desktop/bridge/server.mjs`](../desktop/bridge/server.mjs) NDJSON `CliTuiHost` 桥接、[`desktop/src-tauri/`](../desktop/src-tauri/src/lib.rs) Rust 宿主、[`desktop/src/`](../desktop/src/App.tsx) 前端组件与 [`desktop/scripts/build-desktop.mjs`](../desktop/scripts/build-desktop.mjs) 一键打包流水线） |
| [`README.md`](../README.md)、[`README.zh-CN.md`](../README.zh-CN.md)、[`docs/README.md`](README.md) | 英文主 README、中文 README、文档总导航与各模块 reference |

---

## 3. 从命令行到交付的端到端调用链

1. `main()` 解析参数并判定子命令（`run` / `resume` / `watch` / `trace`）。`--help` / `--version` 直接打印并返回 `0`；`trace` 读取 `events.jsonl` 输出终端或 HTML 报告；`watch` 启动只读旁路观察或 `mock` 演示（不调用 `preflight()`）。
2. `run` / `resume` 先加载 `<workspace>/.env`、cwd `.env`（及未传 `--config` 时的 `~/.clawminions/.env`）。未传 `--config` 时由 `loadClawEnvironment()` 扫描 `~/.clawminions/` 与 `<workspace>/.clawminions/` 下的 `models/`、`limits.json`、`compact.json`、`settings.json`、`plugins/`、`mcp/`、`skills/` 并触发 `onModelSwitch`；传 `--config` 时走确定性单文件装配。
3. 构造 `OpenAIAdapter(config.models, 重试/超时选项)`。带目标启动时对当前激活模型组全部别名调用 `preflight()`；交互式 TTY 零参数待命时先挂载 TUI 供配置切换，待提交首条目标时再执行 `preflight()` 并建立运行目录。
4. 启动运行时生成 `runId`，创建 `.claw/runs/<runId>/` 下的 `FileTelemetry` 并更新 `.claw/latest.json`。构造 `WorkspaceTracker`，组合工作区（6 个）、组织（8 个）、可选快照（3 个）、按需 `skill`、MCP/插件能力及 `activate_tools`，构造 `LlmRunner` 与 `Runtime`（`resume` 走 `Runtime.hydrate`）。
5. 当处于交互式 TTY 且未传 `--plain`/`--verbose` 时，构建支持多会话后台保活的 `CliRuntimeBridge` 并挂载 `launchCliTui`（支持首帧事件回放与同进程 `/new`、`/resume`、`/model`、`/budget` 等热切换）；主运行读取 `prime.txt` 以 `name: 'orchestrator'` 全部可转授能力调用 `Runtime.start()`。
6. `Runtime` 从邮箱批量取出消息，在全局并发（`maxConcurrent`）与轮次预算内唤醒 `Runner`；同一成员绝不重入，无消息即休眠。
7. `LlmRunner` 通过 `buildSystemPrompt` 生成静态 `messages[0]` 系统前缀以保活 KV Cache，通过 `buildStepContext` 在 wire 末尾临时挂载易变状态，超长历史按固定步长折叠；实时通过 `model.start`/`model.delta`（`ephemeral: true`）推送流式思考/文本增量，连续 `readOnly: true` 工具并发执行，写/组织调用作为顺序屏障。
8. 组织工具改变成员/连接拓扑，文件工具在 `writablePaths` 与 `WorkspaceTracker` CAS 保护下更新工作区；每步后 `checkpoint()` 持久化 `state.json`。成员通过 `"user"` 联系人调用 `send({ to: "user", content })` 回复或提问，全员自然归于 `idle` 即完成本轮（程序级仍保留 `Runtime.complete`/`AcceptanceGate` 与 `askUser`）。
9. 用户后续追问通过 `continueRun`（或跨进程 `clawminions resume`）自动路由回最近回复用户的成员（或 `root`）；退出或结束后写 `summary.json`，输出精简摘要（`Summary` / `Log` / `State`）。

---

## 4. 已知限制与证据边界

- **无独立浏览器 Web UI 服务**：提供终端交互 TUI、独立 Tauri v2 桌面端应用（[`desktop/`](../desktop/README.md)，通过 NDJSON 桥接 `CliTuiHost`）与 `clawminions trace --html` 离线甘特报告；刻意不做托管浏览器 Web 控制面、远程调度或多租户系统。
- **编排软边界而非 OS 沙箱**：`writablePaths` 与 `WorkspaceTracker` CAS 属于进程内防踩踏机制；`shell`（`workspace.shell`）直接运行在宿主机，网络与外部进程副作用不可通过快照回退。
- **协议与持久化边界**：`OpenAIAdapter` 原生支持 `openai-chat`（默认）、`openai-responses`、`anthropic-messages` 与 `google-gemini` 四种 HTTP/SSE 协议（其余私有协议可通过插件注册 `ModelAdapter`）；`resume` 依赖已落盘的 `state.json`，不提供分布式事务 outbox。
- **快照与账本边界**：`git-shadow` 在 Git 根目录向对象库写入 blob/tree（不创建普通 commit、不改分支/index，但对象库不自动 `git gc`）；`.claw` 运行产物保持明文可读，计数不等价服务商最终账单。
- **测试证据分级**：仓库内 150 项测试与 `npm run demo` 验证的是本地机制与模拟 HTTP 协议；真实模型效果需在外部真实端点环境中独立评估（见 [experiments/README.md](../experiments/README.md#4-外部真实模型黑盒回归占位指引)）。

---

## 5. 文档维护清单

每次功能变更，按实际源码 diff 同步更新文档，保持实现与描述一致：

- [ ] 新增/删除源码、配置、脚本、提示词、实验或测试文件：更新本手册文件地图与 [TESTING.md](reference/TESTING.md) 测试计数。
- [ ] 修改类型、导出或依赖关系：同步对应 `docs/reference/*.md` 与 [IMPLEMENTATION_CONTRACT.md](IMPLEMENTATION_CONTRACT.md)。
- [ ] 修改默认值：同时核对库缺省、CLI fallback 与配置模板的显式值（详见 [CLI_CONFIG.md](reference/CLI_CONFIG.md)）。
- [ ] 修改参数或校验规则：更新 CLI/config/org 表格，区分 Schema 描述与实际运行时校验。
- [ ] 修改事件或 `usage`：核对 `Runtime` 预算与 `FileTelemetry` 两套计数并同步 [TELEMETRY_TRACE.md](reference/TELEMETRY_TRACE.md)。
- [ ] 修改文件/Shell/快照逻辑：同步 [WORKSPACE_SNAPSHOTS.md](reference/WORKSPACE_SNAPSHOTS.md) 中的范围与非原子边界。
- [ ] 运行 `npm run check && npm run build`（相关场景运行 `npm run demo`），如实标注证据类别。
- [ ] 校验仓库内全部相对链接与锚点可达。

[返回文档导航](README.md) · [核心参考](reference/CORE.md) · [模型参考](reference/MODELS.md) · [工作区与快照](reference/WORKSPACE_SNAPSHOTS.md)
