# Core Runtime 开发参考

本文以当前源码为准，描述无 provider SDK、文件系统或进程依赖的核心调度层。实现入口：[`src/core/runtime/index.ts`](../../src/core/runtime/index.ts)、[`src/core/capability/index.ts`](../../src/core/capability/index.ts)、[`src/core/mailbox/index.ts`](../../src/core/mailbox/index.ts)；边界类型见 [`src/core/types/index.ts`](../../src/core/types/index.ts)。核心行为由 [`tests/runtime.test.ts`](../../tests/runtime.test.ts) 与 [`tests/composition.test.ts`](../../tests/composition.test.ts) 覆盖。

## 边界类型

`JsonObject` 是 `Record<string, unknown>`。`CapabilityGrant` 为 `{name, delegable}`；能力定义为 `{name, description, parameters}`，执行签名是 `execute(args, context): Promise<unknown>`。`Message` 含 `id/from/to/content/timestamp` 和可选 `metadata`。`Usage` 含 `inputTokens/outputTokens/totalTokens`。

`MinionSpec` 必须有非空 `name`、字符串 `instructions`、非空 `model`、已注册能力的 `capabilities`；可选 `contacts`、`initialMessage`、`metadata`。运行时扩展为 `Minion`：增加 `id`、可选 `parentId`、字符串 `status`（idle/queued/running/waiting/failed/retired）、`history: ChatMessage[]`，以及 runtime 维护的可选 `note`（最近一次 wake 的最后回复，截到 240 字符）和 `lastError`（最近一次失败，下次成功 wake 清除）。不会从角色名称推导权限或流程。

`RunnerContext` 暴露只读 `minion`、本轮 `messages`、历史 `history`、当前能力定义、`workspace`、合作式 `AbortSignal`，以及 `invoke(name,args)`、`emit(event)` 和可选的 `yieldRequested()`（返回原因时 Runner 不应再发起新的模型请求，当前用于 token 预算）、`drainMessages()`（唤醒内拉取新到消息）、`checkpoint(history, text?)`（每步完成后实时持久化历史）与 `teamSummary()`（存在其他存活成员时返回单行同伴状态摘要）。`RunnerResult` 可返回 `text`、完整 `history`、`usage`，以及 `error`（本次 wake 失败，但返回的 history/usage 有效）。`RuntimeResult` 为 `{status: 'completed'|'waiting'|'stopped', output?, question?, reason?, turns, usage}`。

## Runtime 构造与生命周期

```ts
new Runtime({
  workspace: string,
  runner: Runner,
  capabilities: Capability[],
  telemetry?: Telemetry,
  limits?: RuntimeLimits,
  persistState?: (state: JsonObject) => void | Promise<void>,
})
```

`Runtime` 实现 `RuntimePort`：`rootId`、`list()`、`get(id)`、`spawn(actorId,spec)`、`configure(actorId,targetId,patch)`、`retire(actorId,targetId) → {undelivered, inProgress}`、`connect(actorId,leftId,rightId)`、`send(fromId,toId,content,metadata?)`、`askUser(actorId,question)`、`complete(actorId,output)`、`resetHistory(actorId,targetId,lesson)`。

只能 `start(spec)` 一次。它验证 spec，创建唯一初始 minion（没有 `parentId`），并投递一条 `user` 初始消息：`initialMessage` 或 `Begin the task described in your instructions.`。根与子使用同一种 Minion 类型和运行机制，可各自选择不同模型；差异仅来自根的初始状态。初始 spec 不能带 contacts，因为此时没有已知端点。

`run()` 必须在 `start()` 后调用；无并行调用时创建一个 single-flight drive Promise，重复调用返回同一个 Promise。drive 只在有消息时唤醒 minion；一次 wake 结束后进入 `idle`，不会轮询空转。`resume(content)` 只接受 `waiting` 状态，将答案投递给发起 `askUser` 的 minion 并重新调用 `run()`；不是固定发给 root。`stop(reason?)` 设置 stopped、记录 reason，并对活跃 controller 发 abort。完成、等待和停止都是终态/暂停边界，后续需要新 Runtime（waiting 使用 resume）。

## 信箱、连接与并发

