# 当前实现契约

这是一份**当前源码的跨模块约定**，不是永久协议，也不是原始设计的全部承诺。完整阅读入口见[开发指南](DEVELOPER_GUIDE.md)，设计动机见[原始设计稿](MVP_DESIGN.md)。

## 技术与依赖边界

- Node.js >=22，TypeScript 严格模式、ESM / NodeNext，零运行时第三方依赖。
- 共享接口集中在[类型定义](../src/core/types/index.ts)。core 不导入模型 SDK、文件系统、进程或 Git。
- `Runtime` 接收 `Runner`、`Capability[]`、可选 `Telemetry` 和 `persistState`；能力通过 `RuntimePort` 操作组织，不依赖具体 Runtime 类。
- 当前模块入口全部为各目录的 `index.ts`，没有额外的根 barrel/API 包；包目前为 private。

## 公开入口

| 入口 | 导出与职责 |
| --- | --- |
| [core/runtime](../src/core/runtime/index.ts) | `Runtime implements RuntimePort`；`start(spec)`、`run()`、`resume(content)`、`stop(reason?)` 与组织操作 |
| [core/capability](../src/core/capability/index.ts) | `CapabilityRegistry`；注册、持有检查、子集转授、定义投影 |
| [core/mailbox](../src/core/mailbox/index.ts) | `Mailboxes`；双向联系人、入队、批量取出、替换与移除 |
| [runners/llm-loop](../src/runners/llm-loop/index.ts) | `LlmRunner(adapter, {maxSteps?, maxStalledSteps?})`、`LlmRunnerOptions`；每次唤醒的有限工具循环，失败时返回部分历史与 `error` |
| [adapters/llm](../src/adapters/llm/index.ts) | `OpenAIAdapter(models, options?)`、`ModelRequestError`、`OpenAIAdapterOptions`；原生 fetch 的 Chat Completions 兼容协议、有限重试/单次超时、`preflight()` 静态凭据检查 |
| [capabilities/workspace](../src/capabilities/workspace/index.ts) | `createWorkspaceCapabilities(options?)`、`BoundedText` |
| [adapters/snapshot](../src/adapters/snapshot/index.ts) | `createSnapshotAdapter(workspace, mode)`；noop / git-shadow |
| [capabilities/org](../src/capabilities/org/index.ts) | `createOrgCapabilities(snapshot?)`、`compactMember`；10 个组织工具（含 `org.spawn_team`），传入快照适配器时再加 3 个快照工具 |
| [adapters/telemetry](../src/adapters/telemetry/index.ts) | `FileTelemetry(dir, prices?, observer?, {runId?})`、`LedgerSummary`；事件、状态和汇总 |
| [cli/config](../src/cli/config.ts)、[cli/index](../src/cli/index.ts) | `ClawConfig`、`loadConfig(path)`、`main(args?)`；装配及终端交互 |

## 运行不变量

