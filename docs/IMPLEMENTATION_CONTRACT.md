# 当前实现契约（跨模块不变量）

本文仅记录**跨模块必须共同遵守的硬边界与运行时不变量**；单模块接口细则见 `docs/reference/`。

---

## 1. 依赖与架构红线

1. **内核极薄**：[`src/core/`](../src/core/runtime/index.ts) 只保留纯调度、能力授权与邮箱原语，**严禁**导入模型 SDK、文件系统、子进程或 Git。
2. **端口倒置**：外部效应全部通过 [`src/core/types/index.ts`](../src/core/types/index.ts) 声明的接口（`Runner`、`ModelAdapter`、`Telemetry`、`SnapshotAdapter`）注入；Runner 通过 `context.invoke` 调用能力，由 `CapabilityRegistry` 鉴权；能力拿到的 `RuntimePort` 绑定本轮调用成员，不能代其他成员执行组织操作或使用宿主 `sendFromUser`。
3. **UI 与模型层隔离**：共享展示词包、终端、桌面端与移动端的界面文案、配色、头像和品牌标识仅作用于前端显示，绝不进入模型上下文或 `.clawminions` 账本，也不影响调度行为。
4. **前端无关视图边界**：[`src/presentation/view/index.ts`](../src/presentation/view/index.ts) 是运行时事件到各端视图投影的稳定公开入口。`view/` 与 [`copy/`](../src/presentation/copy/index.ts) 是自包含的纯数据/词包层，不包含 DOM、终端转义码或渲染逻辑；[`web/`](../src/presentation/web/) 是纯 Web 原语，不导入 Tauri/Capacitor 平台 API。各端只消费公开入口；桌面/移动端经 `@claw-view` 与 `@claw-web/components/*`、`lib/*`、CSS 等公开子路径消费。Web 层可复用 `shared/model-protocol.ts` 纯协议工具，不反向依赖后端或终端实现。详见 [PRESENTATION.md](reference/PRESENTATION.md)。
5. **生产组合根与入口分离**：[`src/backend/index.ts`](../src/backend/index.ts) 的 `openBackend` 组合资源、会话与控制桥接；后端不依赖 CLI、TUI 或桌面端。CLI、Debug 与桌面 Worker 复用 `openBackend` 组合逻辑；参数、传输、展示及后端实例的创建/清理在入口适配。插件与宿主控制端口定义在公开纯类型叶 [`backend/contracts.ts`](../src/backend/contracts.ts)；`BackendBridge` 是主名称，`CliRuntimeBridge` 保留为兼容类型别名，契约不依赖后端组合根。
6. **配置与应用聚合分离**：[`src/config/index.ts`](../src/config/index.ts) 只承担配置发现、读取、校验与持久化，不反向依赖 `plugins/`、`backend/` 或 `runs/`；双层环境与插件/MCP/技能资源聚合归 `backend/resources/`。[`plugins/index.ts`](../src/plugins/index.ts) 负责插件管理，[`plugins/manifest.ts`](../src/plugins/manifest.ts) 是可独立使用的公开清单叶入口。控制契约与插件类型之间仅有 type-only 引用，不构成运行时互依。
7. **基础能力与持久档案归属**：[`platform/index.ts`](../src/platform/index.ts) 只放业务无关的 Node I/O 与进程原语；[`workspace/index.ts`](../src/workspace/index.ts) 负责目录布局、迁移和路径策略；`shared/` 仅保留无业务副作用的纯工具公开叶。上述低层模块不反依赖业务编排或展示层。[`runs/index.ts`](../src/runs/index.ts) 管档案发现、索引、交换与清理，不代替 Runtime 或 telemetry writer；[`trace/index.ts`](../src/trace/index.ts) 只做离线分析与报告。

---

## 2. 运行时核心不变量

