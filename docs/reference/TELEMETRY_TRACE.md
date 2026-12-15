# 事件流、透明账本与轨迹诊断参考

本文以当前源码（`v0.1.0`）为准，说明运行产物目录、全量事件字段、`LedgerSummary` 统计口径及离线 `trace` 分析实现。实现入口：[`src/adapters/telemetry/index.ts`](../../src/adapters/telemetry/index.ts)、[`src/cli/trace.ts`](../../src/cli/trace.ts)。

---

## 1. 运行落盘目录（`.claw/runs/<runId>/`）

CLI 每次实际启动运行时生成 `runId`（形如 `2026-12-01T12-00-00-000Z-a1b2c3`），构造 `new FileTelemetry(<workspace>/.claw/runs/<runId>, config.models, observer?)`，并将 `persistState` 作为回调传入 `Runtime`：

| 文件 | 写入方式 / 内容 |
| --- | --- |
| `.claw/runs/<runId>/events.jsonl` | 每条持久化 `emit` 同步追加一行 JSON（带 `runId`，缺 `timestamp` 时补 ISO 时间；`ephemeral: true` 的实时流式事件仅转发 `observer` 不落盘）；供 `clawminions trace` 分析 |
| `.claw/runs/<runId>/run.log` | 带时间戳的人类可读事件流（模型步数、Token/缓存、工具调用/错误、组织变更、澄清提问） |
| `.claw/runs/<runId>/state.json` | JSON 先写 `state.json.tmp` 再 `rename` 原子替换（CLI/Runtime 经 `persistStateAsync` 异步非阻塞刷盘并立即触发 `onPersistState`，SDK 亦保留同步 `persistState`）；含组织、历史、状态、`waitStates`、`lastReplies`、`acceptanceGate`、`touchedByMinion`、`queuedMessages`（前 100 条预览）、`deadLetters`、`budget`，支持 `clawminions resume` 跨进程恢复 |
| `.claw/runs/<runId>/summary.json` | `finish()` 写入当前 `FileTelemetry` 实例的汇总；`summary()` 只返回结构化克隆与当前 `elapsedMs` |
| `.claw/latest.json` | `{ runId, directory }`，指向最近一次 CLI 运行 |

每个 `FileTelemetry` 实例的内存计数从零开始，不从旧事件重算。直接构造 `FileTelemetry` 并复用同一目录时，会继续追加 `events.jsonl` 并覆盖 `state.json` / `summary.json`。`FileTelemetry` 亦支持 `onPersistState` 零反序列化内存快照回调与 `setPrices` 热更新。

> [!WARNING]
> 事件、`history` 与 `state.json` 可能包含用户目标、消息正文、工具结果与工作区文件内容；Git 忽略 `.claw/` 不等于脱敏、加密或访问控制。不要公开未经检查的 `.claw/` 目录。

---

## 2. 生产路径事件目录（`RuntimeEvent`）

| 来源 | `type` / 关键 `data` 字段 |
| --- | --- |
| Runtime 生命周期 | `runtime.start`（`goal`/`limits`/`resumedFrom?`/`continuedFromPhase?`）；`runtime.complete`（`output`）；`runtime.stop`（`reason`）；`runtime.deadlock`（`wakeup`）；`runtime.persistence_error`（`error`） |
| Runtime 组织与预算 | `minion.spawn`（含根成员 `parentId:null`，带 `name`/`model`/`parentId`/`spawnedBy?`/`capabilities`/`writablePaths?`/`contacts?`/`start?`/`waitFor?`/`waitMode?`/`initialMessage?`/`instructionsPreview`）；`minion.configure`（`actorId`/`fields`）；`minion.wait`（`pending`/`mode?`，单改等待模式后若仍需等待也会更新，省略 `mode` 表示 `all`）；`wait.settled`（`settledBy`/`mode`/`stillActive?`）；`minion.retire`（`actorId`/`retiredIds?`/`undelivered`/`inProgress`）；`budget.minions`；`budget.warning`（`used`/`warnTokens`/`maxTokens`）；`budget.tokens`（`used`/`warnTokens`/`maxTokens`/`rawTotalTokens`/`exhausted`） |
| Runtime 邮箱 / 用户 | `mailbox.connect`（`leftId`/`rightId`）；`mailbox.send`（`to`/`messageId`/`content`/`metadata`）；`user.message`（`messageId`/`content`）；`user.question`（`question`/`interrupted`）；`user.resume`（`answer`/`resumedPeers`）；`user.notify`（`message`）；`history.reset`（`actorId`/`lesson`）；`mailbox.dead_letter`（`messageId`/`from`/`reason`） |
| Runtime turn | `minion.wake`（`messages`/`concurrent`）；`minion.turn`（`durationMs`、Runner 返回 `usage`）；`minion.error`（`error`/`handedBack`）；`minion.sleep`（`durationMs`） |
| Compact | `context.compact` 记录 `before`、`after` 估算 token、`end`、`applied` 和 `reason`。摘要的 `model.complete` / `model.error` / `model.retry` 带 `data.purpose=compact`，按普通请求计费 |
| LlmRunner | `model.start` / `model.delta`（均带 `ephemeral: true`，仅直推实时前端不写盘，含 `step`/`requestId`/`kind`/`delta`）；`model.complete`（`durationMs`/`usage` 含可选 `cachedInputTokens`/`reasoningTokens`，`data.step`/`requestId`/`toolCount`/`promptCharacters`/`toolDescriptionCharacters`/`reasoning?`/`contentPreview?`/`requestBytes`/`attempts`）；`model.retry`（`attempt`/`maxRetries`/`delayMs`/`error`/`status?`/`kind?`）；`model.error`（`requestId?`/`error`/`aborted`/`status?`/`kind?`）；`tool.start`（`name`/`toolCallId`/`arguments` 前 1200 字符/`target?`）；`tool.complete` / `tool.error`（`name`/`toolCallId`/`arguments`/`resultPreview?`/`exitCode?`/`target?`/`error`/`aborted`）；`tool.skipped`（`name`/`toolCallId`/`arguments` 前 1000 字符）；`runner.yield`（`reason`/`steps`） |
| 工作区 / 门禁 / 快照 | `workspace.denied`（`path`/`writablePaths`）；`workspace.conflict`（`path`/`lastWriter`/`expectedVersion`/`actualVersion`）；`gate.set`、`gate.passed`、`gate.rejected`（`count`/`failures`）；`snapshot.created` / `snapshot.restored`（`snapshotId`/`targetId`） |

