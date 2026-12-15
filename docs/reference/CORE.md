# Core Runtime 开发参考

本文以当前源码（`v0.1.0`）为准，描述无 provider SDK、文件系统或进程依赖的核心调度层。实现入口：[`src/core/runtime/index.ts`](../../src/core/runtime/index.ts)、[`src/core/capability/index.ts`](../../src/core/capability/index.ts)、[`src/core/mailbox/index.ts`](../../src/core/mailbox/index.ts)；边界类型见 [`src/core/types/index.ts`](../../src/core/types/index.ts)。核心行为由 [`tests/runtime.test.ts`](../../tests/runtime.test.ts)、[`tests/recovery.test.ts`](../../tests/recovery.test.ts) 与 [`tests/composition.test.ts`](../../tests/composition.test.ts) 覆盖。

## 边界类型

`JsonObject` 是 `Record<string, unknown>`。`CapabilityGrant` 为 `{name, delegable, deferred?}`；能力定义 `CapabilityDefinition` 为 `{name, description, parameters, readOnly?, bundle?}`，执行签名是 `execute(args, context): Promise<unknown>`。`Message` 含 `id/from/to/content/timestamp` 和可选 `metadata`。`Usage` 含 `inputTokens/outputTokens/totalTokens` 及可选 `cachedInputTokens`/`reasoningTokens`。`ChatMessage` 支持 `content: string | null`、可选结构化多模态部件 `contentParts?: ChatContentPart[]` 与可选 `reasoningContent`。

`MinionSpec` 必须有非空 `name`、字符串 `instructions`、非空 `model`、已注册能力的 `capabilities`；可选 `brief`（团队公共航令/接口契约）、`writablePaths`（相对 POSIX 路径/glob 与 `!` 排除项）、`manager`（ID 或唯一存活名）、`contacts`、`start`（`'now' | 'standby'`）、`waitFor`、`waitMode`（`'all' | 'any'`）、`initialMessage`、`metadata`。运行时扩展为 `Minion`：增加 `id`、可选 `parentId`、字符串 `status`（`idle`/`queued`/`running`/`waiting`/`failed`/`retired`）、`history: ChatMessage[]`，以及 runtime 维护的可选 `note`（最近一次 wake 的最后回复，截到 240 字符）和 `lastError`（最近一次失败，下次成功 wake 清除）。不会从角色名称推导权限或流程。

`AcceptanceGate` 定义客观验收门禁：`requiredFiles?`、`forbiddenPatterns?`、`protectedPaths?`、`protectedDigests?`、`command?`。

`RunnerContext` 暴露只读 `minion`、本轮 `messages`、历史 `history`、当前能力定义、`workspace`、合作式 `AbortSignal`，以及：
- `invoke(name, args)`、`emit(event)`；
- `yieldRequested?()`：返回原因（如 `maxTokens`）时 Runner 不再发起新模型请求；
- `drainMessages?()`：唤醒内实时拉取新入队消息；
- `checkpoint?(history, text?, compact?)` 同步保存历史与可选压缩状态，`null` 清除旧状态，省略则沿用。`RunnerResult.compact` 遵循相同规则。详见 [Compact](../design/COMPACT.md)。
- `teamSummary?()`：存在其他存活成员时返回单行同伴态势摘要（含状态、`waiting:` 依赖目标、`user-contact` 用户联系端点标记、`contact` 连通标记（对方未持有 `send` 时为 `contact:no-send`；超过 12 人时优先展示正在等待自己的人及联系人）、`scope:` 可写领地及已改 `files:`）；
- `awaitedBy?()`：返回正在通过 `waitFor` / `wait` 等待当前成员完工的下游队友列表（用于消除冗余 `send` 误唤醒）；
- `capacityStatus?()`：仅向当前可建队的成员提供全队并发占用（含自己）、有限的剩余创建和唤醒配额，以及预警前加权 Token 消耗区间（每 25% 一档）。不预留配额、不触发预警；`LlmRunner` 在每次唤醒时仅首次和内容变化时追加到消息尾部；
- `budgetStatus?()`：跨过 `warnTokens` 后返回实时剩余 Token 提示（接近上限时按近期消耗提示可能是最后一次请求，而非承诺必停；未超预警线前返回 `undefined`）；
- `availableModels?`、`modelHints?`、`deferredBundles?`、`availableSkills?`、`acceptanceGate?`。

