# 事件流、账本与轨迹诊断参考

实现：[`src/adapters/telemetry/index.ts`](../../src/adapters/telemetry/index.ts)（事件与账本写入）、[`src/trace/index.ts`](../../src/trace/index.ts)（只读轨迹诊断）、[`src/runs/index.ts`](../../src/runs/index.ts)（运行档案的发现、索引、归档交换与保留策略）。工作区目录布局与旧目录迁移由 [`src/workspace/index.ts`](../../src/workspace/index.ts) 提供。

---

## 1. 运行产物（`.clawminions/runs/<runId>/`）

每次新的逻辑任务创建一个 `<runId>` 目录（无目标待命模式不创建空目录）；`resume`、澄清答复或 TUI 历史会话追问会复用原目录并追加事件/日志、原子更新状态与累计账本，不产生重复运行目录。配置 `runsMaxCount > 0`（默认 `0` 关闭）时自动淘汰最旧的非活动运行：

| 文件 | 作用 |
| :--- | :--- |
| `events.jsonl` | 首条持久事件同步追加，后续默认异步批量追加（`syncEvents: true` 改为逐条同步追加）；`ephemeral: true` 的 `model.start`/`model.queued`/`model.delta` 仅推送 `observer` 不落盘。观察者拿到独立事件副本，修改不影响事件来源或账本。`flush()`/`finish()`/`persistStateAsync()` 等待写入；事件追加或异步状态写入失败时保留并上报首个错误，`finish()` 不发布新账本 |
| `run.log` | 带时间戳的人类可读事件日志 |
| `meta.json` | 极小热元信息（~500B：`runId`/`goal`/`status`/`createdAt`/`updatedAt`/`totalTokens`/`minionCount`/`lastPreview?`），同目录续跑保留原 `createdAt`，原子写入，供 `runs-index.json` 毫秒级列表展示 |
| `state.json` | 紧凑单行 JSON 临时文件原子替换，供 `resume`/`hydrate` 恢复。`persistStateAsync` 先序列化状态和元信息并排队，再立即通知内存观察者；收到通知不代表已落盘。后端按监听器隔离插件和 UI 的事件与状态，回放和查询也返回独立副本，不与索引或会话缓存共享可变数据 |
| `summary.json` | `finish()` 写入当前运行累计 `LedgerSummary`，含 `eventCount` 持久事件检查点；冷恢复先与完整事件流对账，再以 `seedSummary` 合并后续计数（独立统计 `peakActiveMinions` 与 `peakInflightRequests` 并保留 `maxConcurrent` 兼容） |
| `.clawminions/runs-index.json` | 工作区轻量会话索引（按 `updatedAt` 倒序，原子写入，支持分页与关键词过滤；缺失/损坏时从 `meta.json` 或旧 `state.json` 自动重建；重建和补齐目录分批读取，`meta.json` 的 `updatedAt` 缺失或无效时才读取其修改时间） |
| `.clawminions/latest.json` | `{ runId, directory }`，原子写入，指向最近一次 CLI 运行（含续跑聚焦的运行） |
| `*.clawrun.json`（可选导入导出） | 由 `src/runs/archive.ts`（`exportRunArchive` / `importRunArchive`，schema `clawminions.run-archive` v1，导入默认上限 50 MiB，可用 `maxBytes` 调整）打包 `meta`/`state`/`summary?`/`events` 用于跨机迁徙与备份。归档保留附件引用，但不打包附件原文件；目标工作区缺少相应快照时不能预览或重读。已读文本仍可能出现在工具历史和日志中。导入校验安全 `runId` 防路径穿越，独占创建 `.clawminions/runs/<runId>/`（同名冲突自动改用 `-import-<随机后缀>`，不会覆盖已有运行）并刷新 `runs-index.json` |

会话恢复、账本恢复和归档导出共用 [`scanPersistedEvents(directory, visit)`](../../src/adapters/telemetry/event-log.ts)，只读逐行扫描 `events.jsonl`。文件不存在视为空，其他读取错误上报；跳过空行、坏 JSON（含残缺尾段）、无字符串 `type` 的记录和 `ephemeral: true` 的事件。会话恢复以完整序列确定游标，活动会话缓冲只保留末尾 4000 条；`getRunSnapshot` 从磁盘加载非活动会话时返回全部有效事件。导出也保留全部有效事件，但不补序号。`trace` 单独严格解析，坏 JSON 仍报文件名与行号。

首次追加前若旧文件末尾缺少换行符，只检查最后一个 LF 后的字节：完整 JSON 补 LF，残缺 JSON 仅截去该尾段。不改动已换行的历史记录。

`state.json`、`meta.json`、`summary.json` 分别通过同目录唯一临时文件写入并原子替换。Windows 短暂占用时有限重试替换；失败则保留该文件旧版本并尝试清理临时文件，不降级为原位覆盖。三者不构成跨文件事务。