`RuntimeEvent` 允许 `timestamp`/`minionId`/`model`/`ephemeral` 等通用字段；并非每种事件均携带全部字段。`LlmRunner` 的 `model.complete` 使用**请求开始时捕获的模型别名**，防止运行中 `configure` 修改模型名导致历史 usage 归因错位。`tool.*` 属于 `LlmRunner` 观测；自定义 `Runner` 若直接调用 `context.invoke()` 而未发出标准事件，则不会自动产生工具耗时统计。

---

## 3. `LedgerSummary` 全字段与计数口径

| 字段 | 计算规则 / 解读 |
| --- | --- |
| `elapsedMs` | 当前 telemetry 实例开始至读取 summary 时的墙钟毫秒 |
| `modelMs` / `toolMs` | 匹配的 `model.*` / `tool.*` 完成或错误事件 `durationMs` 之和；并发唤醒会时间重叠，不应与墙钟直接相加 |
| `maxConcurrent` | 按 `minion.wake` 加入活跃集合、`minion.sleep` 移除后的并发唤醒峰值（不是 HTTP 并发数） |
| `turns` | `minion.wake` 次数（兼容 `turn.start/started` 命名，扩展时勿双发导致双计） |
| `modelRequests` / `failedModelRequests` | `model.complete` + `model.error` 次数（含被中断请求）/ 其中 `model.error` 次数；一次 wake 可有多次请求，成本乘数为请求数而非 turn 数 |
| `modelRetries` | `model.retry` 次数；HTTP 尝试数约等于 `modelRequests + modelRetries` |
| `requestsByMinion` / `requestsByModel` | 上述请求按成员 ID / 模型别名拆分 |
| `requestBytes` | 成功请求的请求体 UTF-8 字节数之和（adapter 实测，含工具 schema） |
| `toolCalls` | 匹配 `tool.*` 完成/错误事件次数（含失败尝试） |
| `toolsSkipped` | 因 wake 被中断而未执行的工具调用数（`tool.skipped`） |
| `errors` | `type` 包含 `error` 或 `failed` 即加一；同一失败可被不同层分别记录，不等同于去重根因数 |
| `restores` | `snapshot.restored` 事件次数（HTTP 重试请看 `modelRetries`） |
| `runId` | 构造时传入的 `runId`（CLI 始终传入） |
| `completed` | 收到 `runtime.complete`（兼容 `runtime.completed`/`task.completed`）后为 `true` |
| `usage` | 仅累加带 `usage` 的 `model.*` 事件；含 `inputTokens`、`outputTokens`、`totalTokens` 及云端按需返回的 `cachedInputTokens`、`cacheWriteInputTokens`、`reasoningTokens`（云端未返回时对应可选字段保持 `undefined`） |
| `priorUsage` / `cumulativeUsage` | 跨进程 `resume` 未完成运行（`waiting` / `stopped`）时记录前置累计 `priorUsage` 及合并后的全任务 `cumulativeUsage` |
| `lastRequestUsage` | 最近一次非错误且 `inputTokens > 0` 的模型请求 `Usage` 快照，供 CLI `Summary` 行与前端展示 `本轮%/整轮%`（最新单次请求命中率 / 整轮累计命中率，如 `98%/88%`） |
| `byMinion` / `byModel` | 按事件成员 / 模型别名拆分上述 `usage`；缺相应键时不生成分组 |
| `promptCharacters` | 累加 `event.data.promptCharacters`（每次成功响应对应请求中消息文本字符之和——有 `contentParts` 时取文本部分，否则取 `content`——加上 `toolCalls` 的 `arguments` 字符数） |
| `toolDescriptionCharacters` | 累加 `event.data.toolDescriptionCharacters`（每次成功响应对应能力定义 `JSON.stringify` 长度之和） |
| `pricingConfigured` | 本次运行涉及的模型别名是否均已在 `models` 配置中设置了 `inputCostPerMillion` 与 `outputCostPerMillion` |
| `estimatedCost` | 当 `pricingConfigured` 为 `true` 时按云端返回的未缓存输入、缓存命中（`cachedInputCostPerMillion`，缺省回退 `inputCostPerMillion`）、缓存写入（`cacheWriteCostPerMillion`，缺省回退 `inputCostPerMillion`）与输出单价累加美元估算值；未设置价格时为 `null`（CLI 摘要显示 `cost -`，TUI 统计面板显示 `未设置`） |
| `savedCacheCost` | 当已配置 `cachedInputCostPerMillion` 时按 `cachedInputTokens * (inputCostPerMillion - cachedInputCostPerMillion) / 1_000_000` 计算云端缓存节省额；未设置 `cachedInputCostPerMillion` 时为 `null` |

