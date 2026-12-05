# 组织与快照编排能力参考

本文以当前源码（`v0.1.0`）为准，说明内置组织能力、按需激活能力与可选工作区快照能力的工具契约及校验边界。实现入口：[`src/capabilities/org/index.ts`](../../src/capabilities/org/index.ts)、[`src/core/runtime/index.ts`](../../src/core/runtime/index.ts)。

---

## 1. 能力装配与 Schema 边界

[`createOrgCapabilities`](../../src/capabilities/org/index.ts) 默认返回 **10 个**组织能力；传入 `SnapshotAdapter` 时额外注册 `org.snapshot` / `org.diff` / `org.restore` 共 **13 个**（CLI 在 `noop` 模式下不传，避免为无效工具支付 schema Token 开销）。

若已注册能力中存在 `bundle` 分组，CLI 会额外注册 `cap.activate`（`createDiscoveryCapability()`）；同时提供按需可选的非阻塞通知能力 `createNotifyUserCapability()`（`org.notify_user`）。

它们均是普通注册工具；JSON Schema 的 `additionalProperties: false` 仅用于向模型描述参数，**执行链没有通用 JSON-Schema validator**。执行函数仅做部分显式检查，组织级约束（持有权、可转授性、连通关系、管理祖先链与配额）由 `Runtime` 统一校验。

---

## 2. `MinionSpec` 与授权结构

`MinionSpec` 的必需字段为 `name`、`instructions`、`model`、`capabilities`。授权项（`CapabilityGrant`）结构为 `{ name: string, delegable: boolean, deferred?: boolean }`（工具 Schema 亦接受能力名字符串简写，默认 `delegable: false`，并支持 `"bundle:<name>"` 整体展开）。

组织工具 Schema 中可选字段包括：

- `writablePaths: string[]`（相对 POSIX 路径/glob，支持 `!` 排除项）
- `manager: string`（指定存活后代 ID 或唯一名称接管 `parentId`、默认连通与失败通知路由）
- `contacts: string[]`
- `start: 'now' | 'standby'`
- `waitFor: string[]`、`waitMode: 'all' | 'any'`
- `initialMessage: string`
- `seedFiles` 与顶层 `gate`（仅 `org.spawn` / `org.spawn_team` 支持，后者在 `org.configure` 亦可配置）

> [!NOTE]
> TypeScript `MinionSpec` 类型另外支持 `metadata`，但 `org.spawn` / `org.configure` 暴露给模型的 JSON Schema 未列出该字段。

---

## 3. 能力清单与运行时约束

