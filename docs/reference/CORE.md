# Core Runtime 参考

纯内存核心调度层（无模型 SDK、文件系统、子进程或 Git 导入）。实现：[`src/core/runtime/index.ts`](../../src/core/runtime/index.ts)（纯调度主循环与公共 Facade，内部拆为 `context` / `actor` / `team-ops` / `executor` / `wait-coordinator` / `member-controls` / `failure-routing` / `budget-routing` / `limits` / `gates` / `spec` / `waiting` / `hydrate` / `snapshot` / `wait-graph` / `team-summary` / `notices` 共 17 个零外部依赖子模块）、[`src/core/capability/index.ts`](../../src/core/capability/index.ts)、[`src/core/mailbox/index.ts`](../../src/core/mailbox/index.ts)，端口与类型见 [`src/core/types/index.ts`](../../src/core/types/index.ts)。

---

## 1. 核心机制

- **统一成员模型**：所有成员均为同一种 `Minion` 实体（状态：`idle`/`queued`/`running`/`waiting`/`failed`/`retired`），不按名称赋予特权。
- **成员快照**：`list()` 与 `get(id)` 默认返回含历史的独立副本。组织工具查询传 `{ includeHistory: false }`，跳过历史与压缩状态的深拷贝（`history` 为空数组，不含 `compact`），不改变运行与持久化数据。
- **`Runtime` 生命周期**：
  - `start(spec, options?)`：仅可调一次；验证 `spec`（含可选 `validModels`）、展开 `bundle:<name>`、创建 `root`（`parentId: null`）、连通 `"user"` 并投递 `initialMessage`（或默认开场消息；`options.attachments` 可附带惰性 `AttachmentRef[]` 元数据信封，绝不存储或传输 base64）。
  - `run()`：single-flight 驱动循环；仅在邮箱有消息时按 `maxConcurrent` 并发唤醒成员，同成员绝不重入，无消息即 `idle`。
  - `sendFromUser(content, target?, attachments?)`：运行中非打断注入 `user` 消息，`target` 可为单个成员（默认 `root`，返回 `Message`）或非空成员数组（返回 `Message[]`）。先校验全部收件人、按解析后的 ID 保序去重，再分别投递、复制附件引用，幂等建立 `"user"` 回信联系（不授工具权）。
  - `resume(content, attachments?)` / `askUser(actorId, question)`：程序级提问暂停（`phase: 'waiting'`），`resume` 将答复（及可选附件引用）投递给原提问方；支持多成员并发提问合并。
  - `complete(actorId, output)` / `stop(reason?)`：程序级完成或合作式 `AbortSignal` 停止。
  - `Runtime.hydrate(state, options)` + `continueRun(input?, options?)`：从 `state.json` 恢复完整组织（含等待目标/wake ID、历史兼容字段 `lastReplies`、`mailboxes`、`lastUserResponder`、`acceptanceGatesByOwner`、`askingActors`、`touchedByMinion` 与消息 `attachments` 引用），支持 `waiting` 答复、`stopped` 提预算续跑及 `completed` 多轮续写（`options.attachments` 支持附带图片引用）；`options.targetId` 或互斥的 `options.targetIds` 可定向单人或多人，校验和去重同上；一次续跑只发一对 `runtime.start` / `runtime.resume`（首位收件人），每人一条 `mailbox.send`。`options.onlyTarget: true` 挂起目标集合外有残留队列的成员；`waiting` 仅接受非定向答复。需在投递后立即应答的宿主用 `beginContinuation(input?, options?)`，提交失败直接拒绝，成功后通过返回的 `completion` 等待轮次结果。
  - **单成员精细控制**：`stopMinion(targetRef, reason?)` 仅合作式中止指定存活成员（置 `pausedByUser`/`suspended`，发 `minion.stopped`，不打断队友与全局运行）；`retryMinion(targetRef)` 对失败/暂停/截断成员清理损坏尾部并零污染原地重试（不向历史注入伪造用户消息，终态会话仅唤醒该成员）；`compactMinion(targetRef, { resumeAfter? })` 立即压缩空闲成员或标记运行中成员在下一步压缩（可选压缩后无缝续跑）；stop、retire 和历史 reset 会取消正在进行的压缩，revision guard 丢弃过期结果，且不会恢复已退休、重置或暂停的成员。
  - **模型方案热切换（`updateConfig`）**：切换激活模型方案时优先保留/归一至新方案中的同名别名（忽略大小写），无匹配别名时回退 `defaultModel`（无 `validModels` 列表且 `syncAllModels: true` 或为 `root` 时直接切至 `defaultModel`），并同步广播 `minion.configured`；`hydrate` 恢复历史运行若成员别名在新方案中失效，亦按同名优先 → `defaultModel` 迁移。

