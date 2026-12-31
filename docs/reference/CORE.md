# Core Runtime 参考

纯内存核心调度层（无模型 SDK、文件系统、子进程或 Git 导入）。公开入口：[`Runtime`](../../src/core/runtime/index.ts)、[`CapabilityRegistry`](../../src/core/capability/index.ts)、[`Mailboxes`](../../src/core/mailbox/index.ts)。`Runtime` 入口仅重导出，实现在 [`runtime/runtime.ts`](../../src/core/runtime/runtime.ts)，内部协作状态不对调用方开放。

端口与类型统一从 [`src/core/types/index.ts`](../../src/core/types/index.ts) 导入；其内部按职责组织，跨模块不直接引用这些实现文件：

| 文件 | 职责 |
| :--- | :--- |
| [`common.ts`](../../src/core/types/common.ts) | JSON、附件与 `attachmentPlaceholder`、消息与聊天历史、压缩状态、用量 |
| [`minion.ts`](../../src/core/types/minion.ts) | 成员规格与实体、等待模式、验收门禁 |
| [`capability.ts`](../../src/core/types/capability.ts) | 能力定义、授权、执行上下文 |
| [`runner.ts`](../../src/core/types/runner.ts) | wake 与手动压缩的 Runner 端口 |
| [`runtime.ts`](../../src/core/types/runtime.ts) | 运行时端口、选项、事件、配额与结果、快照端口 |
| [`model.ts`](../../src/core/types/model.ts) | 模型配置、请求、响应、适配器端口 |

---

## 1. 核心机制