字符代理指标不含完整 HTTP 结构开销，不等于 Tokenizer 分词数；估价仅供横向比较，不等价于服务商最终账单。

### Runtime 预算 vs Telemetry 计数

- `Runtime` 预算先从 `model.complete` / `model.error` 的 `usage` 事件实时扣减；若单次 wake 未发出带 `usage` 的模型事件，才从 `RunnerResult.usage` 回退，确保失败前已完成的请求纳入预算且不重复计费。
- **自定义 Runner 若只返回 `RunnerResult.usage` 而不发标准模型事件**：会影响 Runtime 预算判定，但 `FileTelemetry` 账本中的 Token 将保持为 `0`。
- `Telemetry.emit` 异常被 Runtime 隔离；`persistState` 失败则记录 `runtime.persistence_error`、停止并中断运行。

---

## 4. 离线轨迹分析（`src/cli/trace.ts`）

`clawminions trace [runDir|latest] [--html report.html]` 读取 `events.jsonl`（由 `analyzeRun` / `renderTraceText` / `renderTraceHtml` 处理，零第三方依赖），输出：

- 并发成员泳道时间线与峰值并发统计。文本的 `model/wall` 是模型耗时总和除以墙钟时间（保留原 `speedup` 字段兼容性），不是相对串行运行实测的提速倍数。
- 多成员报告新增 `team`（文本及 HTML 的 `Team` 行），按事件流先后分析，不要求升级已有归档：
  - `rootTokenSharePct`：入口在所有成员输入与输出 Token 总和中占比，不做缓存折价。`workspaceCallsBeforeFirstSpawn` / `readsBeforeFirstSpawn`：首次创建非入口成员前，入口成功的工作区工具调用数（`read`/`write`/`edit`/`ls`/`search`/`shell` 及旧名 `workspace.*`）及其中的读取次数。入口或建队事件缺失时相关指标可为空。
  - `sharedReadTargets`：被不同成员成功读取的不同 `read` / `workspace.read` 目标标签数，含范围，忽略缺失或达到 120 字符截断上限的标签。不解析 Shell，不判断内容是否变化，也不等同于浪费。
  - `peerMessages`：非入口成员间、排除自发及直接上下级关系的 `mailbox.send` 事件数；`waitsSettled`：`wait.settled` 事件数（不含立即返回的 `settled`）；`deliveredBy`：`runtime.complete` 成员 ID。无横向消息不代表没有协作。
- 耗时 Top 5 瓶颈步骤排行；流式逐行读取事件，在线保留前五名，在文件末尾统一按最早有效时间戳校准。报告仍保存泳道区间及缓存告警；非法 JSON 报告文件和行号。
- 模型 KV 前缀缓存命中量骤降告警（同成员上次上报 ≥ 1,000 且本次低于上次的 80%；连续报零不重复告警）
- `totals.estimatedCost` 和 `totals.savedCacheCost` 来自同目录 `summary.json` 的原始计价，核对运行标识、请求数与总 Token；无可用估算时省略对应字段，文本及 HTML 显示 `-`，不使用当前模型配置倒推价格。
- 可选单文件自包含 HTML 甘特图报告
