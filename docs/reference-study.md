# ClawMinions 可借鉴机制：源码核验与最小路线

> 本报告只采用本地源码和测试代码中能定位的实现证据。参考仓库测试仅阅读，**未执行**；文档、README 与 spec 不作为运行实现证明。所有迁移项均是建议，不代表 ClawMinions 已具备相同行为。

## 结论与优先级

1. **先减少上下文回显**：为 `org.list/spawn/configure` 增加紧凑结果投影与按需 details；完整组织状态仍保留在 Runtime/state。Claw 当前 `org.list` 仅剔除 history，spawn/configure 返回较完整成员对象，容易把 instructions 等反复带回模型上下文。[org capabilities](file:///E:/0down/ClawMinions/src/capabilities/org/index.ts#L17-L25) [Runtime 返回成员视图](file:///E:/0down/ClawMinions/src/core/runtime/index.ts#L66-L100)
2. **隔离每次运行并改进请求级观测**：为事件、state、summary 加 runId 或写入唯一 run 目录，避免 `.claw/events.jsonl` 跨次 append；记录请求/attempt、成功失败、能力快照与 wire 大小。当前字符指标是 UTF-16 字符代理，不等于 token 或完整请求字节。[CLI telemetry 装配](file:///E:/0down/ClawMinions/src/cli/index.ts#L57-L65) [Telemetry 写入](file:///E:/0down/ClawMinions/src/adapters/telemetry/index.ts#L31-L69) [Runner 计量](file:///E:/0down/ClawMinions/src/runners/llm-loop/index.ts#L64-L84)
3. **然后加入可选、有限的模型请求重试**：只在 Adapter/请求边界分类瞬时传输错误，带总 deadline、最大尝试、AbortSignal、可观测 attempt；不重试凭据错误、普通 4xx、无效响应或文件 ENOENT。每次重试仍可能产生供应商费用。
4. **补充消息失败语义**：Claw 已有 FIFO 邮箱、同成员不重入、发送后唤醒；主要缺口是执行时 drain 后遇普通失败不会保留原消息。可先引入内存态 claim/ack/有限 hand-back 与清晰失败事件，不先上数据库、通用 outbox 或跨进程 exactly-once。
5. **长历史压缩最后以可插拔策略探索**：提供 Runner 层 context policy/compactor，默认兼容；按完整 tool-call/result 边界保留近期上下文。摘要有额外模型成本，不能由 core 固定 tokenizer 或自动摘要策略。

## 已核验的可借鉴模式

### Pi：上下文压缩与工具结果上限

Pi 按最近有效 usage 锚点与保留尾部估算上下文；阈值触发后从历史尾部计算保留范围，避免在 tool-call/result 不匹配处截断，并处理 split-turn。[压缩切点与阈值](file:///E:/0down/mutiagent/pi-1.7.0/packages/coding-agent/src/core/compaction/compaction.ts#L140-L224) [切点计算](file:///E:/0down/mutiagent/pi-1.7.0/packages/coding-agent/src/core/compaction/compaction.ts#L448-L503) 测试覆盖 usage、截断边界、split-turn 和超大尾部 tool result：[compaction.test.ts](file:///E:/0down/mutiagent/pi-1.7.0/packages/coding-agent/test/compaction.test.ts#L193-L415)。Pi 的工具文本有行数/字节双上限、截断提示；文件读取以流处理并支持取消：[truncate.ts](file:///E:/0down/mutiagent/pi-1.7.0/packages/coding-agent/src/core/tools/truncate.ts#L1-L45) [read.ts](file:///E:/0down/mutiagent/pi-1.7.0/packages/coding-agent/src/core/tools/read.ts#L138-L172)。测试覆盖流中止及 200MB 单行输入的内存边界：[read-streaming.test.ts](file:///E:/0down/mutiagent/pi-1.7.0/packages/coding-agent/test/read-streaming.test.ts#L252-L352)。

**适用**：Claw 的通用 `toolText` 已有 32k 字符 head/tail 截断，workspace 输出也有字符上限；这是增强单位/恢复能力，而不是从零添加截断。[LlmRunner 工具结果限制](file:///E:/0down/ClawMinions/src/runners/llm-loop/index.ts#L5-L13) [workspace BoundedText](file:///E:/0down/ClawMinions/src/capabilities/workspace/index.ts#L7-L25) 可渐进加 maxBytes/maxLines、截断元数据/游标，并让大文件仍流式读取。Context compaction 应独立于 Runtime，维护 tool-call/result 原子性，且将摘要 token 计入成本。

### Pi / Orca：可取消的有限 retry

Pi 的 AI retry 有错误分类、attempt 上限与可取消 backoff；quota/billing 等错误不重试，测试覆盖暂态失败恢复、耗尽及取消：[retry.ts](file:///E:/0down/mutiagent/pi-1.7.0/packages/ai/src/utils/retry.ts#L172-L320) [回归测试](file:///E:/0down/mutiagent/pi-1.7.0/packages/coding-agent/test/suite/regressions/6647-compaction-retries-transient-stream-drop.test.ts#L82-L191)。Provider HTTP retry 按状态分类并读取 Retry-After；超长 Retry-After 会拒绝重试，而非截短后继续，backoff 可被 AbortSignal 中断：[provider-retry.ts](file:///E:/0down/mutiagent/pi-1.7.0/packages/ai/src/utils/provider-retry.ts#L32-L76) [测试](file:///E:/0down/mutiagent/pi-1.7.0/packages/ai/test/provider-retry.test.ts#L17-L89)。524 出现在 Pi 的 retryable 错误匹配里，但所读测试并未专门证明 524 路径。[错误分类](file:///E:/0down/mutiagent/pi-1.7.0/packages/ai/src/utils/retry.ts#L37-L60)

**边界**：所读代码证明有限次数与可取消 backoff，不单独证明总 deadline 或底层在途 HTTP 请求必然取消；必须把 AbortSignal 传入实际 request。超长 Retry-After 是拒绝重试，不是 cap 后继续。

Orca 的登录 transport flow 采用有限重试窗口、deadline 与取消；测试以 fake timers 验证恢复和停止上限。[实现](file:///E:/0down/mutiagent/orca-main/src/shared/agent-accounts/host-account-sign-in-run.ts#L8-L50) [测试](file:///E:/0down/mutiagent/orca-main/src/shared/agent-accounts/host-account-sign-in-run.test.ts#L24-L78)。这是特定登录流程，不宜复制整套状态机；只抽取有界、可取消、可分类模式。Claw 当前适配器对非 2xx 直接抛错：[OpenAIAdapter](file:///E:/0down/ClawMinions/src/adapters/llm/index.ts#L90-L124)。

### Paseo / Paperclip：队列、合并与 claim 边界

Paseo Inbox 按收件者保存队列；在 dispatch admission 时才 claim，而不是入队即消费；特定 Stop/撤回/turn 变化/idle-only busy 情形会 hand-back，其他错误显式失败。[delivery.ts](file:///E:/0down/mutiagent/paseo-main/packages/server/src/server/agent/agent-messages/delivery.ts#L250-L385) 实现单接收者串行推进和 quiet window 合批。[测试](file:///E:/0down/mutiagent/paseo-main/packages/server/src/server/agent/agent-messages/delivery.test.ts#L27-L81) [消息保序测试](file:///E:/0down/mutiagent/paseo-main/packages/server/src/server/agent/agent-messages/delivery.test.ts#L2031-L2186)。这些行证明 admission hook 的状态推进，不是 provider 网络 ACK；所列测试覆盖合批、FIFO、撤回及 stop 后续接，不证明所有失败都可恢复。

**适用**：Claw 已有 FIFO、唤醒和非重入，值得关注的是失败时 drain 消息的保留/终结语义；coalesce 只能合并唤醒信号，不能吞消息正文。先做内存级、有上限的 hand-back 即可；失败不能无限重排。

Paperclip 使用内存 per-agent dispatch gate 合并触发、deadline 发出 abort 并在异常后释放：[agent-start-lock.ts](file:///E:/0down/mutiagent/paperclip-master/server/src/services/agent-start-lock.ts#L4-L96) 测试覆盖触发合并、非重入、超时及异常释放：[测试](file:///E:/0down/mutiagent/paperclip-master/server/src/services/agent-start-lock.test.ts#L44-L154)。Abort 信号本身不证明底层不合作工作已停止，不能在其仍运行时仅因 gate deadline 就假定安全并发。它还实现数据库事务 claim、跨进程 slot 与 issue 锁，但这些来自重型 Postgres 控制面；Claw 不需要仅为单进程 mailbox 一次性引入 DB、持久 outbox 或复杂租约。若未来要求崩溃恢复/多进程互斥，再评估 CAS claim。

## 现在不应承诺或照搬

- 不能把 `maxTokens` 称为硬上限：Runtime 在 usage 返回后记账并停止，飞行中请求仍可能超额。[预算处理](file:///E:/0down/ClawMinions/src/core/runtime/index.ts#L193-L224) [usage 止损](file:///E:/0down/ClawMinions/src/core/runtime/index.ts#L241-L247)
- 不能将字符数换算成精确 token、假设缓存让后续请求不传工具 schema，或宣称成本节省已验证；应观察 provider usage 与 wire 请求。
- 不把文件 readiness 自动推断、全局文件锁、固定 DAG、无限重试、自动回滚网络副作用或业务层 OS 沙箱塞进 core。`workspace.write/edit` 没有 CAS/文件锁，shell 是宿主命令；若要只读/唯一写保证，需明确工具/基础设施边界。[write/edit](file:///E:/0down/ClawMinions/src/capabilities/workspace/index.ts#L92-L113) [契约边界](file:///E:/0down/ClawMinions/docs/IMPLEMENTATION_CONTRACT.md#L38-L45)
- Paperclip 的预算 reservation 测试是 best-effort，不证明严格无超支；其 session fingerprint 不等于上下文压缩。Paseo quiet-window 不等于依赖文件 readiness。不要把局部机制扩写成项目级保证。

## 验证边界

上述 Pi、Paseo、Paperclip、Orca 测试文件均只读检查、**未执行**；当前结论是“源码路径存在且测试写了这些断言”，不是本地测试通过或真实供应商表现。Claw 的落地应先以确定性 fixture 测试请求计量、失败 retry/取消、消息 hand-back 和 run 隔离，再考虑压缩或跨进程持久化。
