# 当前实现契约（跨模块不变量）

本文仅记录**跨模块必须共同遵守的硬边界与运行时不变量**；单模块接口细则见 `docs/reference/`。

---

## 1. 依赖与架构红线

1. **内核极薄**：[`src/core/`](../src/core/runtime/index.ts) 只保留纯调度、能力授权与邮箱原语，**严禁**导入模型 SDK、文件系统、子进程或 Git。
2. **端口倒置**：外部效应全部通过 [`src/core/types/index.ts`](../src/core/types/index.ts) 声明的接口（`Runner`、`ModelAdapter`、`Telemetry`、`SnapshotAdapter`）注入；能力通过 `RuntimePort`（`context.invoke`）操作组织，禁止绕过 `CapabilityRegistry`。
3. **UI 与模型层隔离**：`src/tui/` 与 `desktop/` 的航海隐喻、主题、语言包仅作用于前端显示，绝不进入模型上下文或 `.clawminions` 账本。
4. **前端无关数据层**：[`src/shared/view/`](../src/shared/view/index.ts) 是运行时事件与所有展示界面之间**唯一**的稳定边界。它不导入 `src/tui/`、`src/cli/`、`src/adapters/`、`src/capabilities/`，也不包含终端转义码或 DOM；`src/tui/` 与 `desktop/` 均只从其 barrel 导入（桌面端经 `@claw-view` 别名）。详见 [SHARED.md](reference/SHARED.md)。

---

## 2. 运行时核心不变量

1. **统一成员与能力平权**：所有节点均为同一种 `Minion` 数据结构，不按名字推导特权。`spawn`/`spawn_team`/`configure` 只能转授操作方自身持有且 `delegable: true` 的能力。`deferred: true` 能力须经 `activate_tools` 激活后才进入工具 Schema。
2. **异步邮箱与等待拓扑**：同一成员不重入，不同成员并发（默认 `maxConcurrent: 5`），无消息即 0-Token 休眠。`send` 只投递 mailbox 消息，不会作为 wake 完成或等待结算证据；等待以显式正常 wake 完成事件结算，失败/停止等异常 wake 结束不能伪装成正常 sleep。普通 assistant 文本是成员私有观察记录，不是团队消息或交付证据。`spawn_team` 默认批内两两连通（`linkPeers: true`）并自动连通 `waitFor` 依赖；等待图校验拒绝封闭环，允许带独立出口的 `any` 竞速等待。
3. **`"user"` 联系端点与多轮续跑**：`"user"` 是普通邮箱联系端点，启动时仅连接根成员；转授需显式在 `contacts` 中包含 `"user"` 或用 `connect` 连接。向 `"user"` 发 `send` 不打断活跃队友；运行完成须由显式正常 `sleep` wake 完成事件结算，失败或停止不得伪装成正常完成。`continueRun`（含跨进程 `hydrate`）与运行中用户消息会为实际收件人幂等建立 `"user"` 回信联系，不授予工具权限。
4. **默认无上限配额与 KV 缓存预算**：规模与成本上限默认均为 `0`（不限制：`maxMinions`/`maxTurns`/`maxTokens`/`warnTokens`/`maxSteps`）；设为正整数时生效（未设 `warnTokens` 默认取 `80%`）。预算将云端命中 `cachedInputTokens` 按 `0.2x` 折算，账本 `usage.totalTokens` 保持原始精确值。达到 `maxTokens` 后软停止（不截断正在执行的工具，不再发起新模型请求）。
5. **合作式取消与历史 revision**：停止、暂停、`resetHistory` 均经 `AbortSignal` 合作式取消。`resetHistory` 递增 `revision` 防止过期结果覆盖新历史；`restore` 先校验管理权限与工作区恢复，再重置目标历史与对应 CAS 状态。
6. **模型前缀稳定与有界并发**：`LlmRunner` 将公共协议与 `Team brief` 排在静态 `messages[0]` 前部，易变状态仅在尾部以 Append-Only 增量挂载；同一回复中连续 `readOnly: true` 工具按 `maxReadConcurrency`（默认 8）并发执行，写/组织调用作为顺序屏障。
7. **账本单计与防踩踏**：`Runtime` 预算优先消费 `model.complete`/`model.error` 事件的 `usage`，无模型事件时才回退 `RunnerResult.usage`；`FileTelemetry` 跳过 `ephemeral: true` 事件落盘与计费。`write`/`edit` 先校验 `writablePaths` 与 `AcceptanceGate.protectedPaths`，再经 `WorkspaceTracker` CAS 检查原子替换。

---

## 3. 统一验收入口

```powershell
npm run check                                   # tsc 类型检查 + 单元测试
npm run build                                   # 编译 dist/、复制提示词并打单文件 bundle
npm run pack -- --target=all                    # 统一打包入口：cli / release / desktop / all
npm run demo                                    # 确定性离线机制验证
node --test desktop/bridge/*.test.mjs           # 桌面桥接与组件回归
npm --prefix mobile test                        # 移动端单测回归
```