`Mailboxes` 为每个 minion 保存 FIFO 队列和双向连接集合。`connect` 建立双向边；`send` 只有发送者持有 `org.send` 且两端已连接才成功。连接端点必须存在且 actor 至少管理一端（自己或后代）。收到本轮执行中的消息只入队，绝不重入同一 minion；wake 结束后下一轮消费。新增消息会唤醒 drive，使其他 minion 在并发槽空闲时立即运行。

`maxConcurrent` 默认 4；每个 minion最多一个 active Promise。`maxTurns` 默认 100，启动新 wake 前检查；已启动的 wake 会完成。`contacts` 在 spawn 时建立 parent→child 及 spec contacts 连接。`configure(...,{contacts})` 是替换而非追加：移除旧的双向边，再连接新 contacts；空数组可清空关系。对应回归见 runtime tests 的 contact replacement 场景。

## 组织能力与边界

能力注册由 `CapabilityRegistry` 完成：注册名必须非空且唯一；grant 必须引用已注册能力、名称不能重复、`delegable` 必须为 boolean。`invoke` 每次重新检查当前 actor 的 grant，因此能力被 configure 收回后下一次调用立即拒绝；只向 Runner 暴露该 actor 当前 grants 的定义和 schema。

`spawn` 要求 actor 持有 `org.spawn`，并要求子 spec 的每一项 grant 都由 actor 以 `delegable: true` 持有；不可转授或未注册能力会拒绝，不能通过把自身 `delegable` 改写为 true 放大权限。`configure` 同理（若 patch.capabilities 存在，按新集合检查），且只能操作自己或祖先链上的后代。`retire` 要求 `org.retire`，只能操作自己或自己管理的后代；状态改为 `retired`，abort 活跃执行，删除 mailbox 和连接。仍在队列里的消息作为 `undelivered`、正在运行的 wake 取走的消息作为 `inProgress` 返回给操作方（便于转派），并都记为 dead letter。根被裁撤会停止 runtime。退休 minion 不会被复活，但仍保留在 `list()` 和 `get(id)` 中。

`connect` 需要 `org.connect`；`send` 需要 `org.send`。`askUser`、`complete`、`resetHistory` 分别需要 `org.ask_user`、`org.complete`、`org.restore`。管理边界是祖先链，不是名称或固定角色。直接调用 RuntimePort 也经过同样授权，不存在 root 隐式万能旁路。

## 预算、死锁与停止

默认限制定义在 runtime 源码：

| 限制 | 默认值 | 触发时机 |
|---|---:|---|
| `maxMinions` | 32 | lifetime 创建总数（root 计入）；退休后再创建仍消耗额度 |
| `maxConcurrent` | 4 | 同时 active wake 上限；额外就绪消息留在队列，不拒绝 minion |
| `maxTurns` | 100 | 启动新 wake 前；额度耗尽时停止 runtime，不抛预算异常 |
| `maxTokens` | 250000 | 全局累计 usage 达到后进入收尾：不启动新 wake、新模型请求或 spawn，进行中的步骤做完后停止 |
| `warnTokens` | floor(maxTokens×0.8) | 首次达到时向初始成员发一次收尾提醒；0 关闭 |
| `maxDeadlockWakeups` | 1 | 全员 idle、无待投递消息且未完成时，最多额外唤醒 root 次数 |

所有限制必须为整数；除 `maxDeadlockWakeups`、`warnTokens` 外至少为 1，这两项可为 0。超过 lifetime minion 配额时 spawn 抛出并发出 `budget.minions`。turn/token/deadlock 限额触发时停止 runtime（不作为 spawn/send 错误抛出）。无可调度消息且未完成时，drive 先投递系统 deadlock 消息给 root，消息附带非根、未退役成员（最多 20 个）的状态、排队数和最后回复或错误；额度用尽后以 `reason: 'deadlock'` 停止。`maxTokens` 是软边界：model event 的 usage 计入后若达到上限，发 `budget.tokens`，`yieldRequested()` 开始返回 `maxTokens`，进行中的 wake 不被 abort，它们已收到的响应里的工具照常执行（`org.send` 入队），所有 wake 结束后以 `reason: 'maxTokens'` 停止。若某个 Runner 无视 yieldRequested，在上限之后同一 wake 又收到第二个响应，Runtime 会 abort 它。超出量以当时在途请求为限。