1. **统一成员与能力平权**：所有节点均为同一种 `Minion` 数据结构，不按名字推导特权。`hire`/`configure` 只能转授操作方自身持有且 `delegable: true` 的能力。`deferred: true` 能力须经 `activate_tools` 激活后才进入工具 Schema。
2. **异步邮箱与等待拓扑**：同一成员不重入，不同成员可并发（`maxConcurrent` 默认 5，按 `concurrencyScope` 限制 wake 或请求数），空闲与等待不消耗 Token。`send` 默认只投递，运行中成员在下一次请求前领取新消息，不中断工具批次。已建立的等待按目标 wake 的 `sleep` 凭证结算，不看瞬时状态；`stepBack`、普通 Runner 返回、失败和停止均不能伪造 `sleep`。普通 assistant 文本可在成员历史中审计，不是团队消息或交付证据。`hire` 默认批内两两连通（`linkPeers: true`）并自动连通 `waitFor` 依赖；等待图校验拒绝封闭环，允许带独立出口的 `any` 竞速等待。
3. **`"user"` 联系端点与多轮续跑**　`"user"` 是普通邮箱联系端点，启动时仅连接根成员。转授方须自己已连通，并在 `hire` 的成员 `contacts` 或 `configure` 的 `patch.contacts` / `patch.addContacts` 中显式指定 `"user"`。向 `"user"` 发 `send` 不打断活跃队友，用户和队友来信均不解除等待，直属管理者的失败控制通知例外。`sleep` 只结算调用者当前 wake。用户收件与[调度结束](reference/CORE.md)相互独立，零条用户消息也允许安静结束。`continueRun`（含跨进程 `hydrate`）与运行中用户消息会为实际收件人幂等建立 `"user"` 回信联系，不授予工具权限。
4. **默认无上限配额与 KV 缓存预算**：规模与成本上限默认均为 `0`（不限制：`maxMinions`/`maxTurns`/`maxTokens`/`warnTokens`/`maxSteps`）；设为正整数时生效（未设 `warnTokens` 默认取 `80%`）。预算将云端命中 `cachedInputTokens` 按 `0.2x` 折算，账本 `usage.totalTokens` 保持原始精确值。达到 `maxTokens` 后软停止（不截断正在执行的工具，不再发起新模型请求）。
5. **合作式取消与历史 revision**：停止、暂停、`resetHistory` 均经 `AbortSignal` 合作式取消。`resetHistory` 递增 `revision` 防止过期结果覆盖新历史；`restore` 先校验管理权限与工作区恢复，再重置目标历史与对应 CAS 状态。checkpoint 以 `source.id` 确认来信；快照保留未确认消息与等待进度，恢复时按 ID 去重，不能据此假设外部副作用只执行一次。
6. **模型前缀稳定与有界并发**：`LlmRunner` 将公共协议与 `Team brief` 排在静态 `messages[0]` 前部，易变状态仅在尾部以 Append-Only 增量挂载；同一回复中连续 `readOnly: true` 工具按 `maxReadConcurrency`（默认 8）并发执行，写/组织调用作为顺序屏障。
7. **账本单计与防踩踏**：`Runtime` 预算优先消费 `model.complete`/`model.error` 事件的 `usage`，无模型事件时才回退 `RunnerResult.usage`；`FileTelemetry` 跳过 `ephemeral: true` 事件落盘与计费。`write`/`edit` 先校验 `writablePaths` 与 `AcceptanceGate.protectedPaths`，再经 `WorkspaceTracker` CAS 检查原子替换。

---

## 3. 统一验收入口

```powershell
npm run check                                   # tsc 类型检查 + 单元测试
npm run build                                   # 编译 dist/、复制提示词并打单文件 bundle
npm run pack -- --target=all                    # 统一打包入口：cli / release / desktop / all
node --import tsx scripts/dev/test.mjs desktop/bridge   # 桌面桥接与组件回归
npm --prefix mobile test                        # 移动端单测回归
```
