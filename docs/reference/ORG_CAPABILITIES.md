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

- `brief: string`（可选公共航令/接口契约；在 `org.spawn_team` 顶层传入时自动注入全队每位成员静态系统提示词首部，也可按单成员设置或在 `org.configure` 中更新/清空）
- `writablePaths: string[]`（相对 POSIX 路径/glob，支持 `!` 排除项）
- `manager: string`（指定存活后代 ID 或唯一名称接管 `parentId`、默认连通与失败通知路由）
- `contacts: string[]`
- `start: 'now' | 'standby'`
- `waitFor: string[]`、`waitMode: 'all' | 'any'`（凡声明 `waitFor` 的依赖自动建立双向信箱连通，便于下游点对点打回返工）
- `initialMessage: string`
- `sharedCapabilities?: string[]`（仅 `org.spawn_team` 顶层）：统一授予不可转授的工具名，非空时可省略成员 `capabilities`；成员可另列额外授权。跨两层完全相同的显式工具授权取并集；同一列表内重复、同名不同授权标记或调用者无权转授都会拒绝整批。仅 `stepBack` 不会授予交付能力，需在选定成员的 `capabilities` 中显式授予 `org.complete`。信箱连通也不授予 `org.send`。
- `linkPeers: boolean`（仅 `org.spawn_team`，默认 `true`：同批创建的船员自动两两建立双向信箱连通；传 `false` 仅保留上级、显式 `contacts` 与 `waitFor` 连接）
- `seedFiles?: (string | { path, startLine?, endLine? })[]`：`org.spawn`、`org.spawn_team` 顶层与成员项皆支持。共同片段在前、个人片段在后，路径和显式行范围相同的项只注入一次。无 `waitFor` 的纯 `standby` 不接收公共片段，仍禁止携带启动消息。其余成员收到建队时的内容而非唤醒时的最新版本，变化中的资料应按需重读。
- 每名成员独立限额：单片段正文 4,000、合计 12,000 字符（标题、截断标记另计）。同次建队中仅相同路径、范围和截断限额复用读取结果。文件进入初始消息而非系统提示词，每名接收者仍需支付上下文成本。关联 `WorkspaceTracker` 时，按成员分别登记读取时的摘要与有效范围，截断片段不能替代后续完整读取。
- 顶层 `gate` 可在 `org.spawn`、`org.spawn_team` 或 `org.configure` 配置。

> [!NOTE]
> TypeScript `MinionSpec` 类型另外支持 `metadata`，但 `org.spawn` / `org.configure` 暴露给模型的 JSON Schema 未列出该字段。

---

## 3. 能力清单与运行时约束