- **统一成员模型**：所有成员均为同一种 `Minion` 实体（状态：`idle`/`queued`/`running`/`waiting`/`failed`/`retired`），不按名称赋予特权。成员等待依赖与运行整体等待用户答复（`phase: 'waiting'`）是两种不同的等待。
- **宿主与能力端口**：宿主 `list()` / `get(id)` 默认返回含历史的独立副本，`{ includeHistory: false }` 跳过历史与压缩状态。能力通过[绑定本轮调用者的端口](../../src/core/runtime/capability-port.ts)操作，不能代其他成员调用或使用宿主 `sendFromUser`；成员查询只返回元数据（`history: []`，无 `compact`），原始 `lastError` 只对本人和直属管理者可见。
- **`Runtime` 生命周期**：成员表、邮箱和恢复状态不属于调用方接口。
  - `start(spec, options?)`：仅可调一次；验证 `spec`（含可选 `validModels`）、展开 `bundle:<name>`、创建无上级的 `root`（`minion.spawn` 事件中 `parentId: null`）、连通 `"user"` 并投递 `initialMessage`（或默认开场消息；`options.attachments` 可附带惰性 `AttachmentRef[]` 元数据信封，绝不存储或传输 base64）。
  - `run()`：single-flight 驱动循环；调度有待处理消息或 `forceWake` 标记的成员，同一成员不重入；等待未结算时普通来信只排队。有信的就绪成员按队首消息时间排序，同毫秒按 `message-N` 的数字序号先后调度。
  - `sendFromUser(content, target?, attachments?)`：运行中非打断注入 `user` 消息，`target` 可为单个成员（默认 `root`，返回 `Message`）或非空成员数组（返回 `Message[]`）。先校验全部收件人、按解析后的 ID 保序去重，再分别投递、复制附件引用，幂等建立 `"user"` 回信联系（不授工具权）。
  - `askUser(actorId, question)` 是宿主兼容接口，只有额外注册并授权 `org.ask_user` 时才能暂停运行等待用户答复，支持合并多个提问。内置组织工具不提供该能力，`send` 给 `user` 不暂停运行。`resume(content, attachments?)` 将答复投递给原提问方；`beginResume(content, attachments?, resumedFrom?)` 返回含 `completion` 的受理结果。受理前校验剩余预算，无附件时拒绝空白答复。直接调用 `beginResume` 成功时发 `user.resume`，传入非空 `resumedFrom` 时还会先发 `runtime.resume`。
  - `complete(actorId, output)` 为宿主兼容的程序级完成接口（须额外注册并授权 `org.complete`），`stop(reason?)` 通过 `AbortSignal` 合作式停止；两者均不是成员正常 `sleep`。
  - 宿主释放会话时，`cancelCompactions(reason)` 取消并等待独立的手动压缩，不改变运行阶段或待答问题；`flushPersistence()` 等待已排队的快照（含写入期间合并的变更）完成，不替代宿主的事件账本刷新。
  - `Runtime.hydrate(state, options)` + `continueRun(input?, options?)`：从 `state.json` 恢复组织，支持 `waiting` 答复、`stopped` 提预算续跑及 `completed` 多轮续写。需立即确认受理的宿主使用 `beginContinuation`，提交失败直接拒绝，受理后通过返回的 `completion` 等待结果。
    - 新指令（含仅传 `options.attachments` 的指令）清空本轮 `userMessages` 与输出预览。默认投递给根成员，`targetId` 或互斥的 `targetIds` 可定向单人或多人，校验和去重同 `sendFromUser`。首位收件人对应一对 `runtime.start` / `runtime.resume`，每人一条 `mailbox.send`。
    - 显式指定收件人且 `onlyTarget: true` 时，挂起指定集合外有残留队列或 `forceWake` 的成员。`waiting` 仅接受非定向答复，`beginContinuation` 发 `runtime.resume` 后转交 `beginResume`，不是新指令。`completed` 续写重置本轮用量、wake 计数（`turns`）和验收门禁；其余续跑保留已用预算，先校验 `maxTokens`、`maxTurns` 与 `warnTokens` 再应用。
  - **[单成员控制](../../src/core/runtime/member-controls.ts)**：
    - `stopMinion(targetRef, reason?)` 只合作式暂停指定成员，发 `minion.stopped`，不清除等待进度。系统控制信不越过用户暂停。
    - `retryMinion(targetRef)` 对可重试的成员清理损坏尾部并请求原地唤醒（`forceWake`），不注入伪造用户消息；等待用户答复、依赖未满足、正在执行或压缩、预算耗尽时拒绝。`beginRetryMinion(targetRef)` 将受理与完成分开，先返回 `{ minionId, completion }`。从 `stopped` 或 `completed` 重试时保留已有等待者；前者沿用本轮 `output` 和 `userMessages`，后者清空这两项。
    - `compactMinion(targetRef, { resumeAfter? })` 用法见 [Compact](../design/COMPACT.md)；停止、退役和重置历史会取消正在进行的压缩，`revision` 校验防止过期结果覆盖新状态。
  - **[模型与技能目录](../../src/core/runtime/catalog.ts)**：Runner 每次读取 `availableModels`、`modelHints` 和 `availableSkills` 都拿到当前配置的独立副本（含各技能条目）；`updateConfig` 的修改在下次读取时可见。
  - **模型方案切换和恢复**：`updateConfig` 传入非空 `defaultModel` 时和 `hydrate` 恢复时，活成员优先保留完全匹配的别名，其次采用 `validModels` 中首个忽略大小写的匹配项；退役成员保留历史模型。热切换时，未匹配项改用传入的 `defaultModel`；若无别名列表，只切换 `root`（`syncAllModels: true` 时切换全部活成员）。模型发生变化的成员各发一条 `minion.configured`。恢复时，只有 `defaultModel` 在别名列表内才用它替换失效别名，否则保留原值。

---

## 2. 授权、邮箱与等待拓扑

