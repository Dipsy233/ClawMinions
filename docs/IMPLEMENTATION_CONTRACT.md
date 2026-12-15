# 当前实现契约

这是一份**当前源码（`v0.1.0`）的跨模块约定**，随着真实任务反馈持续演进。完整阅读入口见[开发指南](DEVELOPER_GUIDE.md)。

## 技术与依赖边界

- Node.js >=22，TypeScript 严格模式、ESM / NodeNext，零运行时第三方依赖。
- 共享接口集中在[类型定义](../src/core/types/index.ts)。core 不导入模型 SDK、文件系统、进程或 Git。
- `Runtime` 接收 `Runner`、`Capability[]`、可选 `Telemetry` 和 `persistState`；能力通过 `RuntimePort` 操作组织，不依赖具体 Runtime 类。
- 模块既支持各子目录 `index.ts` 导入，也提供根 barrel 入口 [`src/index.ts`](../src/index.ts)（对应 `package.json` `exports["."]`，另暴露 `./cli` 与 `./tui`）；CLI 同时支持标准 npm 包（`bin.clawminions` 指向单文件零依赖 bundle `dist/bundle/clawminions.mjs`）、`dist/cli/index.js` 直接执行，以及 `npm run build:release` 生成的免安装独立发行包（Windows 含 `clawminions.exe`）。

## 公开入口