`RunnerResult` 可返回 `text`、完整 `history`、`usage`、`error`（本次 wake 失败，但返回的 history/usage 有效）以及可选 `yieldReason`（如 `'stalled'` / `'error_loop'` / `'max_steps'`）。`RuntimeResult` 为 `{status: 'completed'|'waiting'|'stopped', output?, question?, reason?, turns, usage}`。

## Runtime 构造与生命周期

```ts
new Runtime({
  workspace: string,
  runner: Runner,
  capabilities: Capability[],
  telemetry?: Telemetry,
  limits?: RuntimeLimits,
  validModels?: string[],
  modelHints?: Record<string, string>,
  availableSkills?: Array<{ name: string; description: string }>,
  touchedFiles?: (minionId: string) => string[],
  persistState?: (state: JsonObject) => void | Promise<void>,
})
```

`Runtime` 实现 `RuntimePort`（另提供宿主级 `getLimits()` 与交互轮次间热更新 `updateConfig({ defaultModel?, validModels?, modelHints?, availableSkills?, limits? })`）：`rootId`、`list()`、`get(id)`、`spawn(actorId, spec, options?)`、`spawnTeam(actorId, specs, options?)`、`configure(actorId, targetId, patch, options?)`、`retire(actorId, targetId, options?) → RetireResult`、`connect(actorId, leftId, rightId)`、`send(fromId, toId, content, metadata?, options?)`、`sendFromUser(content, targetId?)`、`wait(actorId, minionIds?, mode?)`、`getGate()`、`setGate(actorId, gate)`、`askUser(actorId, question)`、`complete(actorId, output)`、`resetHistory(actorId, targetId, lesson)`、`activateCapabilities(actorId, selector)`。

只能 `start(spec)` 一次。它验证 spec（含可选 `validModels` 校验）、展开 `bundle:<name>` 授权，创建唯一初始 minion（没有 `parentId`），发出带 `{goal, limits}` 的 `runtime.start` 与根成员的 `minion.spawn`（`parentId: null`，含 `name`/`capabilities`/`instructionsPreview`），并投递一条 `user` 初始消息：`initialMessage` 或 `Begin the task described in your instructions.`。根与子使用同一种 Minion 类型和运行机制，可各自选择不同模型；差异仅来自根的初始状态。初始 spec 不能带 contacts，因为此时没有已知端点。

`run()` 必须在 `start()` 后调用；无并行调用时创建一个 single-flight drive Promise，重复调用返回同一个 Promise。drive 只在有消息时唤醒 minion；一次 wake 结束后进入 `idle`，不会轮询空转。`resume(content)` 只接受 `waiting` 状态，发出带 `{answer, resumedPeers}` 的 `user.resume`，将答案投递给发起 `askUser` 的 minion 并重新调用 `run()`；不是固定发给 root。`sendFromUser(content, targetId = rootId)` 允许在运行中向存活成员（默认初始成员）非打断式注入一条 `user` 消息：若目标休眠则立即唤醒，若目标正在执行则在其当前 step 完成后经 `drainMessages()` 无损合入上下文，不中止在途请求、不破坏 KV 前缀缓存。用户消息在投递前为收件人与 `"user"` 建立幂等双向联系人连接并发出 `mailbox.connect`；收件人的当前 runner 上下文及后续 snapshot/hydrate 均保留回信路径。此规则也适用于 `continueRun`，仅连接实际收件人，不授予工具权限。`stop(reason?)` 设置 stopped、记录 reason，并对活跃 controller 发 abort。

### 跨进程断点恢复与活体组织多轮续写