唤醒失败：Runner 返回 `error`（内置 LlmRunner 在重试耗尽后如此）时，Runtime 提交返回的部分历史，消息视为已消费；Runner 抛错时没有历史可提交，本次消息被放回队首，同一消息最多交还 3 次，第 3 次失败转为 dead letter。两种情况都发 `minion.error`、写 `lastError`、置为 `failed`：failed 成员不被调度，直到有人给它发新消息（任意 enqueue 都会解除）。系统通知发给最近的存活祖先，而不是固定发给 root。root 失败仍停止 runtime。

## 历史、usage 与取消协议

每次 wake 复制 actor 历史和 drain 后的消息给 Runner。Runner 返回 `history` 时，只有 revision 未改变且 minion 未退休才提交；否则结果视为 stale。若无返回 history，runtime 追加消息为 user 摘要和可选 text assistant。`resetHistory` 增加 revision、清空历史和现有 inbox、只 abort 目标 minion 的当前 controller，并将带 lesson 的 system 来源消息排入其 inbox；当前返回的 stale history 被丢弃，下一 wake 的 `history` 为空、`messages` 中包含 lesson（内置 LlmRunner 会把它转换为带来源标记的 user history）。该协议支持快照恢复后的短教训重试。

取消是合作式的：Runtime 设置 `AbortSignal`，不会强行杀死不合作的 Runner；内置 LlmRunner、adapter 与 capability 应检查 signal。`askUser`/`complete` 会 abort 全部活跃 wakes；`resetHistory` 只 abort 目标 wake。askUser 记下被打断的成员，resume 时对其中没有待处理消息、未失败、未退役的成员各投递一条继续工作的系统消息。Runner 可返回已完成步骤的部分 history/usage；runtime 先处理 `model.complete` 事件的 usage，再仅在该 wake 没有 model usage 事件时采用 `RunnerResult.usage`，避免双算。按 minion 的 usage 保存在透明 state 中。

## 状态持久化与 telemetry

每次状态变化若提供 `persistState`，顺序写入包含：`rootId`、`status`、`minions`（含 history/status/contacts）、`turns`、全局 `usage`、`usageByMinion`、`pendingMessages`、`queuedMessages`（所有待投递消息的前 100 条，正文截到 300 字符）、`deadLetters`（同样预览加 reason）、`limits`、`budget`（tokenWarned/tokensExhausted）、`deadlockWakeups`、`output`、`question`、`reason`。持久化异常不会向 runner 抛出；发出 `runtime.persistence_error`，将 runtime 停止并 abort。

所有事件默认补 ISO `timestamp`（调用方提供的 timestamp 会保留）。核心事件包括 `runtime.start`/`runtime.complete`/`runtime.stop`、`minion.spawn`/`configure`/`retire`/`wake`/`turn`/`sleep`/`error`、`mailbox.connect`/`send`、`user.question`/`resume`、`history.reset`、`runtime.deadlock`、`budget.minions`、`budget.warning`、`budget.tokens`、`mailbox.dead_letter` 和 `runtime.persistence_error`。Runner 事件保留显式 `model`（请求时 alias），强制当前 minionId；usage 位于 `model.complete`，时长在 `durationMs`，附加计量在 `data`。Telemetry 异常被吞掉，不能破坏调度。

## 允许与拒绝的边界

允许：任意名称、模型别名、层级和组织形态；递归 delegation（只要每层转授子集）；不同 minion 并发；消息 metadata；可替换 Runner/Capability/Telemetry。拒绝：未注册/未持有能力、不可转授能力放大、未连接发送、无管理关系修改或裁撤、超过 lifetime minion 配额、空用户问题、退休目标操作、初始未知 contacts。turn/token/deadlock 到限时停止 runtime，concurrency 到限时就绪任务排队，不作为上述拒绝错误。

Core 不实现文件、shell、Git、HTTP、模型 SDK 或固定角色；这些通过 capability、Runner 和 adapter 注入。Abort 不是进程级强杀；shell/网络等外部副作用不能由 core 撤销。详见 [`tests/runtime.test.ts`](../../tests/runtime.test.ts) 中递归 delegation、非放大、连接、并发、死锁、clarification、预算、reset、动态配置和 alias attribution 场景；完整装配行为见 [`tests/composition.test.ts`](../../tests/composition.test.ts)。