- **成员的默认能力**由 `CapabilityRegistry.memberGrants` 统一处理。`MinionSpec.capabilities` 可省略，`Minion.capabilities` 始终是数组。创建成员、替换授权和 `hydrate` 恢复旧档时，注册表先展开别名与能力包，再补齐或启用已注册的内置 `sleep`（`builtinSleep: true`），以及宿主以 `RuntimeOptions.defaultSend` 启用的内置 `send`（`builtinSend: true`）。默认补入的授权不可转授。显式 `delegable: true` 仍按转授规则校验，已有标记在恢复时保留。仅有同名工具或别名的宿主不会获得默认授权。调用仍经 `context.invoke` 和注册表鉴权。
- **授权校验（`CapabilityRegistry`）**：宿主的 `spawn` 和 `spawnTeam` 共享 `hire` 授权与原子建队实现。`configure` 要求同名能力，每项新增或变更的授权（含 `delegable`、`deferred` 标记）都必须自身持有并 `delegable: true`；保留目标已有的相同授权或 `"user"` 联系不构成再次转授；`deferred: true` 在 `activateCapabilities`（`activate_tools`）前不进入模型 Schema。`configure`/`retire` 仅限操作自身或后代；新增 `"user"` 联系须自身已连通 `"user"`。
- **旧存档**：`hydrate` 将旧 `spawn`、`spawn_team`（含 `org.` 和 `org__` 前缀）授权归并到内置 `hire`，按注册表规则去重并保留授权标记。已移除的 `connect` 授权不会变成权限更大的 `configure`，原有双向联系照常恢复。
- **`"user"` 联系端点**：`Mailboxes` 为成员与保留端点 `USER_CONTACT_ID = "user"` 维护双向联系。`RunnerContext.userIsContact` 实时反映该连接，独立于 `send` 授权。普通消息按 FIFO 入箱；`Message.attachments?: AttachmentRef[]` 只传元数据引用，收件模型可按需调用 `read` 查看附件，外部 IO 经 `AttachmentResolver` 注入。用户或成员仅发送附件、正文为空白时，`attachmentPlaceholder` 对全图片沿用 `[Attached image]`，含文本则用 `[Attachments]`。向 `"user"` 发 `send` 会发出 `mailbox.send(to: 'user')` 与兼容的 `user.message`，不打断队友或结束发送者的 wake。宿主 `getUserMessages()` 返回本轮发给用户的消息副本。输出预览取最近一次显式发给用户的内容，不据此认定团队已完成。
- **原子建队与等待图**：`spawnTeam` 默认批内两两连通（`linkPeers: true`）并自动连通 `waitFor` 目标，支持任意顺序前向引用与 `stepBack: true` 建队后立即让出（不结算正常 `sleep`）。等待图检验拒绝封闭环，允许有独立出口的 `waitMode: "any"`。
  - 内部同步注册钩子 `onCreated` 在首次投递前执行。如钩子抛错，本批成员、邮箱连接和用量记录一起撤销，不改原门禁、不发布建队事件，已分配的 ID 在本实例中不再复用。钩子自身产生的外部副作用不在回滚范围内。
- **[wake 生命周期](../../src/core/runtime/executor.ts)**：每个成员的 `wakeId` 递增。`running` 期间的来信不抢断请求或工具，Runner 在下一次请求前通过 `drainMessages` 纳入。经授权的显式 `sleep()` 正常结束本轮，发 `minion.sleep`（`normal: true`, `wakeId`）；其余结束发 `minion.wake.end`（`normal: false`, `wakeId`, `reason`）。普通模型文本只保留为成员历史，不自动发送或拼入等待摘要。
- **[等待进度](../../src/core/runtime/wait.ts)**：`wait` 建边时针对有工作的目标记录预期 wake ID；已失败或有未完成工作的目标不能按空闲处理。若条件已满足（例如 `any` 有空闲目标），返回 `waiting: false`，不让出本轮。实际进入等待后，用户与队友来信都只排队。每个目标以 `lastSleepWakeId >= waitWakeIds[id]` 结算一次；`all` 要求全部满足，`any` 只需一个。即使目标紧接着再次排队或运行，也不会撤销之前的结算。`configure` 仅改 `waitMode` 时保留活跃等待进度；切为 `any` 时，已有目标在本次等待内正常 sleep 即可结算，不把建边时空闲的目标当作新的 sleep 凭证。重设 `waitFor` 则重新建边。
- **等待进度通知**：活跃 `all` 等待部分完成时，`minion.wait` 更新 `pending` 并保留完整 `targets`；条件满足后发 `wait.settled`。系统信列出满足条件的成员和剩余目标（每组最多 12 个，完整 ID 见 `settledBy`、`stillActive`），不传递普通回复。若建边时目标正在运行，且等待者当时发给它的最后一封排队信在该目标满足等待的 sleep 时仍未领取，系统信会注明，事件及信件元数据以 `unclaimedBy` 记录对应目标 ID。该提示只描述当时的队列，不改变结算时机；没有提示不等于任务已处理。
- **故障与等待**：成员失败时，若直属管理者正直接或间接等待它，系统通知会中断该等待；先失败再建边也会检查。其他下游继续等待。被中断的等待转存 `suspendedWait`，不阻塞管理者处理故障，仍按原凭证记录进度并自动结算。显式 `wait` 或重新配置 `waitFor` 可替换该记录；用户暂停期间控制信只入队。
- **裁撤与等待**：裁撤不会撤销先前已完成的凭证。裁撤未完成目标时移除对应边并发 `wait.failed`，不伪造正常完成；剩余依赖继续有效。若 `any` 失去最后的独立出口形成封闭环，则挂起该等待并发控制信。
- **验收门禁（`AcceptanceGate`）**：`setGate` 要求 `hire` 能力，且调用者须为 `root` 或同时持有 `"user"` 联系权与可转授 `send` 的主管。各拥有者规则合并叠加，传 `null` 仅清自身规则。`write` / `edit` 强制执行 `protectedPaths`（见 [WORKSPACE_SNAPSHOTS.md](WORKSPACE_SNAPSHOTS.md)）；`Runtime.complete` 本身不再运行 `requiredFiles`/`forbiddenPatterns`/`command` 检查。