`Runtime.hydrate(state, options)` 从持久化的 `state.json` 恢复完整组织（含成员历史、连接关系、`waitStates`、`acceptanceGate`、`askingActor` 及历史 `touchedByMinion`），配合 `runtime.continueRun(input?, options?)` 支持三种场景：
- **`waiting` 恢复**：将用户答复送回原 `askingActor`（保持其余等待拓扑不被提前误唤醒）；
- **`stopped` 续跑**：支持通过 `options.maxTokens` 提高预算后继续推进；
- **`completed` 多轮续写**：面向新一轮用户目标开启本轮独立的 `maxTokens`/`maxTurns` 预算窗口、重置 `acceptanceGate`，同时保留存活成员热上下文与 `touchedByMinion` 文件归属。

`continueRun` 与宿主 `CliRuntimeBridge.continueRun` 的 options/overrides 接受可选 `targetId`：在 `completed` / `stopped` 时，用户消息只投递给指定存活成员（也可显式指定根成员），其余休眠成员不会因此被唤醒；已有排队工作仍按原调度规则执行。省略 `targetId` 时保留回原答复者、否则回根成员的默认行为。目标沿用成员 ID / 唯一存活名称解析，未知或退役目标在修改预算和运行状态前报错；尚未启动组织时宿主拒绝指定目标。`waiting` 是原 `askUser` 的全局提问暂停，显式定向消息会报错，需先通过 `resume` / `replyQuestion` 或不带目标的 `continueRun` 回答原提问。

## 信箱、连接、等待拓扑与并发

`Mailboxes` 为每个 minion（以及外部保留端点 `USER_CONTACT_ID = 'user'`）保存 FIFO 队列和双向连接集合。组织操作中的成员引用均支持按 ID 或唯一存活 `name` 解析（未知成员报错自动附带当前存活成员名单）。`start()` 启动时自动连通根成员与 `"user"`；`connect` 与 `contacts: ["user"]` 可将 `"user"` 转授给任意成员；`send` 只有发送者持有 `send` 且两端已连接才成功（未连通报错附带自身 `contacts`；向 `"user"` 发信发出 `user.message` 且不强行取消进行中队友；全员归于 `idle` 且至少发过一条 `"user"` 消息时自然收敛完成）。收到本轮执行中的消息只入队，绝不重入同一 minion；wake 结束后下一轮消费。新增消息会唤醒 drive，使其他 minion 在并发槽空闲时立即运行。

`maxConcurrent` 默认 4；每个 minion 最多一个 active Promise。预留并发槽后、取信前复核可调度状态；同批成员若已被改为等待则保留邮件、退回预占的 turn。取消等待且邮箱有消息时立即通知调度器使用空闲槽。`maxTurns` 默认 `0`（不限制；设为正整数时在启动新 wake 前检查，已启动的 wake 会完成）。