| 入口 | 导出与职责 |
| --- | --- |
| [src/index](../src/index.ts) | 根 SDK barrel；聚合导出核心类型、Runtime、LlmRunner、OpenAIAdapter、工作区/组织/MCP/Skill 能力工厂、双层配置发现（`home`）、快照、账本、插件/TUI 桥接宿主、CLI 辅助函数与 TUI API |
| [host](../src/host/index.ts) | `PluginRegistry`（含 `reset` 热重载重置）、`loadPluginModule`（兼容单文件与 `package.json` 子目录插件）、`resolvePluginDirectoryEntry`、`ClawPlugin`、`ClawPluginAPI`、`CliRuntimeBridge`、`CliTuiHost`；零依赖扩展槽（能力、斜杠命令 `addCommand`、模型切换联动钩子 `onModelSwitch`、模型适配器、Runner 包装、快照模式、事件/状态监听与交互式 TUI 宿主） |
| [core/runtime](../src/core/runtime/index.ts) | `Runtime implements RuntimePort`；`start(spec)`、`run()`、`resume(content)`、`sendFromUser(content, targetId?)`、`stop(reason?)`、`getLimits()`、`updateConfig(patch)`、`Runtime.hydrate(state, options)`、`continueRun(input?, options?)` 与组织/递归退役/门禁/等待/激活操作 |
| [core/capability](../src/core/capability/index.ts) | `CapabilityRegistry`；注册、持有检查、子集转授、`bundle:<name>` 展开与延迟投影 |
| [core/mailbox](../src/core/mailbox/index.ts) | `Mailboxes`；双向联系人、入队、批量取出、替换与移除 |
| [runners/llm-loop](../src/runners/llm-loop/index.ts) | `LlmRunner(adapter, {compact?, maxSteps?, maxStalledSteps?, maxConsecutiveErrorSteps?, maxReadConcurrency?})`（含 `setCompactConfig`）、`LlmRunnerOptions`、`buildSystemPrompt`、`buildStepContext`、`compactWireHistory`、`repairJsonArguments`；每次唤醒的工具循环（默认 `maxSteps = 0` 不限步数、`model.start`/`model.delta` `ephemeral` 流式增量、`tool.start` 预发信号、`tool.complete` `resultPreview`/`exitCode`、有界只读并发 + 写屏障、静态提示词含按需技能索引、截断自愈提示、语义报错/停滞循环保护并返回 `yieldReason`、失败返回部分历史与 `error`） |
| [adapters/llm](../src/adapters/llm/index.ts) | `OpenAIAdapter(models, options?)`（别名 `MultiProtocolAdapter`，支持 `setModels` 热切换与按别名路由协议）、`ModelRequestError`、`SUPPORTED_MODEL_PROTOCOLS`、`normalizeModelProtocol`、`resolveProtocolEndpoint`、`redactSecrets`、`OpenAIAdapterOptions`；原生 fetch 默认 SSE 流式多协议支持（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`，含 `onDelta` 推理/文本分片回调、`streamIdleTimeoutMs`、`ModelErrorKind` 错误分类、多模态 `contentParts`、错误凭据掩码、各协议长度截断用量携带、跨步推理签名重放、云端 `cachedInputTokens`/`cacheWriteInputTokens`/`reasoningTokens` 解析、`preflight()` 静态检查） |
| [capabilities/workspace](../src/capabilities/workspace/index.ts) | `createWorkspaceCapabilities(options?)`、`WorkspaceTracker`、`readWorkspaceSlice`、`BoundedText`、`matchesPathPattern`、`isPathAllowedByScope`、`snapshotProtectedDigests`、`runShell`、`shellEnvironmentSummary`（保留 `.git`/`.claw`/`.clawminions` 边界，含 `workspace.denied` 与 `workspace.conflict` 事件） |
| [adapters/snapshot](../src/adapters/snapshot/index.ts) | `createSnapshotAdapter(workspace, mode, options?)`、`SnapshotAdapterOptions`；noop / 零重复拷贝 git-shadow（排除 `.git`/`.claw`/`.clawminions`，含保留配额 GC、额外排除项与 `AbortSignal`） |
| [capabilities/org](../src/capabilities/org/index.ts) | `createOrgCapabilities(snapshot?, options?)`、`createDiscoveryCapability()`、`createNotifyUserCapability()`、`compactMember`；默认 8 个无点号组织工具（`members`/`spawn`/`spawn_team`/`configure`/`retire`/`connect`/`send`/`wait`，均支持 `org.*` 别名），传入快照适配器时再加 3 个快照工具（`snapshot`/`diff`/`restore`），存在 bundle 能力时可选加 `activate_tools`（兼容 `cap.activate`），按需可选挂载非阻塞 `notify_user`（兼容 `org.notify_user`） |
| [capabilities/mcp](../src/capabilities/mcp/index.ts) | `connectMcpCapabilities(servers, options?)`、`McpServerConfig`、`McpServerStatus`；零依赖 `stdio` 与 Streamable HTTP JSON-RPC 桥接（支持 `tolerant` 容错连接与状态报告），默认按服务名封装为 `deferred` 能力包（`mcp__<server>__<tool>`） |
| [capabilities/skills](../src/capabilities/skills/index.ts) | `discoverSkills`、`createSkillCapability`、`parseSkillMarkdown`、`loadSkillBody`、`formatSkillUserPrompt`；零依赖 `SKILL.md` 发现、只读 `skill`（兼容 `skill.load`）按需读取与 `/skill:<name>` 提示词组装 |
| [adapters/telemetry](../src/adapters/telemetry/index.ts) | `FileTelemetry(dir, prices?, observer?, {runId?, onPersistState?})`（支持 `setPrices` 热更新，跳过 `ephemeral: true` 事件落盘与计数）、`hasModelPrice`、`hasCachedPrice`、`LedgerSummary`；事件、状态（含零反序列化内存快照回调）和汇总（含云端返回的 `cachedInputTokens`/`cacheWriteInputTokens`/`reasoningTokens`，按需配置的 `estimatedCost`/`savedCacheCost`，未设置价格时为 `null`） |
| [cli/config](../src/cli/config.ts)、[cli/home](../src/cli/home.ts)、[cli/trace](../src/cli/trace.ts)、[cli/index](../src/cli/index.ts) | `ClawConfig`、`ClawLimitsConfig`、`loadConfig(path)`、`parseLimitsConfig`、`loadClawEnvironment`、`ensureClawHomeScaffold`、`loadDotEnvFile`、`analyzeRun`/`renderTraceText`/`renderTraceHtml`/`resolveRunDirectory`、`buildModelHints`、`main(args?, mainOptions?)`；双层配置与四大目录自动发现（`~/.clawminions` + `<workspace>/.clawminions`）、显式 `--config` 确定性模式、零参数交互待命、主运行、`resume`、`watch`、`trace` 及支持后台多会话保活的 `CliRuntimeBridge` |
| [tui](../src/tui/index.ts) | `launchCliTui`、`watchRunTui`、`createTuiPlugin`、`loadUserSkinConfig`、`resolveSkin`、`saveUserPreference`、`registerTheme`、`Store`、`reduce`、`hydrateFromState`、`WORD_PACKS`、`buildWords`、`renderMarkdownLines` 等；零依赖 `inline`（滚动区 + 全套控制 `/` 命令 + 多行粘贴折叠/`@文件`/`!命令`/实时脉搏条/Markdown）与 `dashboard`（四面板 Diff 刷屏）前端 |

## 运行不变量

1. 所有成员都是同一种 `Minion` 数据实体，没有内置主管/开发/测试类。初始成员的全部授权由调用者传入；CLI 选择把已注册能力全部设为可转授。模型型号、思考等级（`thinkingLevel` / `thinkingField`）与专有参数（`requestOptions`）统一封装在用户配置的模型别名中，Agent 侧仅按别名调度。
2. 能调用工具，不等于能转授工具。spawn/configure 中每一项新授权都要求操作方已持有且 `delegable:true`；没有管理员绕过。支持 `bundle:<name>` 批量展开与 `deferred: true` 延迟加载（经 `activate_tools` 激活）；仅当存在已启用技能时注册 `skill`（仅持有 `skill` 的成员在系统提示词末尾看到技能标题与简介索引）。管理目标必须是自己或后代；connect 只需管理至少一个端点（连接 `"user"` 需操作方自身已连通 `"user"`）。
3. spawn 默认连接 `manager`（缺省为操作方）与子成员并自动连接 `waitFor` 依赖目标，按 `start`/`waitFor`/`waitMode` 决定立即排启动消息、`standby` 休眠待命，或 `waiting` 等待上游落定（`all` 全落定 / `any` 首个落定）后自动唤醒；`spawnTeam` 支持单次原子批量建队、顶层公共航令 `brief` 共享注入、同批小队成员默认双向互通（`linkPeers` 默认 `true`）、前向互连与 `stepBack` 立即休眠（不自动分享 `"user"` 联系权，需显式在 `contacts` 中包含 `"user"`）。联系人配置是双向关系（支持 ID、唯一存活名称或 `"user"` 解析）；configure 的 `contacts` 替换可选关系，保留直属上下级和双向活跃等待所需连接。单改 `waitMode` 保留已有等待进度；重设 `waitFor` 开始新等待（含已提前 `idle` 目标的自动结算 `reconcileIdleWaiters`）。建队和动态改配均允许有独立出口的 `any` 等待，拒绝封闭环。修改 `initialMessage` 不会自动投递。
4. send 要求持有能力且已连接（允许自发消息，支持 `to` 单个/数组/`"user"` 与 `yield: true`）；正在运行时收到的消息留到下一次唤醒。同一成员不重入，不同成员可并发；空闲不轮询模型。`failed` 成员不被调度，直到有人给它发新消息。
5. 内建工作流以 `"user"` 作为普通联系人端点：成员向 `"user"` 发送 `send({ to: "user", content })` 会发出 `user.message` 并记录 `lastUserResponder`，不强行取消活跃队友，全员自然归于 `idle` 且存在 `"user"` 消息时收敛为 `completed`。`RuntimePort` 仍保留 `complete`（支持 `AcceptanceGate`）与 `askUser`（保持提问方 `waiting` 状态、`resume` 送达原提问方）；跨进程可通过 `Runtime.hydrate` + `continueRun`（CLI 为 `clawminions resume` 或界面内 `/resume`）恢复 `waiting` 澄清、`stopped` 提预算续跑及 `completed` 活体组织多轮续写（完整保留 `waitStates`、`lastReplies`、`lastUserResponder`、`acceptanceGate` 与 `touchedByMinion`，续写自动路由回原答复者或根成员）。`continueRun` 的 overrides 支持 `targetId`，经 `CliRuntimeBridge` / CLI 传入运行时，显式目标优先于默认答复者；只对该成员投递用户消息。用户发起的消息投递会为收件人与 `"user"` 幂等建立双向联系人连接（`mailbox.connect`），使其可使用已持有的发送能力回信；当前 runner 与持久化/水合均保留此联系，不向其他成员或工具扩权。未知/退役目标在运行状态和预算变更前报错；`waiting` 暂停拒绝显式目标，保留 `resume` / `replyQuestion` 的原提问回答契约。
6. 默认配额与预算：规模/成本类上限默认不限制（`maxMinions: 0`、`maxTurns: 0`、`maxTokens: 0`、`warnTokens: 0`、`maxSteps: 0`，`0` 均代表不限制），同时默认保持 `4` 并发 turn（`maxConcurrent: 4`）、`1` 次死锁接管唤醒（`maxDeadlockWakeups: 1`）与单次唤醒 `maxStalledSteps: 3` 重复停滞熔断；测试或控费场景可显式配置正整数上限（当 `maxTokens > 0` 且未显式指定 `warnTokens` 时，默认按 80% 计算 `warnTokens`）。预算消耗将服务商命中的 KV 前缀缓存（`cachedInputTokens`）按 `0.2x` 权重折算（未缓存输入与输出按 `1.0x` 计，账本 `usage.totalTokens` 保持原始精确值）。达到 `warnTokens` 时提醒用户回复负责人（若初始节点已将 `"user"` 联系权或 `org.complete` 下放并休眠，直达活跃/等待中的负责人）并在 wire 尾部动态展示实时剩余额度；达到 `maxTokens` 后不再启动新的 wake、模型请求或 spawn，正在执行的步骤做完（工具照常执行）然后停止。超出量以当时在途请求为限；不能保证账单硬上限。
7. 暂停、交付、停止、历史重置通过 AbortSignal 合作式取消。Runner/工具不响应中断可能阻塞返回。历史 revision 防止已重置分支的旧结果覆盖新历史。
8. resetHistory 清空目标历史和邮箱（被清掉的消息记为 dead letter），投递一条短 lesson；`restore` 先校验参数/管理关系，再恢复共享工作区（支持 `scope:"target"`/`paths` 局部恢复）并重置相应 CAS 状态，再重置目标历史。targetId 不是文件隔离范围。
9. 唤醒失败：Runner 返回 `error` 时提交其返回的部分历史（消息视为已消费）；Runner 抛错时把本次取出的消息放回队首，同一消息最多交还 3 次，之后转为 dead letter。两种情况都会把成员置为 `failed`，并向最近的存活上级发系统通知（不提前误唤醒无关下游 `waitFor` 成员）；初始成员失败则停止运行。retire（可选 `recursive: true` 递归覆盖全部存活后代）返回队列中和处理中的消息，并记为 dead letter。
10. ask_user 暂停时被中断的成员，在 resume 时（若无待处理消息）会收到一条继续工作的系统消息。

- `spawn_team.sharedCapabilities` 只在组织工具层合并为各成员的普通授权，不改变可转授权校验或无人隐式提权的规则。`SpawnOptions` / `SpawnTeamOptions` 的内部同步 `onCreated(id, index)` 必须不抛错，仅用于校验通过后、唤醒前登记已准备好的状态；模型不能通过工具参数设置此回调。`seedFiles` 共用片段仅在一次调用内复用，每位接收者独立登记已读版本。`wait` 领取末轮回复按接收人去重并随快照恢复，`all`/`any` 拒绝无出口的等待环。
- `TraceReport.team?` 是基于既有事件推导的协作诊断，不修改运行时决策或账本计价。字段见 [轨迹分析](reference/TELEMETRY_TRACE.md)。

## 模型、工具、观测边界

- ModelAdapter 输入内部工具名、别名、中断信号、可选 `onRetry` 与可选 `onDelta`，输出 assistant ChatMessage（支持 `contentParts` 多模态部件发送与数组响应归一化）、Usage（含可选 `cachedInputTokens`/`reasoningTokens`）及可选 attempts/requestBytes；OpenAIAdapter 默认启用 SSE 流式（含推理/文本分片 `onDelta` 回调）并带可重置的分片空闲超时（`streamIdleTimeoutMs`，默认 90s），支持交互式会话间 `setModels` 热切换模型组，对错误消息中的 API Key / Bearer 凭据做自动掩码，并在 `finish_reason=length` 时将已产生的 `usage` 随 `ModelRequestError` 返回。
- LlmRunner 将公共协议、工作区与 `Team brief` 排在 `messages[0]` 前部、成员个人身份与 `instructions` 置于末尾以最大化跨成员首步缓存共享，单步动态状态仅在发生增量变化时以 Append-Only 方式固化于尾部消息而不撕除旧后缀；历史超 200k 字符时才以固定步长（`WIRE_FOLD_STRIDE = 16`）折叠超长旧输出以保活云端 KV 缓存；通过 `model.start`/`model.delta`（`ephemeral: true`）实时推送流式思考/文本增量及 `tool.complete` `resultPreview`/`exitCode`；同一回复中连续 `readOnly: true` 工具调用并发执行，写/组织调用作为顺序屏障并保持原始 `toolCallId` 顺序；原生 `JSON.parse` 失败时由 `repairJsonArguments` 确定性修复兜底；单步遭遇 `finish_reason=length` 输出截断时保留 `usage` 记账并先注入一次分块重试自愈提示；错误转为有限长 tool feedback，连续全报错步数达上限触发 `error_loop` 暂停；被中断而跳过的调用发 `tool.skipped`。
- [Compact](design/COMPACT.md) 使用成员级 `Minion.compact` 保存摘要投影，随原历史按 revision 提交。摘要请求占一步，计入模型事件及预算。`members`（`org.list`）排除这两项。目录模式下可通过 `CliRuntimeBridge.updateCompactConfig`（桌面端 `/compact`）或 `/reload` 调用 `LlmRunner.setCompactConfig` 热更新策略，仅从成员下一次唤醒起生效（正在执行的唤醒保持当前策略）。
- 重复的大型只读结果在同次唤醒的模型请求中可引用仍完整可见的原结果，不跳过工具执行，不改写存储历史。`trace` 的 `totals` 可选包含 `estimatedCost` 与 `savedCacheCost`，仅从匹配的账本摘要读取；详见[事件参考](reference/TELEMETRY_TRACE.md)。
- 工具 JSON schema 用于向模型描述，**没有通用 JSON-schema 执行器**；执行函数与 Runtime 各自校验实际所需约束。
- 文件工具采用同目录临时文件原子替换（`write`/`edit`），拒绝直接读写 `.git`/`.claw`/`.clawminions`，支持按成员声明零拷贝写边界（`writablePaths`，含 `!` 排除项）及跨成员乐观并发冲突检测（`WorkspaceTracker` CAS）；文件与 Shell 输出有界；Shell 在 Windows 优先 Git Bash / PowerShell（UTF-8）/ `cmd.exe`，仍是宿主机原生命令，不是 OS 沙箱。能力授权与 `writablePaths` 均是编排边界，不代替基础设施隔离。
- git-shadow 不创建普通提交、不切分支、不替换用户索引；工作区恰为 Git 根时直接写入 Git 对象库与私有 tree（免除 `.claw/snapshots` 双倍文件拷贝），非 Git 目录回退本地备份，支持 `maxSnapshots` 自动淘汰、`exclude` 扩展与 `AbortSignal`。diff 是 A/M/D 摘要，不是完整 patch；外部副作用无法撤销。
- Runtime 依据 `model.complete` / `model.error` 的 usage 事件立即记预算；无该类事件时才回退 RunnerResult.usage，避免重复计数。FileTelemetry 从 `model.*` 事件计 Token（含 `cachedInputTokens`/`reasoningTokens` 及可选 `cachedInputCostPerMillion` 缓存折扣估算），自定义 Runner 仅返回 usage 不足以填充账本。
- CLI 每次实际启动运行使用 `.claw/runs/<runId>/`（含 `events.jsonl`、`run.log`、`state.json`、`summary.json`），事件、state、summary 均带 runId，`.claw/latest.json` 指向最近一次（零参数交互待命进入时，在首条目标提交前不创建空 run 目录）。事件/历史可能包含敏感工作区内容，不是审计级防篡改日志。
- 未传 `--config` 时，CLI 自动加载工作区 `.env` 与 `~/.clawminions/.env`（不覆盖已有环境变量），扫描 `~/.clawminions`（或 `CLAWMINIONS_DIR`）及项目 `<workspace>/.clawminions` 的 `models/`、`limits.json`、`compact.json`、`settings.json`、`plugins/`、`mcp/`、`skills/`，仅对当前选中的模型组执行 `preflight()`；显式传 `--config <path>` 时仅读取该单文件配置及显式 `--plugin`，保持完全确定性。`watch` 模式不调用 `preflight()`，以 `TelemetrySource` 只读 200ms 轮询或 `MockSource` 运行。
- 交互式 TTY（`!plain && !verbose`）默认挂载 `launchCliTui`（可被 `mainOptions.tui` 或插件 `setTuiHost` 覆盖）；非 TTY、`--plain` 或 `--verbose` 自动退化为静默纯文本 CLI。TUI 的主题（`reef`/`pink`/`yellow`/`green`）、头像、布局（`inline`/`dashboard`）、语言/风格文案包（`zh`/`en` × `ship`/`plain`）与 `Phrase` 归约仅作用于前端展示，**绝不进入模型上下文或 `.claw` 运行账本**；皮肤层叠优先级为 `~/.clawminions/ui.json` < `<workspace>/.claw/ui.json` < `<workspace>/.clawminions/ui.json` < `config.ui` < `--skin` 与 CLI 参数。

## 验收与变更

```powershell
npm ci
npm run check
npm run build:release
npm run demo
node dist/cli/index.js --help
node dist/cli/index.js watch mock --dump inline
```

现有 12 个测试文件共 **150 个测试**，以及 single/dynamic/recursive 三组脚本化实验；详见[测试地图](reference/TESTING.md)和[实验床](../experiments/README.md)。本地假 HTTP 验证真实适配器往返，离线脚本验证机制与 TUI 渲染；真实模型效果需在外部真实端点环境中独立验证。另在 [`desktop/`](../desktop/README.md) 提供独立 Tauri v2 + React 19 桌面端前端（通过 `desktop/bridge/server.mjs` 挂载 `CliTuiHost` 并以 NDJSON 协议桥接支持后台多会话的 `CliRuntimeBridge`）；核心包本身不内置浏览器 Web UI / HTTP 服务。

修改接口时先改类型、实现和对应测试，再同步主指南及相应[模块参考](README.md)。不要为了文档描述而偷偷改变运行语义。
