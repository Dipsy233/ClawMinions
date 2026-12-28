# 组织与快照能力参考

实现：[`src/capabilities/org/index.ts`](../../src/capabilities/org/index.ts)。通过 `CapabilityRegistry` 与 `RuntimePort` 鉴权，无绕过权限校验的旁路。JSON Schema 仅用于向模型描述参数，**无通用 Schema 运行时校验器**，实际边界由执行函数与 `Runtime` 校验。

---

## 1. 能力装配

- [`createOrgCapabilities(snapshot?, options?)`](../../src/capabilities/org/index.ts)：默认注册 **9 个**无点号短名能力（`members`、`spawn`、`spawn_team`、`configure`、`retire`、`connect`、`send`、`sleep`、`wait`）；传入 `SnapshotAdapter` 时追加 `snapshot`、`diff`、`restore` 共 **12 个**（CLI 在 `noop` 模式下不传，节省 Schema Token）。通过 `Capability.aliases` 向下兼容 `org.*` / `org__*` 旧名。
- [`createDiscoveryCapability()`](../../src/capabilities/org/index.ts)：`activate_tools`（兼容 `cap.activate`），存在 `bundle` 能力包时注册，用于激活 `deferred: true` 工具。
- [`createNotifyUserCapability()`](../../src/capabilities/org/index.ts)：`notify_user`（兼容 `org.notify_user`），可选非阻塞通知，发出 `user.notify`。
- [`bindCapabilityPort`](../../src/core/runtime/capability-port.ts) 将能力运行端口绑定到当前成员和 wake；不能代他人操作、注入 `sendFromUser`，也不能在旧 wake 结束后继续使用。`list`/`get` 仅返回成员元数据；错误原文只对本人和直属管理者可见。
- 标准成员自带已启用的 `sleep`。`spawn` 和 `spawn_team` 可省略 `capabilities` 或传 `[]`，无需在成员或团队授权中列出 `sleep`。显式指定仍兼容，`configure` 替换授权也会保留此操作。普通投递、模型回复和 `stepBack` 都不能替代正常 `sleep`。
- 未配置 `promptFile` 的新运行中，标准成员也自带已启用的内置 `send`。`spawn`、`spawn_team` 和 `configure` 替换授权均可省略该项。默认授权不可转授，显式可转授授权仍须校验。收件人仍须明确指定且已连通，`"user"` 联系权仍需单独授权，由领队自行决定是否分享及如何交付。未启用该默认值的自定义运行和旧档仍按原授权使用 `send`。
- `send.sleep` 是模型调用的可选布尔参数，默认 `false`。`LlmRunner` 在同一工具调用内依次经 `context.invoke` 授权投递和休眠。未启用 `sleep` 时隐藏该选项，伪造 `true` 则在投递前拒绝。全部投递成功后才申请正常休眠，跳过本响应的剩余动作，后续来信仍可唤醒。若之前有发送失败，同批后续投递保留，组合和独立休眠均被阻止。已投递但休眠受阻时回执保留 `queued:true`，并给出 `sleeping:false` 和 `sleepError`。最终结算以正常 `minion.sleep` 为准。
- `send.useDraft` 只能显式传 `true`，与 `content` 二选一。同一 wake 内，成员写出完整、无工具调用且非空白的正文后，仅本人可在下一次模型响应中用 `send({ to, useDraft:true, sleep:true })` 原样投递并休眠，省略 `sleep` 可继续工作。首次尝试即消耗草稿，失败后可改用 `content` 纠正。未使用的草稿随该响应失效。临时提醒不写入历史，工具参数不重复正文。发给队友时保留所有空白和换行，文件变更提示留给下次普通投递。
- 默认**不注册**旧式 `org.ask_user` / `org.complete` 工具；与用户沟通统一通过 `"user"` 联系端点 + `send` 完成。

---

## 2. 能力契约速查

