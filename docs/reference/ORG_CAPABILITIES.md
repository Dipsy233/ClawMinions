# 组织与快照能力参考

实现：[`src/capabilities/org/index.ts`](../../src/capabilities/org/index.ts)。通过 `CapabilityRegistry` 与 `RuntimePort` 鉴权，无绕过权限校验的旁路。JSON Schema 仅用于向模型描述参数，**无通用 Schema 运行时校验器**，实际边界由执行函数与 `Runtime` 校验。

---

## 1. 能力装配

- [`createOrgCapabilities(snapshot?, options?)`](../../src/capabilities/org/index.ts)：默认注册 **9 个**无点号短名能力（`members`、`spawn`、`spawn_team`、`configure`、`retire`、`connect`、`send`、`sleep`、`wait`）；传入 `SnapshotAdapter` 时追加 `snapshot`、`diff`、`restore` 共 **12 个**（CLI 在 `noop` 模式下不传，节省 Schema Token）。通过 `Capability.aliases` 向下兼容 `org.*` / `org__*` 旧名。
- [`createDiscoveryCapability()`](../../src/capabilities/org/index.ts)：`activate_tools`（兼容 `cap.activate`），存在 `bundle` 能力包时注册，用于激活 `deferred: true` 工具。
- [`createNotifyUserCapability()`](../../src/capabilities/org/index.ts)：`notify_user`（兼容 `org.notify_user`），可选非阻塞通知，发出 `user.notify`。
- 默认**不注册**旧式 `org.ask_user` / `org.complete` 工具；与用户沟通统一通过 `"user"` 联系端点 + `send` 完成。

---

## 2. 能力契约速查

| 工具 | 关键参数 | 行为与约束 |
| :--- | :--- | :--- |
| `members` | `member?`（兼容 `id`） | `readOnly`；无参数返回紧凑名单（不含 `instructions`/`history`）；传成员唯一名或 ID 返回完整 spec（不含 `history`/`compact`） |
| `spawn` | `name, instructions, model, capabilities, brief?, writablePaths?, manager?, contacts?, start?, waitFor?, waitMode?, initialMessage?, seedFiles?, stepBack?` | 单人建队；能力必须由操作方以 `delegable: true` 持有；默认连向 `manager`（缺省操作方）及 `waitFor`；`start:"standby"` 0-Token 待命；`stepBack:true` 建后即休眠 |
| `spawn_team` | `brief?, sharedCapabilities?, seedFiles?, members[], linkPeers?, stepBack?` | 原子批量建队；`brief` 注入全员静态系统提示词首部；`sharedCapabilities` 授予共用不可转授工具（成员可省略 `capabilities`）；`linkPeers` 默认 `true`；成员可前向互指；仅 `stepBack` 不自动分享 `"user"` 联系权（须在 `contacts` 显式写 `"user"`） |
| `configure` | `targetId, patch` | 仅限自己或后代；支持全量字段及增量 `addCapabilities`/`addWritablePaths`/`addContacts`（不可与对应全量非空字段混传）；`contacts` 保留直属上下级与活跃等待边；支持独立切换 `waitMode` |
| `retire` | `targetId, recursive?` | 仅限自己或后代；默认裁撤本人，`recursive:true` 递归裁撤后代；返还排队/进行中消息（正文截 2000 字符）并记 `dead_letter` |
| `connect` | `leftId, rightId` | 须管理至少一端（连 `"user"` 须自身已连通 `"user"`）；建立双向信箱连接 |
| `send` | `to, content, attachments?` | `to` 支持 ID、唯一名、数组或 `"user"`；可选 `attachments`（工作区图片相对路径或 `attachment://<sha256>.<ext>` 数组）经 `AttachmentResolver.inspect` 校验 PNG/JPEG/GIF/WebP 后作为惰性 `AttachmentRef[]` 元数据随信投递（零 base64）；自动附带客观 `touchedFiles`。发送只入箱，不代表成员 wake 已结束，也不结算 wait。 |
| `sleep` | — | 正常结束调用者当前 wake；不结束整个团队运行，后续 mailbox 消息可再次唤醒成员。失败、停止等异常 wake 结束不视为正常完成。 |
| `wait` | `minionIds?, mode?` | 缺省等待未落定或有未读消息的直接子成员；`mode:"all"`（默认）或 `"any"`；等待按成员正常 wake 完成结算，而非按普通文本或 mailbox send。 |
| `activate_tools` | `bundle?, names?` | 激活已持有的 `deferred: true` 能力，使其从下一步进入模型 Schema |
| `snapshot` / `diff` | `label?` / `snapshotId` | 仅挂载快照适配器时可用；`diff` 为 `readOnly`，返回路径级 `A/M/D` 摘要 |
| `restore` | `snapshotId, lesson, targetId?, scope?, paths?` | 先校验管理权与恢复工作区，再重置目标历史/邮箱并投递 `lesson`；并行团队建议传 `scope:"target"` 或显式 `paths`，避免覆盖队友产物 |

- **`seedFiles` 预载**：支持字符串路径或 `{ path, startLine?, endLine? }`，在建队时注入 `initialMessage`（单片段上限 4,000 字符、单成员合计 12,000 字符）；无 `waitFor` 的纯 `standby` 成员不收团队级 `seedFiles`；接入 `WorkspaceTracker` 时为各成员独立登记 CAS 已读版本。
- **容错归一**：对严格 Schema 网关填充的 `""`/`[]`/`null` 占位参数（如 `configure` 空字符串、`waitFor: []`、`wait` 的 `minionIds: []` 等）自动忽略或回退，同时保留真实错误校验。