---

## 2. 授权、邮箱与等待拓扑

- **授权校验（`CapabilityRegistry`）**：`spawn`/`spawnTeam`/`configure` 要求操作方持有对应能力，且授予的每项能力都必须自身持有并 `delegable: true`；`deferred: true` 在 `activateCapabilities`（`activate_tools`）前不进入模型 Schema。`configure`/`retire` 仅限操作自身或后代；`connect` 须管理至少一端（连接 `"user"` 须自身已连通 `"user"`）。
- **`"user"` 联系端点与交付边界**：`Mailboxes` 为成员与保留端点 `USER_CONTACT_ID = "user"` 维护 FIFO 队列与双向联系（`Message.attachments?: AttachmentRef[]` 在用户与队友间统一传递纯元数据惰性引用，收件模型按需调用 `read(uri)` 查看像素；外部 IO 统一通过 `AttachmentResolver` 端口倒置注入，`src/core/` 保持零外部依赖）。成员向 `"user"` 发 `send` 会发出 `user.message` 并记录 `lastUserResponder`（不打断活跃队友）。消息送达或 assistant 普通文本都不是 wake 完成或团队交付的证据；仅显式正常 `sleep` wake 完成事件可结算等待或支持运行完成，失败/停止不能伪装成正常完成。
- **原子建队与等待图**：`spawnTeam` 默认批内两两连通（`linkPeers: true`）并自动连通 `waitFor` 目标，支持任意顺序前向引用与 `stepBack: true` 立即休眠。等待图检验拒绝封闭环，允许有独立出口的 `waitMode: "any"`。
- **显式 wake / wait 结算**：每次 wake 有递增 `wakeId`。正常显式 sleep 发出 `minion.sleep`（`normal: true`, `wakeId`），结束 wake 并可满足等待；失败、停止或其他非 sleep 结束发出 `minion.wake.end`（`normal: false`, `wakeId`, `reason`），不能伪装为 sleep。wait 建立时捕获目标 wake ID；目标对应 wake 正常 sleep 后才按 `all`/`any` 结算。等待结算不读取 assistant 普通文本或 `lastReplies` 作为回执；`lastReplies` 仅为兼容恢复状态保留。waiting 成员收到普通 mailbox 消息时只入队，不直接完成 wait；running 成员也不重入，消息待安全边界处理。失败时 manager 收到例外控制通知；失败本身不算正常 sleep。`configure` 仅传 `waitMode` 保留已有等待进度，重设 `waitFor` 时按当前实现重新计算目标。
- **验收门禁（`AcceptanceGate`）**：`setGate` 允许 `root`、持有 `"user"` 联系权与可转授 `send` 的主管（以及兼容的 `delegable` `org.complete` 管理者）设置/清除门禁，各拥有者规则合并叠加（子管理者传 `null` 仅清自身规则）。当前运行时在写文件时强制执行 `protectedPaths`（见 [WORKSPACE_SNAPSHOTS.md](WORKSPACE_SNAPSHOTS.md)）；`Runtime.complete` 本身不再运行 `requiredFiles`/`forbiddenPatterns`/`command` 检查。

---

## 3. 配额、KV 加权预算与恢复