| 工具 | 关键参数 | 行为与约束 |
| :--- | :--- | :--- |
| `members` | `member?`（兼容 `id`） | `readOnly`；无参数返回紧凑名单（不含 `instructions`/`history`）；传成员唯一名或 ID 返回完整 spec（不含 `history`/`compact`） |
| `spawn` | `name, instructions, model, capabilities?, brief?, writablePaths?, manager?, contacts?, start?, waitFor?, waitMode?, initialMessage?, seedFiles?, stepBack?` | 单人建队。与批量建队均只存储声明的成员规格，不接受直接写入 `standby`、`lastError` 等运行状态。转授的能力必须由操作方以 `delegable: true` 持有。默认连向 `manager`（缺省操作方）及 `waitFor`。`start:"standby"` 0-Token 待命。`stepBack:true` 建后让出，不产生正常 `sleep` 结算 |
| `spawn_team` | `brief?, sharedCapabilities?, seedFiles?, members[], linkPeers?, stepBack?` | 原子批量建队（含提前校验 `initialMessage` 为字符串）；`brief` 注入全员静态系统提示词首部；`sharedCapabilities` 授予共用不可转授工具（成员可省略 `capabilities`）；`linkPeers` 默认 `true`；成员可前向互指；仅 `stepBack` 不自动分享 `"user"` 联系权（须在 `contacts` 显式写 `"user"`） |
| `configure` | `member, patch`（兼容 `targetId`） | 仅限自己或后代；支持全量字段及增量 `addCapabilities`/`addWritablePaths`/`addContacts`（非空增量不可与对应全量字段混传）；保留原有能力与 `"user"` 联系无需重新转授，新增或修改仍须鉴权；`contacts` 保留直属上下级与活跃等待边；单独切换 `waitMode` 沿用原等待进度；切为 `any` 时如已有目标在本次等待中正常 `sleep` 则立即结算，不计入建边时的闲置快照或单纯来信 |
| `retire` | `member, recursive?`（兼容 `targetId`） | 仅限自己或后代；默认只裁撤指定成员，`recursive:true` 递归裁撤后代；返还排队/进行中消息（正文截 2000 字符）并记 `dead_letter` |
| `connect` | `leftId, rightId` | 须管理至少一端（连 `"user"` 须自身已连通 `"user"`）；建立双向信箱连接 |
| `send` | `to, content` 或 `to, useDraft:true`，可选 `attachments?, sleep?` | 明确指定 `to`，支持 ID、唯一名、数组或 `"user"`。收件人先整批校验，同一成员的 ID 和名称仅投递一次。`attachments`（工作区图片相对路径或 `attachment://<sha256>.<ext>` 数组）经 `AttachmentResolver.inspect` 校验 PNG/JPEG/GIF/WebP 后作为惰性 `AttachmentRef[]` 元数据随信投递（零 base64）。普通发送自动附带 `touchedFiles`。默认只投递。模型同时持有已启用的 `send` 和 `sleep` 时可用 `sleep:true`，也可在同一响应先 `send` 再 `sleep`。两种写法都无需额外请求。 |
| `sleep` | — | 正常结束调用者当前 wake；不结束整个团队运行，后续 mailbox 消息可再次唤醒成员。失败、停止等异常 wake 结束不视为正常完成。 |
| `wait` | `members?, mode?`（兼容 `minionIds`） | `members` 省略或为 `[]` 时使用 `minionIds`；限可管理或已连接的成员，缺省等待直接子成员；`mode:"all"`（默认）或 `"any"`；建边时目标若无未完成工作可立即返回状态；已建等待按目标 wake 的正常 `sleep` 一次性结算，不携带普通文本摘要。等待期间队友和用户来信只入箱；相关依赖失败时，负责该成员的管理者可先处理故障，原等待进度暂存，可重新调用 `wait` 替换等待。 |
| `activate_tools` | `bundle?, names?` | 激活已持有的 `deferred: true` 能力，使其从下一步进入模型 Schema |
| `snapshot` / `diff` | `label?` / `snapshotId` | 仅挂载快照适配器时可用；`diff` 为 `readOnly`，返回路径级 `A/M/D` 摘要 |
| `restore` | `snapshotId, lesson, targetId?, scope?, paths?` | 先校验管理权与恢复工作区，再重置目标历史/邮箱并投递 `lesson`；并行团队建议传 `scope:"target"` 或显式 `paths`，避免覆盖队友产物；`paths: []` 与已退役目标会被拒绝，不能回退为全量恢复 |

- **`seedFiles` 预载**：支持字符串路径或 `{ path, startLine?, endLine? }`，在建队时注入 `initialMessage`（单片段上限 4,000 字符、单成员合计 12,000 字符）；无 `waitFor` 的纯 `standby` 成员不收团队级 `seedFiles`；接入 `WorkspaceTrackerPort` 时为各成员独立登记 CAS 已读版本。
- **容错归一**：严格 Schema 网关填充的 `""`/`[]`/`null` 占位参数按对应字段处理：`configure` 可忽略部分空串，`waitFor: []` 显式清除等待，`wait` 空列表回退到直接子成员；`restore` 的 `paths: []` 仍会报错。