---

## 3. 配额、KV 加权预算与恢复

| `RuntimeLimits` | 默认值 | 说明 |
| :--- | ---: | :--- |
| `maxMinions` | `0` | `> 0` 时限制 lifetime 创建总数（含 `root`，退役不退额度） |
| `maxConcurrent` | `5` | 控制并发（须 `>= 1`）。`concurrencyScope` 默认 `wake`，限制同时执行的 wake 数；CLI 会话使用 `request`，由适配器限制并发请求 |
| `maxTurns` | `0` | `> 0` 时限制总 wake 次数 |
| `maxTokens` | `0` | `> 0` 时全局 KV 加权预算上限（软边界：做完当前步骤后停止） |
| `warnTokens` | `0`（设 `maxTokens` 时默认 `80%`） | 首次达到时发 `budget.warning`；仍在运行且未耗尽时向活跃或等待中的成员投递预算提醒，不唤醒空闲或暂停成员 |
| `maxDeadlockWakeups` | `1` | 存在未决工作且无人可调度时，尝试向 `root` 投递恢复提示的次数 |

- **运行中调整配额**：`updateConfig({ limits, ... })` 先校验整组配额再应用模型和配额变更；非法配额不改变模型、成员或上限。配额变更会触发快照更新并通知正在运行的调度器；`wake` 模式提高 `maxConcurrent` 后，已排队的成员无需等待新信或其他 wake 结束即可补位。已停止的运行仍需显式续跑。
- **KV 加权**：预算将云端命中 `cachedInputTokens` 按 `0.2x` 折算，未缓存输入与输出按 `1.0x`；账本 `usage.totalTokens` 保持原始精确值。
- **Handle-First AI 标识与活成员唯一约束**：内部主键（账本、`state.json`、`RunView`）保持不可变 `minion-N`；面向模型的提示词、收件箱消息头（`[From: <handle>]`）、`[Runtime status]` 队友列表、`wait` 结算与 CAS 冲突使用唯一句柄 `<handle>`（等待回执中已退役或长于 30 个字符的句柄改用 ID）（活成员名在 `hire`/`configure` 强制唯一，禁止 `"user"`/`"system"` 及 `minion-` 加纯数字的内部 ID 格式（大小写不敏感），普通名称在 `retired` 后释放；成员引用也接受 `minion-N`）。
- **管理者退役**：非递归退役后，提示和 `members` 的 `manager` 使用最近存活祖先的句柄，与失败通知的目标一致。原 `parentId`、默认 `wait` 的直属成员范围和错误详情访问权不变，不自动添加联系人。
- **三层错误分流（`RunnerResult.errorKind`）**：
  - `global_config`（`auth`/`quota`）：非根成员失败时通知直属管理者；有备用 alias 时列出备选模型，无备用时保留通知并停止运行。
  - `transient_infra`（`rate_limit`/`timeout`/`stream_idle`/`connection`/`upstream`）：裁剪原始 HTTP/堆栈噪声，按失败成员和 wake 通知，不跨成员合并同模型的故障。
  - `task_blocked`（`stalled`/`error_loop`/`context_length`/4xx）：定向精简上报直属 manager 并附 `Files touched`。`rosterText` 与 `members` 不向无关成员泄露其他暂停成员的原始 `lastError`。