| 工具 | 参数 | 结果 / 约束 |
| --- | --- | --- |
| `org.list` | `id?` | `readOnly`；无 `id`：返回紧凑名单（`id`/`name`/`model`/`hasBrief?`/`writablePaths?`/`status`/`parentId`、能力名、可转授能力名、`contacts`、截断的 `note` 与 `lastError`），不含 `instructions`/`history`；有 `id`（支持唯一存活名）：该成员完整 spec（含完整 `brief`/`instructions`，去掉 `history`）。不做局部联系人可见性过滤 |
| `org.spawn` | `name, instructions, model, capabilities, brief?, writablePaths?, manager?, contacts?, start?, waitFor?, waitMode?, initialMessage?, seedFiles?, gate?, stepBack?` | 返回紧凑成员视图（不回显 `instructions`）；预算耗尽后拒绝；操作方须持有 `org.spawn`，每项子授权须可转授，联系人须存活，受 lifetime `maxMinions` 额度限制；默认连向 `manager`（缺省为操作方）并自动连通 `waitFor` 目标；支持 `start:"standby"` 0-Token 待命、`waitFor`/`waitMode` 自动唤醒、`gate` 门禁及 `stepBack:true` |
| `org.spawn_team` | `brief?, sharedCapabilities?, seedFiles?, members[], linkPeers?, gate?, stepBack?` | 返回 `{members, peersLinked, briefShared?, gateActive?, steppingBack?}`；单次原子批量建队，默认自动将同批小队成员两两双向建联（`linkPeers` 默认为 `true`，传 `false` 可隔离）并自动连通 `waitFor` 上下游；顶层 `brief` 一次声明全队共享目标与接口契约（注入每位船员静态系统提示词最前部以最大化跨成员 KV 前缀缓存命中）；批内成员可在 `contacts`/`manager`/`waitFor` 中任意顺序前向互指；可选顶层 `gate`；`stepBack:true` 建队后立即结束本次唤醒休眠并释放并发槽位 |
| `org.configure` | `targetId, patch`（支持 `name/brief/instructions/model/writablePaths/capabilities/contacts/addCapabilities/addWritablePaths/addContacts/waitFor/waitMode/initialMessage`）`, gate?` | 返回紧凑成员视图；仅限自己或后代；授权仍按**操作方**可转授子集校验；`addCapabilities`/`addWritablePaths`/`addContacts` 以增量方式合并扩权而不覆盖既有权限/领地/联系人（对无写边界限制的成员追加 `addWritablePaths` 仍保持不限；不得与对应全量字段同时传非空值）；`contacts` 替换可选连接，保留直属上下级及任一端仍在等待另一端的连接；`waitFor` 重设依赖并自动连接存活目标，`[]` 取消等待。单独传 `waitMode` 要求已有活跃等待，保留进度；已有结果时切为 `any` 立即结算。与建队相同，允许有独立出口的竞速，拒绝封闭等待环；单改 `initialMessage` 不投递 |
| `org.retire` | `targetId, recursive?` | 返回 `{retired:true, retiredIds?, inProgress?, undelivered?}`：返回被裁撤成员正在处理和仍在排队的消息（每条正文截到 2000 字符）以便转派，并记为 dead letter；仅限自己或后代；中断目标并清理邮箱/联系人；默认只裁撤目标本人，`recursive:true` 时递归裁撤其全部存活后代（跨已退役中间节点仍可达）；裁撤根会停止任务 |
| `org.connect` | `leftId, rightId` | 返回 `{connected:true}`；两端须存活（支持 ID 或唯一名），操作方须管理至少一个端点；添加双向连接 |
| `org.send` | `toId?, toIds?, content, yield?` | 单目标 `{queued:true, recipientStatus, yielding?}`，多播 `{queued:true, recipients, yielding?}`；支持 `toIds` 群发与 `yield:true` 立即休眠，自动附带发件人客观 `touchedFiles`；若发信恰好结单了正在等待自己的对方（`waitFor` / `org.wait`），默认自动 `yield` 休眠避免多余告别步（显式传 `yield:false` 可继续执行）；目标须存活且已连通，允许自发消息 |
| `org.wait` | `minionIds?, mode?` | 返回 `{waiting, pending, settled?}`；等待指定成员（缺省为运行/排队/等待中或有未读末轮回复的直接子成员）落定；`mode:"all"`（默认）全部落定后批量唤醒，`mode:"any"` 首个落定即唤醒并附 `[Still active: ...]`；自动透传末轮回复与 `touchedFiles`；按调用者去重，已落定的未读回复可通过 `settled` 直接返回，不需再唤醒原成员 |
| `org.ask_user` | `question` | 返回 `{waitingForUser:true}`；任何持有者均可发起，不限根成员；保持提问者 `waiting` 状态、暂停运行并合作式中断活动 turn |
| `org.complete` | `output` | 返回 `{delivered:true}`；任何持有者均可交付，不限根成员；成功即结束整个任务并取消其他进行中的执行，向等待中的同伴报告子任务结果应用不带工具调用的普通回复；若配置了 `AcceptanceGate`（`requiredFiles`/`forbiddenPatterns`/`protectedPaths`/`command`），先自动全量校验，未通过则抛出违规项列表打回修补 |
| `cap.activate` | `bundle?, names?` | 可选（仅存在 `bundle` 能力时注册）；将已持有但标记 `deferred:true` 的能力包或工具名激活，使下一步加载其完整 schema |
| `org.notify_user` | `message` | 可选非阻塞通知能力（`createNotifyUserCapability`）；发出 `user.notify` 事件而不中断或等待回复 |
| `org.snapshot` | `label?` | 返回 `{id}`；捕获共享工作区快照；无目标成员参数 |
| `org.diff` | `snapshotId` | `readOnly`；返回 `{diff}`（A/M/D 摘要，不是完整 patch） |
| `org.restore` | `snapshotId, lesson, targetId?, scope?, paths?` | 返回 `{restored:true, historyReset:true, restoredPaths?}`；`targetId` 默认操作方；默认 `scope:"all"` 恢复整个工作区并重置 CAS，传 `scope:"target"`（按 `targetId` 的 `touchedFiles`）或显式 `paths` 时仅局部恢复指定路径并只清理相关 CAS 与目标读缓存，避免误伤并行队友产物；随后重置目标历史/邮箱并投递 `lesson` |

字符串辅助检查要求非空/非空白，但保留原文本。`org.spawn` 要求 `capabilities` 为数组；`org.configure` 要求 `patch` 为非数组对象。为兼容会填充全部可选 Schema 占位默认值（`null`、`""`、`[]`）的模型/网关，工具入口对可选字段做容错归一：`org.configure` 忽略空 `name`/`model`/`instructions`/`initialMessage`/`waitMode` 占位，且在目标当前无活跃等待时将 `waitFor: []` 视为无操作；`gate` 中空 `command: ""` 视为未传，全空占位门禁视为无操作（`clear: true` 优先清除）；`org.wait` 的 `minionIds: []` 回退为等待直接子成员；`cap.activate` 的 `names: []` 与 `bundle` 共存时忽略空数组。所有调用均须经过 `context.invoke()`，直接持有 `RuntimePort` 不代表具备绕过能力校验的特权。

---

## 4. 快照恢复作用域边界

**注意默认全局恢复与局部恢复的区别**：`org.snapshot` 对整个共享工作区目录抓拍；`org.restore` 默认（`scope:"all"`）会恢复整个共享工作区，**在并行团队中建议传 `scope:"target"` 或显式 `paths`**，仅回滚目标成员触碰的文件而不覆盖并行队友产物。其他并发成员的写入仍无全局 OS 文件锁。

`noop` 模式的 `restore` 不修改任何文件，但经 `org.restore` 调用时仍会重置目标历史、发送 `lesson` 并触发 `snapshot.restored` 事件。`git-shadow` 的排除项、保留配额、Git 对象写入与非原子边界详见 [工作区与快照参考](WORKSPACE_SNAPSHOTS.md)。