| `RuntimeLimits` | 默认值 | 说明 |
| :--- | ---: | :--- |
| `maxMinions` | `0` | `> 0` 时限制 lifetime 创建总数（含 `root`，退役不退额度） |
| `maxConcurrent` | `5` | 同时执行的最大 wake 数（须 `>= 1`） |
| `maxTurns` | `0` | `> 0` 时限制总 wake 次数 |
| `maxTokens` | `0` | `> 0` 时全局 KV 加权预算上限（软边界：做完当前步骤后停止） |
| `warnTokens` | `0`（设 `maxTokens` 时默认 `80%`） | 首次达到时向活跃/等待负责人发预警（若 `root` 已放权休眠则不误唤醒 `root`），并开启尾部剩额提示 |
| `maxDeadlockWakeups` | `1` | 全员 `idle` 且未完成时额外唤醒 `root` 次数；`runtime.deadlock.data.reason` 区分 `no_delivery` 与最终 `stalled`（带最多 20 名活跃/失败成员摘要） |

- **KV 加权**：预算将云端命中 `cachedInputTokens` 按 `0.2x` 折算，未缓存输入与输出按 `1.0x`；账本 `usage.totalTokens` 保持原始精确值。
- **Handle-First AI 标识与活成员唯一约束**：内部主键（账本、`state.json`、`RunView`）保持不可变 `minion-N`；面向模型的提示词、收件箱消息头（`[From: <handle>]`）、`[Runtime status]` 队友列表、`wait` 结算、`[Files touched by <handle>]` 与 CAS 冲突统一使用唯一句柄 `<handle>`（活成员名在 `spawn`/`spawn_team`/`configure` 强制唯一，禁止 `"user"`/`"system"`，`retired` 后释放；输入侧向下兼容 `minion-N` 与旧参数名）。
- **三层错误分流（`RunnerResult.errorKind`）**：
  - `global_config`（`auth`/`quota`）：无备用模型 alias 时系统级熔断直达用户，禁止多成员向 manager 轰炸重复邮件；有备用 alias 时按 `(managerId, model, errorKind)` 去重。
  - `transient_infra`（`rate_limit`/`timeout`/`stream_idle`/`connection`/`upstream`）：按 `(managerId, model, errorKind)` 合并去重并裁剪原始 HTTP/堆栈噪声。
  - `task_blocked`（`stalled`/`error_loop`/`context_length`/4xx）：定向精简上报直属 manager 并附 `Files touched`。`rosterText` 与 `members` 不向无关成员泄露其他暂停成员的原始 `lastError`。
- **失败与回退**：Runner 返回 `error` 或 `yieldReason: 'stalled' | 'error_loop'` 时提交部分历史、置 `failed` 并按上述三层分流处理（`root` 失败停止运行）。Runner 抛错则退回消息至队首（最多 3 次，超限记 `dead_letter`）。`resetHistory` 递增 `revision`、清历史与邮箱并投递短 `lesson`，抵挡旧结果写回。`retire(..., { recursive: true })` 递归裁撤整棵子树并返回未投递/进行中消息。
- **停滞诊断**：保留兼容的 `runtime.deadlock` 事件名，但 `data.reason` 明确区分 `wait_cycle`（等待图校验拒绝闭环）、`no_delivery`（成员已停下但尚未向用户交付）和 `stalled`（恢复唤醒后仍无进展）。
- **持久化与事件**：`persistState` 按状态变更顺序写入完整恢复快照（含 `nextId`、`nextMessage`、`mailboxes`、`claimedMessages`、兼容用 `lastReplies`、wake sequence / wait wake IDs、`budget` 等），持久化异常触发 `runtime.persistence_error` 并停止。领取邮箱及 `drainMessages` 后，未被 history checkpoint 的 `source.id` 确认的消息保存在 `claimedMessages`；确认后即移除，后续压缩历史不会使其重新出现。恢复时按消息 ID 去重，将未确认消息放回队首；原 `running` 成员即使已 checkpoint，也会收到续跑唤醒，避免被等待者误认完工。恢复兼容无此字段的旧快照，但无法找回旧快照中已丢失的消息；外部副作用仍可能在崩溃后重做，不保证 exactly-once。`resetHistory` 会丢弃旧的未确认消息。全量事件字段见 [TELEMETRY_TRACE.md](TELEMETRY_TRACE.md)。