- **建队、默认小队互通与待命**：`spawn` 默认连接 `manager`（缺省为操作方，决定 `parentId` 与失败通知路由）与子成员，并连接 `spec.contacts` 与存活 `waitFor` 依赖目标；`start: 'standby'` 保持 `idle` 0-Token 待命直至收到消息。`spawnTeam(actorId, specs, { stepBack?, linkPeers?, brief?, gate?, onCreated? })` 原子创建整支团队，默认将同批小队成员两两双向建联（`linkPeers` 默认为 `true`，传 `false` 仅连上级、`contacts` 与 `waitFor`），可选将公共航令 `brief` 注入每位成员，支持批内成员任意顺序前向引用 `contacts`/`manager`/`waitFor`；`stepBack: true` 让调用方跳过尾随模型步立即休眠并释放并发槽位。
- **聚合等待、点对点返工与竞速**：`wait(minionIds?, mode?)` 与 `MinionSpec.waitFor` / `waitMode` 将等待者置为显式 `waiting` 状态（修复多级递归等待时上级误唤醒）。`mode: 'all'`（默认）待全部目标汇报或结束后一次性带汇总回复与 `touchedFiles` 唤醒（一次性无 `send` 叶子自动透传末轮回复，上限 1500 字）；下游整合/验收成员发现问题可直接向已连通的上游负责人 `send` 发起返工并在同轮调用 `wait([peer])` 0-Token 休眠等待重修完成；`mode: 'any'` 首个目标落定即唤醒并附 `[Still active: ...]`，便于渐进整合或配合 `retire` 取消慢分支。
- **预载登记**：`SpawnOptions` 和继承它的 `SpawnTeamOptions` 支持宿主内部 `onCreated(id, index)`。所有校验通过后、发送首次消息前按输入次序同步登记，单人成员索引为 0。此回调只登记已经准备的状态，不做 I/O、不得抛错。不能在等待持久化的 `spawn` / `spawnTeam` 返回后才登记，因为成员可能已唤醒。
- **按接收人结算**：每个成员只保留最新一轮文本回复及其接收人集合。同轮已收过该成员直接消息的接收人、已收到聚合回复的等待者和通过 `wait` 取走闲置成员回复的调用者，均不再重复领取该轮闲置回复；其他调用者仍能读取。新一轮替换回复，`resetHistory` 清除。快照 `lastReplies[id].recipients` 保存非空接收人集合；旧快照仅有 `delivered` 时保守沿用全局已读状态。
- **等待环**：`spawnTeam`、`wait` 和 `configure` 共用等待图检查。沿反向依赖传播可结束状态，`all` 要求所有分支可结束，`any` 只需一条独立出口。封闭环在创建成员或修改门禁、等待状态之前拒绝。解析引用后，等待图校验耗时和空间均为 O(成员数 + 依赖边数)。管理关系仍禁止成环。
- **热重配**：`configure(..., { contacts })` 替换可选双向边，保留直属上下级及任一端仍在依赖另一端的已有连接。重设 `waitFor` 自动连通新目标，按新一轮等待处理（默认 `all`）；已退役目标立即算作落定，提前完工的 `idle` 目标由 `reconcileIdleWaiters` 在调度空闲时结算。`waitFor: []` 取消等待，不丢弃邮箱内容。
- **原地切换**：只传 `waitMode` 不重建等待，保留已收消息、已落定目标及未完成依赖，不重发启动消息。切为 `any` 且已有目标汇报或落定时立即结算；切为 `all` 需通过等待环检查。无活跃等待时单独传 `waitMode` 报错。

## 组织能力、延迟包与验收门禁

能力注册由 `CapabilityRegistry` 完成：注册名必须非空且唯一，支持可选 `aliases` 做向后兼容的旧名归一（绝不发送给模型）；grant 必须引用已注册能力（或 `"bundle:<name>"` 自动展开）、名称不能重复、`delegable` 必须为 boolean、`deferred` 可选。标记 `deferred: true` 的能力已由成员持有且可转授，但在调用 `activateCapabilities`（`activate_tools`）前不进入其工具 schema。`invoke` 每次重新检查当前 actor 的 grant，因此能力被 configure 收回后下一次调用立即拒绝并列出当前持有工具。

`spawn` / `spawnTeam` 要求 actor 持有相应能力，并要求子 spec 的每一项 grant 都由 actor 以 `delegable: true` 持有；不可转授或未注册能力会拒绝，不能通过把自身 `delegable` 改写为 true 放大权限。`configure` 同理（若 `patch.capabilities` 存在，按新集合检查），且只能操作自己或祖先链上的后代。`retire` 要求 `retire`，只能操作自己或自己管理的后代；默认只裁撤目标本人，传 `{ recursive: true }` 时一并递归裁撤其所有存活后代（含跨已退役中间节点的后代），状态改为 `retired`，abort 活跃执行，删除 mailbox 和连接，返回汇总的 `undelivered`、`inProgress` 与 `retiredIds` 并记为 dead letter。根被裁撤会停止 runtime。退休 minion 不会被复活，但仍保留在 `list()` 和 `get(id)` 中。

`setGate(actorId, gate)` 仅允许持有可转授 `org.complete` 的管理者设置或清除 `AcceptanceGate`（非可转授叶节点无法清除门禁；二级管理者设置的门禁与根管理者门禁按拥有者合并叠加，二级管理者传 `null` 仅清除自身子门禁而不覆盖根门禁）。`connect` 需要 `connect`；`send` 需要 `send`；`RuntimePort` 上的 `askUser`、`complete`、`resetHistory` 分别检查 `org.ask_user`、`org.complete`、`restore`（均支持对应旧名/新名解析）。管理边界是祖先链，不是名称或固定角色。直接调用 RuntimePort 也经过同样授权，不存在 root 隐式万能旁路。