冷恢复调用 `recoverLedgerSummary(directory, runId, prices?)`，只读流式扫描完整 `events.jsonl`，不受 UI 的 4000 条缓冲上限影响：有 `eventCount` 的摘要保留历史账本及计价，仅合并检查点之后的有效持久事件；旧版无检查点、缺失或损坏的摘要从全部有效事件重建，绝不把旧摘要或同目录 `state.usage` 再叠加一次。`eventCount` 是有效且非临时事件的条数，不是事件 `seq`；坏 JSON 行、残缺尾段及 `ephemeral` 事件不计入。已有日志只读恢复不改写，尾段修复仍只在真正追加时执行。

外部带入的 `priorUsage` 与本目录事件用量保持分离；writer 的首条持久事件附加可选顶层 `ledgerPriorUsage`（原始带入量，而非滚动累计量），使摘要从未发布或丢失时也能恢复 `cumulativeUsage = priorUsage + usage`。旧日志既无此字段又无可用摘要时，无法推断外部带入量；只有摘要和有效事件均不存在时，未完成任务才沿用 `state.usage` 的旧版带入回退。检查点缺失时历史费用按当前配置重算，精确活跃墙钟和未持久化的并发峰值不能完整重建（可用旧摘要中的峰值保留）。事件尚未写入磁盘的进程崩溃不在可恢复范围内。

> [!WARNING]
> 运行产物包含目标原文、历史消息与工具输出，不是脱敏或防篡改审计日志。

---

## 2. 生产路径事件目录（`RuntimeEvent`）

| 分类 | `type` 与关键 `data` |
| :--- | :--- |
| 生命周期 | `runtime.start`（`goal`/`limits`/`resumedFrom?`/`continuedFromPhase?`）、`runtime.resume`（`fromStatus`/`resumedFrom?`/`retryTarget?`）、`runtime.complete`（`output?`/`messageCount?`，仅表示调度结束，静默时 `messageCount: 0` 且省略 `output`）、`runtime.stop`（`reason`）、`runtime.deadlock`（`reason` 取 `wait_cycle`/`unresolved`/`stalled`，历史记录还可含 `no_delivery`，可选 `wakeup`/`maxWakeups`/`detail`/`members`）、`runtime.persistence_error`（`error`） |
| 组织与预算 | `minion.spawn`（含根成员 `parentId:null`、`name`/`model`/`capabilities`/`writablePaths?`/`contacts?`/`start?`/`waitFor?`/`waitMode?`/`initialMessage?`/`initialInstructions`（创建时完整指令，仅此事件保存原值，旧记录可缺）/`instructionsPreview`（前 500 字符））、`minion.configure`（`actorId`/`fields`）、`minion.configured`（`fields`/`model`，`updateConfig` 切换模型广播）、`minion.stopped`（`reason`，`stopMinion` 单成员中止）、`minion.wait`（`pending`/`mode?`）、`wait.settled`（`settledBy`/`mode`/`stillActive?`/`unclaimedBy?`，后者是结算时仍未领取等待者建边前来信的成员 ID 列表，不表示当前未读）、`wait.failed`（`failedBy`/`mode`/`retired`）、`minion.retire`（`actorId`/`retiredIds?`/`undelivered`/`inProgress`）、`capability.activated`（`activated`）、`budget.minions`、`budget.warning`（`used`/`warnTokens`/`maxTokens`）、`budget.tokens`（`used`/`warnTokens`/`maxTokens`/`rawTotalTokens`/`exhausted`） |
| 邮箱与用户 | `mailbox.connect`（`leftId`/`rightId`）、`mailbox.send`（`to`/`messageId`/`content`/`touchedFiles?`/`metadata?`/`attachments?`，发给成员时含 `recipientStatus`/`pending`）、`mailbox.drain`（运行中取信后的 `pending`）、`user.message`（同一条发给 `"user"` 的消息，无 `to`，按 `messageId` 去重；普通、草稿及用户投递的 `touchedFiles` 均为按收发对统计的完整增量路径数组，无增量省略，旧账本为摘要字符串）、`user.question`（`question`/`mergedQuestion?`/`interrupted`）、`user.resume`（`answer`/`resumedPeers`/`recipients?`）、`user.notify`（`message`）、`history.reset`（`actorId`/`lesson`）、`mailbox.dead_letter`（`messageId`/`from`/`reason`） |
| 成员执行 | `minion.wake`（`wakeId`/`messageCount`）、`minion.turn`（`durationMs`）、`minion.error`（`error`/`handedBack`）、`minion.sleep`（`normal:true`）、`minion.wake.end`（`normal:false`/`reason`）；两种 wake 结束事件均携带 `durationMs` 与 `data` 中的 `wakeId`/`pending`/`status`/`retryable` |
| Compact | `context.compact`（`before`/`after`/`end`/`applied`/`reason`）；摘要请求在 `model.*` 上带 `data.purpose="compact"` |
| 模型与工具 | `model.start` / `model.queued` / `model.delta`（均 `ephemeral: true`，含 `step`/`requestId`；`queued` 另含 `position`/`active`/`limit`，`delta` 另含 `kind: text|thinking|tool`/`delta`，Compact 请求另含 `purpose:"compact"`）、`model.complete`（`durationMs`/`usage`/`model`，含 `step`/`requestId`/`toolCount`/`promptCharacters`/`toolDescriptionCharacters`/`ttftMs?`/`reasoning?`/`contentPreview?`/`requestBytes`/`attempts`/`purpose?`）、`model.retry`（`attempt`/`maxRetries`/`delayMs`/`error`/`status?`/`kind?`/`purpose?`）、`model.error`（`durationMs`/`usage?`/`requestId`/`error`/`aborted`/`status?`/`kind?`/`requestBytes?`/`attempts?`/`purpose?`）、`tool.start`（`name`/`toolCallId`/`arguments`/`target?`）、`tool.complete`/`tool.error`（`durationMs`/`name`/`toolCallId`/`arguments`/`resultPreview?`/`exitCode?`/`target?`/`jsonRepaired?`/`error`/`aborted`）、`tool.skipped`（`name`/`toolCallId`/`arguments`/`reason?`）、`runner.yield`（`reason`/`steps`/`detail?`，纯文字补救未解决时为 `stalled` / `unresolved_text`） |
| 工作区/门禁/快照 | `workspace.denied`（`path`/`writablePaths?`/`protectedPaths?`）、`workspace.conflict`（`path`/`lastWriter`/`expectedVersion`/`actualVersion`）、`gate.set`、`snapshot.restored`（`snapshotId`/`targetId`） |