| 工具 | 参数 | 结果 / 约束 |
| --- | --- | --- |
| `org.list` | `id?` | `readOnly`；无 `id`：返回紧凑名单（`id`/`name`/`model`/`writablePaths?`/`status`/`parentId`、能力名、可转授能力名、`contacts`、截断的 `note` 与 `lastError`），不含 `instructions`/`history`；有 `id`（支持唯一存活名）：该成员完整 spec（去掉 `history`）。不做局部联系人可见性过滤 |
| `org.spawn` | `name, instructions, model, capabilities, writablePaths?, manager?, contacts?, start?, waitFor?, waitMode?, initialMessage?, seedFiles?, gate?, stepBack?` | 返回紧凑成员视图（不回显 `instructions`）；预算耗尽后拒绝；操作方须持有 `org.spawn`，每项子授权须可转授，联系人须存活，受 lifetime `maxMinions` 额度限制；默认连向 `manager`（缺省为操作方）；支持 `start:"standby"` 0-Token 待命、`waitFor`/`waitMode` 自动唤醒、`gate` 门禁及 `stepBack:true` |
| `org.spawn_team` | `members[], gate?, stepBack?` | 返回 `{members, gateActive?, steppingBack?}`；单次原子批量建队，批内成员可在 `contacts`/`manager`/`waitFor` 中任意顺序前向互指；可选顶层 `gate`；`stepBack:true` 建队后立即结束本次唤醒休眠并释放并发槽位 |
| `org.configure` | `targetId, patch`（支持 `name/instructions/model/writablePaths/capabilities/contacts/waitFor/waitMode/initialMessage`）`, gate?` | 返回紧凑成员视图；仅限自己或后代；授权仍按**操作方**可转授子集校验；`contacts` 替换非上级关系并自动保留与 `parentId` 的连接；支持 `waitFor`/`waitMode` 热重配（含已提前 `idle` 目标自动结算）；`initialMessage` 改值不自动投递 |
| `org.retire` | `targetId, recursive?` | 返回 `{retired:true, retiredIds?, inProgress?, undelivered?}`：返回被裁撤成员正在处理和仍在排队的消息（每条正文截到 2000 字符）以便转派，并记为 dead letter；仅限自己或后代；中断目标并清理邮箱/联系人；默认只裁撤目标本人，`recursive:true` 时递归裁撤其全部存活后代（跨已退役中间节点仍可达）；裁撤根会停止任务 |
| `org.connect` | `leftId, rightId` | 返回 `{connected:true}`；两端须存活（支持 ID 或唯一名），操作方须管理至少一个端点；添加双向连接 |
| `org.send` | `toId?, toIds?, content, yield?` | 单目标 `{queued:true, recipientStatus, yielding?}`，多播 `{queued:true, recipients, yielding?}`；支持 `toIds` 群发与 `yield:true` 立即休眠，自动附带发件人客观 `touchedFiles`；目标须存活且已连通，允许自发消息 |
| `org.wait` | `minionIds?, mode?` | 返回 `{waiting, pending, settled?}`；等待指定成员（缺省为所有运行/排队/等待中的直接子成员）落定；`mode:"all"`（默认）全部落定后批量唤醒，`mode:"any"` 首个落定即唤醒并附 `[Still active: ...]`；自动透传未发 `org.send` 的叶子末轮回复与 `touchedFiles` |
| `org.ask_user` | `question` | 返回 `{waitingForUser:true}`；任何持有者均可发起，不限根成员；保持提问者 `waiting` 状态、暂停运行并合作式中断活动 turn |
| `org.complete` | `output` | 返回 `{delivered:true}`；任何持有者均可交付，不限根成员；若配置了 `AcceptanceGate`（`requiredFiles`/`forbiddenPatterns`/`protectedPaths`/`command`），先自动全量校验，未通过则抛出违规项列表打回修补 |
| `cap.activate` | `bundle?, names?` | 可选（仅存在 `bundle` 能力时注册）；将已持有但标记 `deferred:true` 的能力包或工具名激活，使下一步加载其完整 schema |
| `org.notify_user` | `message` | 可选非阻塞通知能力（`createNotifyUserCapability`）；发出 `user.notify` 事件而不中断或等待回复 |
| `org.snapshot` | `label?` | 返回 `{id}`；捕获共享工作区快照；无目标成员参数 |
| `org.diff` | `snapshotId` | `readOnly`；返回 `{diff}`（A/M/D 摘要，不是完整 patch） |
| `org.restore` | `snapshotId, lesson, targetId?` | 返回 `{restored:true, historyReset:true}`；`targetId` 默认操作方；先校验非空 `snapshotId`/`lesson` 和自己/后代管理关系，再恢复共享文件并重置 `WorkspaceTracker` CAS 状态，随后重置目标历史/邮箱并投递 `lesson` |

字符串辅助检查要求非空/非空白，但保留原文本。`org.spawn` 要求 `capabilities` 为数组；`org.configure` 要求 `patch` 为非数组对象。所有调用均须经过 `context.invoke()`，直接持有 `RuntimePort` 不代表具备绕过能力校验的特权。

---

## 4. 快照恢复作用域边界

**不要混淆共享工作区与历史恢复范围**：`org.snapshot` / `org.restore` 对同一共享工作区目录生效，`targetId` 仅用于选择重置哪位成员的会话历史；其他成员的文件不会被隔离或按成员回退，其他并发成员的写入也不会被恢复过程全局加锁。

`noop` 模式的 `restore` 不修改任何文件，但经 `org.restore` 调用时仍会重置目标历史、发送 `lesson` 并触发 `snapshot.restored` 事件。`git-shadow` 的排除项、保留配额、Git 对象写入与非原子边界详见 [工作区与快照参考](WORKSPACE_SNAPSHOTS.md)。