## 预算、KV 缓存加权、死锁与停止

默认限制定义在 runtime 源码（规模与成本类配额默认 `0` 表示不限制，测试或控费场景可显式配置正整数）：

| 限制 | 默认值 | 触发时机 |
|---|---:|---|
| `maxMinions` | 0（不限） | `> 0` 时限制 lifetime 创建总数（root 计入）；退休后再创建仍消耗额度 |
| `maxConcurrent` | 4 | 同时 active wake 上限（须 `>= 1`）；额外就绪消息留在队列，不拒绝 minion |
| `maxTurns` | 0（不限） | `> 0` 时在启动新 wake 前检查；额度耗尽时停止 runtime，不抛预算异常 |
| `maxTokens` | 0（不限） | `> 0` 时全局加权预算达到后进入收尾：不启动新 wake、新模型请求或 spawn，进行中的步骤做完后停止 |
| `warnTokens` | maxTokens>0 时 floor(maxTokens×0.8)，否则 0 | `> 0` 首次达到时发一次收尾提醒并启用 wire 尾部实时剩额提示；0 关闭 |
| `maxDeadlockWakeups` | 1 | 全员 idle、无待投递消息且未完成时，最多额外唤醒 root 次数 |

所有限制必须为整数；`maxConcurrent` 至少为 1，其余各项均可为 `0`（不限制 / 关闭）。

- **KV Prefix Cache 加权预算**：账本 `usage.totalTokens` 保持 100% 原始精确统计；而 `warnTokens` / `maxTokens` 预算折算时，将服务商报告的 `cachedInputTokens` 按 `0.2x` 权重计入（未缓存输入与输出按 `1.0x` 计），避免多轮活体组织在热上下文缓存重放时被过早触发硬停。
- **退居二线预警路由**：达到 `warnTokens` 时，若初始成员已将 `"user"` 联系权（或程序级 `org.complete`）下放并休眠，预警直达活跃/等待中的用户回复负责人而不误唤醒初始成员；若初始成员正在 `wait` 等待子成员，预警先直达运行中子成员并排队待其落定后一并送达。
- **预算与死锁停止**：超过 lifetime minion 配额时 spawn 抛出并发出 `budget.minions`。turn/token/deadlock 限额触发时停止 runtime（不作为 spawn/send 错误抛出）。无可调度消息且未完成时，drive 先投递系统 deadlock 消息给 root，消息附带非根、未退役成员（最多 20 个）的状态、排队数和最后回复或错误；额度用尽后以 `reason: 'deadlock'` 停止。`maxTokens` 是软边界：达到后发 `budget.tokens`，`yieldRequested()` 返回 `maxTokens`，进行中的 wake 不被 abort，已收到响应里的工具照常执行，所有 wake 结束后以 `reason: 'maxTokens'` 停止。超出量以当时在途请求为限。

唤醒失败与停滞让出：Runner 返回 `error`（内置 LlmRunner 在重试耗尽后如此）或非根成员因 `yieldReason: 'stalled' | 'error_loop'` 被迫停步时，Runtime 提交返回的部分历史，把成员置为 `failed` 并通知最近的存活上级（不提前误唤醒无关下游 `waitFor` 交付成员）；若设置了 `maxSteps > 0` 且成员返回 `yieldReason: 'max_steps'`，下游 `waitFor` / `wait` 结算消息会显式附带 `[incomplete wake: paused at max_steps ...]` 标记。Runner 抛错时没有历史可提交，本次消息被放回队首，同一消息最多交还 3 次，第 3 次失败转为 dead letter。root 失败仍停止 runtime。

## 历史、usage 与取消协议