`model.message`（`requestId`/`content`）持久记录每次已接受模型响应的完整正文（包括伴随工具调用的正文，不包括思考或 Compact 摘要）。共享视图将其归入发送成员的私有过程记录，不能作为普通聊天或 `user.message` 展示，不修改邮箱、等待结算或完成状态；LAN 投影保留正文并沿用脱敏规则。旧运行没有此事件，不能恢复当时未记录的完整正文。

*(注：`gate.passed`、`gate.rejected`、`snapshot.created` 仅保留历史事件兼容投影，当前生产路径不发出。)*

---

## 3. `LedgerSummary` 与轨迹诊断（`trace`）

- **`FileTelemetry` 计数规则**：构造 `new FileTelemetry(dir, prices?, observer?, { runId?, priorUsage?, seedSummary?, onPersistState?, syncEvents? })`（支持 `setPrices` 热更新）。`completed` 以本轮生命周期为准，仅 `runtime.complete` 置真；重新开始、恢复、提问、停止和持久化失败均置假，`trace` 使用同一状态规则。`usage` 仅累加带 `usage` 的 `model.complete`/`model.error`；同目录续跑传入 `seedSummary` 合并历史计数；跨进程传入 `priorUsage` 时额外输出 `cumulativeUsage`（后续恢复沿用原始 `priorUsage`，不重复计入；元数据、索引与归档按累计量展示）；`lastRequestUsage` 记录最近一次非错误且 `inputTokens > 0` 请求用于对比即时/累计缓存命中率。仅在涉及模型均设置 `inputCostPerMillion` 与 `outputCostPerMillion` 时计算 `estimatedCost`（否则为 `null`）；设置 `cachedInputCostPerMillion` 时计算 `savedCacheCost`。
- **与 `Runtime` 预算差异**：`Runtime` 预算优先扣减 `model.complete`/`model.error` 中的 `usage`，仅当单次 wake 无模型事件时回退 `RunnerResult.usage`。已完成阶段的追问重置本阶段预算；未完成任务恢复保留原预算。冷恢复只修复累计展示账本，不以重建结果覆盖这两种预算语义。自定义 Runner 若不发 `model.*` 事件，则 `FileTelemetry` Token 记为 `0`。
- **`clawminions trace [runDir|latest] [--html report.html]`**：零依赖流式解析 `events.jsonl`（结合同目录 `summary.json` 计价），输出并发泳道、`speedup`（`modelMs / wallMs`）、Top 5 瓶颈步、KV 缓存骤降告警（上次 ≥1000 且本次 <80%），以及多成员 `team` 指标（`rootTokenSharePct`、`workspaceCallsBeforeFirstSpawn`、`readsBeforeFirstSpawn`、`sharedReadTargets`、`peerMessages`、`waitsSettled`）。