1. 所有成员都是同一种 `Minion` 数据实体，没有内置主管/开发/测试类。初始成员的全部授权由调用者传入；CLI 选择把已注册能力全部设为可转授。
2. 能调用工具，不等于能转授工具。spawn/configure 中每一项新授权都要求操作方已持有且 `delegable:true`；没有管理员绕过。管理目标必须是自己或后代；connect 只需管理至少一个端点。
3. spawn 默认连接 `manager`（缺省为操作方）与子成员，按 `start`/`waitFor` 决定立即排启动消息、`standby` 休眠待命，或 `waiting` 等待上游落定后自动唤醒；`spawnTeam` 支持单次原子批量建队、前向互连与 `stepBack` 立即休眠。联系人配置是双向关系；configure 的 `contacts` 替换全部关系，不是追加。修改 `initialMessage` 不会自动投递。
4. send 要求持有能力且已连接（允许自发消息）；正在运行时收到的消息留到下一次唤醒。同一成员不重入，不同成员可并发；空闲不轮询模型。`failed` 成员不被调度，直到有人给它发新消息。
5. `org.complete` 才交付；普通 assistant 文本只是结束本次唤醒。`org.ask_user` 返回 waiting，`resume` 在同一内存实例中继续；没有从状态文件加载/重启恢复接口。
6. 默认预算：整个生命周期最多创建 32 个成员（含初始成员与已退役成员）、4 并发 turn、100 turns、250000 tokens、1 次死锁接管唤醒；`warnTokens` 默认为 maxTokens 的 80%，0 表示不提醒。Token 是收到 usage 后的软止损：达到上限后不再启动新的 wake、模型请求或 spawn，正在执行的步骤做完（工具照常执行），然后停止。超出量以当时在途请求为限；不能保证账单硬上限。
7. 暂停、交付、停止、历史重置通过 AbortSignal 合作式取消。Runner/工具不响应中断可能阻塞返回。历史 revision 防止已重置分支的旧结果覆盖新历史。
8. resetHistory 清空目标历史和邮箱（被清掉的消息记为 dead letter），投递一条短 lesson；`org.restore` 先校验参数/管理关系，再恢复**共享工作区**，再重置一个目标历史。targetId 不是文件隔离范围。
9. 唤醒失败：Runner 返回 `error` 时提交其返回的部分历史（消息视为已消费）；Runner 抛错时把本次取出的消息放回队首，同一消息最多交还 3 次，之后转为 dead letter。两种情况都会把成员置为 `failed`，并向最近的存活上级发系统通知；初始成员失败则停止运行。retire 返回队列中和处理中的消息，并记为 dead letter。
10. ask_user 暂停时被中断的成员，在 resume 时（若无待处理消息）会收到一条继续工作的系统消息。

## 模型、工具、观测边界

- ModelAdapter 输入内部工具名、别名、中断信号和可选 `onRetry`，输出 assistant ChatMessage、Usage 及可选 attempts/requestBytes；OpenAIAdapter 负责供应商字段/工具名映射和重试分类（408/409/425/429/5xx、传输错误、单次超时可重试；凭据、普通 4xx、额度类、无效响应、调用方中断不重试；Retry-After 超过上限直接失败）。工具调用串行执行，错误转为有限长 tool feedback，每个已发出的 tool call 必须得到对应 ID 的结果；被中断而跳过的调用发 `tool.skipped`。
- 工具 JSON schema 用于向模型描述，**没有通用 JSON-schema 执行器**；执行函数与 Runtime 各自校验实际所需约束。
- 文件工具与 Shell 输出有界；Shell 是宿主机原生命令，不是 OS 沙箱。能力授权是编排边界，不代替基础设施隔离。
- git-shadow 不创建普通提交、不切分支、不替换用户索引；使用本地备份和可用时的 Git 私有索引/tree。仅工作区恰为 Git 根时启用 tree 路径，否则回退目录备份。diff 是 A/M/D 摘要，不是完整 patch；外部副作用无法撤销。
- Runtime 依据 model usage 事件立即记预算；无该类事件时才回退 RunnerResult.usage，避免重复计数。FileTelemetry 只从 `model.*` 事件计 Token，自定义 Runner 仅返回 usage 不足以填充账本。
- CLI 每次运行使用 `.claw/runs/<runId>/`，事件、state、summary 均带 runId，`.claw/latest.json` 指向最近一次；同一 FileTelemetry 目录内事件仍是追加、state/summary 覆盖。事件/历史可能包含敏感内容，不是审计级防篡改日志。
- CLI 在建运行目录前对全部模型别名做 `preflight()`；只检查配置与环境变量存在，不发网络请求。

## 验收与变更

```powershell
npm ci
npm run check
npm run build
npm run demo
node dist/cli/index.js --help
```

现有 6 个测试文件共 49 个测试，以及 single/dynamic/recursive 三组脚本化实验；详见[测试地图](DEVELOPER_GUIDE.md#8-测试与验收地图)和[实验床](../experiments/README.md)。本地假 HTTP 验证真实适配器往返，离线脚本验证机制；二者都不等同于真实服务商/模型任务验收。Stage 4 未实现。

修改接口时先改类型、实现和对应测试，再同步主指南及相应[模块参考](README.md)。不要为了文档描述而偷偷改变运行语义。