每次 wake 复制 actor 历史和 drain 后的消息给 Runner。Runner 返回 `history` 时，只有 revision 未改变且 minion 未退休才提交；否则结果视为 stale。若无返回 history，runtime 追加消息为 user 摘要和可选 text assistant。`resetHistory` 增加 revision、清空历史和现有 inbox、只 abort 目标 minion 的当前 controller，并将带 lesson 的 system 来源消息排入其 inbox；当前返回的 stale history 被丢弃，下一 wake 的 `history` 为空、`messages` 中包含 lesson。该协议支持快照恢复后的短教训重试。

取消是合作式的：Runtime 设置 `AbortSignal`，不会强行杀死不合作的 Runner；内置 LlmRunner、adapter 与 capability 应检查 signal。`askUser`/`complete` 会 abort 全部活跃 wakes；`askUser` 保持 `askingActor` 为 `waiting` 状态，并记下被打断的成员，resume 时对其中没有待处理消息、未失败、未退役的成员各投递一条继续工作的系统消息。`resetHistory` 只 abort 目标 wake。Runner 可返回已完成步骤的部分 history/usage；runtime 先处理 `model.complete` / `model.error` 事件的 usage，再仅在该 wake 没有 model usage 事件时采用 `RunnerResult.usage`，避免双算。按 minion 的 usage 保存在透明 state 中。

## 状态持久化与 telemetry

每次状态变化若提供 `persistState`，顺序写入包含：`goal`、`rootId`、`status`、`minions`（含 history/status/contacts/writablePaths）、`waitStates`、`acceptanceGate`、`touchedByMinion`、`turns`、全局 `usage`、`usageByMinion`、`pendingMessages`、`queuedMessages`（前 100 条预览，正文截到 300 字符）、`deadLetters`、`limits`、`budget`（tokenWarned/tokensExhausted/budgetTokens）、`deadlockWakeups`、`lastUserResponder`、`userMessages`、`output`、`question`、`askingActor`、`interrupted`、`reason`。持久化异常不会向 runner 抛出；发出 `runtime.persistence_error`，将 runtime 停止并 abort。

所有事件默认补 ISO `timestamp`（调用方提供的 timestamp 会保留）。核心事件包括 `runtime.start`/`runtime.complete`/`runtime.stop`/`runtime.resume`、`minion.spawn`（含根成员）/ `configure` / `wait` / `wait.settled` / `retire` / `wake` / `turn` / `sleep` / `error`、`mailbox.connect`/`send`、`user.message`、`user.question`（含 `interrupted`）/ `user.resume`（含 `answer`/`resumedPeers`）、`history.reset`、`runtime.deadlock`、`budget.minions`/`warning`/`tokens`（每次模型计费后同步 `used`/`warnTokens`/`maxTokens`/`rawTotalTokens`/`exhausted`）、`mailbox.dead_letter` 和 `runtime.persistence_error`。Runner 事件保留显式 `model`（请求时 alias），强制当前 minionId；usage 位于 `model.complete`，时长在 `durationMs`，附加计量在 `data`。Telemetry 异常被吞掉，不能破坏调度。

## 允许与拒绝的边界

允许：任意名称、用户自定义模型别名、层级和组织形态；递归 delegation（只要每层转授子集）；不同 minion 并发；延迟能力包；`writablePaths` 写边界与 `AcceptanceGate` 验收门禁；消息 metadata；可替换 Runner/Capability/Telemetry。拒绝：未注册/未持有能力、不可转授能力放大、未配置模型别名（提供 `validModels` 时）、未连接发送、无管理关系修改或裁撤、超过 lifetime minion 配额、空用户问题、退休目标操作、初始未知 contacts。turn/token/deadlock 到限时停止 runtime，concurrency 到限时就绪任务排队，不作为上述拒绝错误。

Core 不实现文件、shell、Git、HTTP、模型 SDK 或固定角色；这些通过 capability、Runner 和 adapter 注入。Abort 不是进程级强杀；shell/网络等外部副作用不能由 core 撤销。详见 [`tests/runtime.test.ts`](../../tests/runtime.test.ts)、[`tests/recovery.test.ts`](../../tests/recovery.test.ts) 与 [`tests/composition.test.ts`](../../tests/composition.test.ts)。