- **失败与回退**：Runner 返回 `error` 或非根成员 `yieldReason: 'stalled' | 'error_loop'` 时提交部分历史、置 `failed` 并按上述三层分流处理（`root` 失败停止运行）。Runner 抛错或返回 `error` 时，只有已写入 checkpoint 或显式返回历史中的来信被确认。对未确认的来信（含根成员），按消息 ID 计数，前两次退到队首，第 3 次记 `mailbox.dead_letter`。合作式取消只回队，不消耗失败次数。`resetHistory` 递增 `revision`、清历史与邮箱并投递短 `lesson`，抵挡旧结果写回。`retire(..., { recursive: true })` 递归裁撤整棵子树并返回未投递/进行中消息。
- **调度结束**　活跃 wake 和手动压缩结束后，调度器检查预算、可调度工作与阻塞状态。正常排空时返回 `completed`，允许本轮没有用户消息。此状态仅表示本次调度结束，框架不判断业务是否交付，也不会为补发回复唤醒领队。用户主动暂停的成员保留邮箱和重试状态，与退役成员一样不阻塞排空。
- **阻塞与恢复**　失败、依赖等待（含 `suspendedWait`）、限步、停滞或无控制动作的 Runner 返回仍属于未决工作。无人可调度时，仅为此类阻塞尝试向 `root` 投递恢复提示，记录 `runtime.deadlock` 的 `unresolved` 原因。次数耗尽或 `root` 已退役、暂停或正在等待依赖时发 `stalled` 并停止。建边时拒绝封闭环仍发 `wait_cycle`。
- **[快照](../../src/core/runtime/snapshot.ts)与[恢复](../../src/core/runtime/hydrate.ts)**：`persistState` 按状态变更顺序写入恢复快照，持久化异常触发 `runtime.persistence_error` 并停止。恢复前检查 `rootId` 指向已有成员、成员 ID 非空且唯一、已指定的 `parentId` 存在且不成环；退役的上级仍是有效祖先。字段包括：
  - `defaultSend: true` 记录运行已启用默认 `send`。恢复时须同时具备该字段及宿主的 `defaultSend` 开关。缺少该字段的旧档沿用原授权，新建成员和替换授权时也不补入 `send`。
  - `mailboxes` 保存待处理消息。领取邮箱及 `drainMessages` 后，未被历史 checkpoint 的 `source.id` 确认的消息保存在 `claimedMessages`；确认后即移除，后续压缩不会使其重新出现。恢复时按消息 ID 去重，将未确认消息放回队首。`deliveryAttempts` 只保留待处理消息的失败次数，`deadLetters` 持久化裁剪预览。
  - `touchedByMinion` 按成员保存去重路径。`reportedFileIndices[发送者 ID][收件人 ID 或 user]` 保存已报告路径在同份快照中的下标（全部已报时为 `"all"`）。普通与草稿发送均在 `mailbox.send.touchedFiles` 按收件人报告完整增量，不改正文；广播只采样一次。`resetHistory` 清除该成员发出的报告进度。旧档的部分进度仍有效，无进度记录按未报告处理。
  - `wakeState` 保存 wake 序号、最近 sleep 凭证、`lastYieldReason` 与无信唤醒标志 `forceWake`；`waitStates` 保存目标、待满足集合、预期 wake ID、模式及暂停的等待；可选 `waitMailIds` 按目标保存建边时的排队信 ID，部分结算后只保留当时未领取的记录，缺失时不从恢复队列反推；`pausedMinions` 独立记录用户暂停。`minions[].retryable` 是供界面使用的即时判断，不替代重试时的运行时校验。旧 `lastReplies` 仅迁移可识别的 `yieldReason`，不恢复回复或摘要缓存。
  - 原 `running` 成员即使已 checkpoint，恢复时也不能被当作已正常完成。全局 `stop` 或 `maxTokens` 中断尚未完成或让出的 wake 时，如无待处理消息，`forceWake` 使该成员（包括非根成员）可在续跑时继续，不重放已确认来信。旧快照中已丢失的消息无法找回；外部副作用可能在崩溃后重做，不保证 exactly-once。`resetHistory` 丢弃旧的未确认消息。全量事件字段见 [TELEMETRY_TRACE.md](TELEMETRY_TRACE.md)。
