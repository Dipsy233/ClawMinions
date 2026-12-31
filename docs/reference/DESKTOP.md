# 桌面端（Tauri v2）参考

Tauri v2 + React 19 桌面前端。面向用户的使用说明与打包命令见 [`desktop/README.md`](../../desktop/README.md)；本文只描述**代码结构与模块边界**，供接手开发时定位改动点。

---

## 1. 三条进程与一条协议

```text
React 19 前端 (desktop/src/)
        ↕  invoke('...') / listen('...')       Tauri IPC
Rust 宿主 (desktop/src-tauri/src/)
        ↕  stdin/stdout NDJSON                 桥接协议（长期存活）
Node 长期 Host (desktop/bridge/server.mjs + workspaces/workspace-host.mjs)
   ├── 持久 LAN HTTP/SSE 网关 (desktop/bridge/lan/)
   └── 懒加载单工作区 Worker 子进程池 (desktop/bridge/workspaces/workspace-worker.mjs)
        ↕  同进程 import
共享后端 (SDK openBackend → src/backend/index.ts)
```

关键点：

- **长期 Host 与工作区运行时解耦**：Rust 宿主（`desktop/src-tauri/src/lib.rs`）启动一次 `desktop/bridge/server.mjs` 并长期保活；普通切换工作区通过 Host RPC `selectWorkspace` 完成，**绝不重启 Node Host**，因此 LAN 网关（端口、配对码、已配对 Token、移动端 SSE 流）和其它工作区后台运行的会话均保持存活。仅在首次启动、进程异常退出重连（`forceRestart: true`）或关闭应用时启停 Host。
- **Opaque `workspaceKey` / `sessionKey` 与服务端注册表**：[`workspace-host.mjs`](../../desktop/bridge/workspaces/workspace-host.mjs) 维护服务端 `WorkspaceRegistry`，为每个已登记工作区生成确定性不透明 `workspaceKey`（`ws_<sha256[:16]>`）及完整会话身份 `sessionKey`（`${workspaceKey}__${runId}`）。桌面前端启动后通过 `registerWorkspaces` / `listWorkspacesRuns` 同步已知工作区，使待机态手机即可查询全部历史；空闲工作区只读列表/快照/删除优先直读磁盘，仅在需要运行态交互时按需拉起 [`workspace-worker.mjs`](../../desktop/bridge/workspaces/workspace-worker.mjs)，且绝不抢占 PC 当前聚焦工作区。
- **项目历史**：`listWorkspacesRuns(workspaces, limits?)` 按工作区路径指定独立读取上限，默认 12 条，多读一条判断 `WorkspaceRunGroup.hasMore`。活动工作区经 Worker 读索引，冷工作区直读；不改变 LAN 列表。`SessionRail` 按项目最近更新时间降序、项目内置顶优先，再按会话更新时间降序。初始及每次展开 5 条，已加载的置顶、当前、后台运行项额外保留。分组读取失败标记 `historyError: true`，界面按工作区保留上次成功的会话及 `hasMore`，可按原深度重试；成功的空页仍清空。项目匹配优先比较双方的 `workspaceKey`，缺键时才比较路径（Windows 盘符和 UNC 路径忽略大小写，POSIX 路径区分大小写）。
- `sendFromUser`（运行中）与 `continueRun`（续跑）均支持单选 `targetId` 或多选 `targetIds: string[]`，二者互斥。多选用一次 RPC 提交非空列表，保序去重并整体校验，任一目标无效则全部不投递；不在前端循环调用续跑。附件与会话路由沿用单选契约，回答待答问题仍经 `replyQuestion`。
- `continueRun`、`replyQuestion` 分别经 `submitContinuation`、`submitAnswer` 等待运行时受理，不等待整轮模型执行结束。提交回答前复核渲染时的 `questionKey` 和运行 ID，避免把旧草稿发送给新问题。桌面和移动端消息引用头写原作者的成员句柄，缺失或含换行、右方括号时回退到 ID；引用用户写 `user`，不写界面显示名。收件人独立使用目标 ID。受理前拒绝走 RPC 错误，保留草稿并释放本次答题占用；后续执行失败通过 `bridge_error` 帧报告，账本写入失败另发临时 `runtime.persistence_error`。多人同时提问时显示完整提问者列表，任一提问者房间均可统一回答。桥接按各端实际显示的题文比对（LAN 使用脱敏文本），同一会话和提问事件共用一个答题占用。
- **stdout 专用于 NDJSON**。`server.mjs` 与 `workspace-worker.mjs` 顶部均将 `console.log` 重定向到 stderr，避免污染协议帧；`WorkspaceWorker` 通过串行 `lineQueue` 保证 RPC 响应与后续事件的严格顺序。

### 桥接服务归属

`desktop/bridge/server.mjs` 负责长期 Host 装配、stdio 帧投影、订阅过滤和持久服务生命周期。Host 与 Worker 共用 [`bootstrap.mjs`](../../desktop/bridge/bootstrap.mjs) 解析 `--workspace` / `--cli-entry`、定位 SDK 并检查 `openBackend` 导出；只有 Worker 打开后端。

| 目录 | 主要入口 | 职责 |
| :--- | :--- | :--- |
| `workspaces/` | [`workspace-host.mjs`](../../desktop/bridge/workspaces/workspace-host.mjs)、[`workspace-worker.mjs`](../../desktop/bridge/workspaces/workspace-worker.mjs) | 注册表、不透明身份、懒加载子进程池；单工作区 Worker 直接打开共享后端 |
| `rpc/` | [`rpc-handlers.mjs`](../../desktop/bridge/rpc/rpc-handlers.mjs)、[`model-profiles.mjs`](../../desktop/bridge/rpc/model-profiles.mjs) | 路由、答题占用与更新通知；模型配置文件按作用域查找，读写优先调用 SDK，缺少相应接口时走本地兼容逻辑；`remote-models.mjs` 拉取远端模型 |
| `lan/` | [`index.mjs`](../../desktop/bridge/lan/index.mjs)、[`lan-rpc.mjs`](../../desktop/bridge/lan/lan-rpc.mjs)、[`lan-projector.mjs`](../../desktop/bridge/lan/lan-projector.mjs) | 持久 HTTP/SSE 网关、受限 RPC 与脱敏投影；`ArtifactRegistry` 按 `sessionKey` 隔离产物 |
| `media/` | [`attachments.mjs`](../../desktop/bridge/media/attachments.mjs)、[`desktop-media.mjs`](../../desktop/bridge/media/desktop-media.mjs) | 图片魔数/尺寸解析、内容寻址暂存、图片和 UTF-8 文本快照的校验与本机媒体传输 |
| `files/` | [`workspace-files.mjs`](../../desktop/bridge/files/workspace-files.mjs) | 工作区安全路径、文件/Git 操作；`event-reader.mjs` 读取事件，`member-profile.mjs` 读取成员资料 |

- **桌面 RPC**：`registerWorkspaces`/`unregisterWorkspace`/`selectWorkspace`/`subscribeRun`/`getRunSnapshot`/`startGoal`/`stopMinion`/`retryMinion`/`compactMinion`/`exportRunArchive`/`importRunArchive`/`saveModelProfile`/`getPluginConfig`/`updatePluginConfig`/`createPluginScaffold`/`runPluginCommand`/`expandSkillCommand`（兼容 `expandSkill`）/`getFileDiff`/`exportTraceReport`/`checkForUpdates` 以及仅限本地桌面的 `attachment.stageFile`/`attachment.stagePath`/`attachment.stageBytes`/`attachment.resolvePath`/`attachment.read`/`attachment.openMedia`。工作区图片和外部图片一样先暂存。预览通过本机媒体票据访问 `GET /image?uri=…&sha256=…`；旧工作区图片路径须提交匹配的哈希，转发时用校验过的字节重新暂存。文本仅支持 `attachment://<sha256>.txt` 快照（`text/plain`），不提供普通文本路径读取。`startGoal`/`startNewSession`/`continueRun`/`replyQuestion`/`sendFromUser` 均转发校验后的惰性 `AttachmentRef[]`，并支持显式 `sessionKey`/`workspaceKey` 路由。新增 RPC 必须同步 `rpc/rpc-handlers.mjs`、`desktop/src/bridge/transport.ts`、`desktop/src/bridge/types.ts`；对 LAN 开放时再同步 `lan/lan-rpc.mjs`。
- **早期聊天**：桌面和 LAN（`POST /v1/rpc`）共用 `getRunHistory({ runId, workspaceKey?, sessionKey?, beforeSeq, limit? })`，返回 `{ runId, workspaceKey?, sessionKey?, events, hasMore }`。`beforeSeq` 是首条保留的持久事件序号，不是界面条目号或 SSE 序号。[读取器](../../desktop/bridge/files/run-history.mjs) 流式扫描目标账本，按恢复规则从 1 归一化有效非临时事件（保留更大的已有序号），仅返回严格早于游标的最近一页聊天，升序排列，默认 200、最多 500 条。包含初始目标、非系统 `mailbox.send` 和 `user.message`/`user.question`/`user.resume`/`user.notify`；LAN 仍执行事件脱敏和附件授权。不读取状态、不启动 Worker、不变更订阅；`hasMore` 为真时用本页最早 `seq` 继续。
- **LAN 硬边界**：`POST /v1/rpc` 保持 64 KiB 上限；禁止 `attachment.*` 本地路径 RPC 及 `getPluginConfig`/`updatePluginConfig`/`createPluginScaffold`/`runPluginCommand` 等敏感插件 RPC，并返回 403。图片经 Bearer 鉴权的二进制 `POST /v1/attachments`（≤ 8 MiB）上传，`GET /v1/attachments/:id` 接受编码后的 URI 或暂存 ID，可附 `workspaceKey` 或 `sessionKey`。下载和转发限该工作区已投影或刚上传的引用；只对内容寻址的 URL 开启不可变缓存（`ETag`/`304`），旧图片路径须附 `sha256` 且不缓存。若文本脱敏会改变原文则拒绝访问（403）；SSE/RPC 不传多兆 base64，移动端用 `Authorization` 拉取 `Blob` 生成本地预览 URL，不在 `<img src>` 泄露 Token。脱敏投影保留净化后的 `AttachmentRef[]` 元数据、剥离 `data:` URI；插件状态剥离 `entryPath`、`configSchema`、`uiContributions`、`diagnostics` 及 secret。
- **LAN 设置路由**：手机对模型配置、预算、压缩、资源的读写通过 `workspaceKey` 选择已登记工作区；旧客户端缺省时取请求开始时的电脑焦点。读取原配置和写入共用同一目标，`models_updated` 带工作区键推送，非焦点工作区的更新不替换电脑端快照。
- **LAN 恢复**：只有长期 Host 向 [`lan/preferences.mjs`](../../desktop/bridge/lan/preferences.mjs) 注入 `~/.clawminions/desktop-lan.json`。保存开关、选定的 IPv4 地址和端口、授权设备元数据及令牌摘要，不保存明文令牌或配对码。首次默认关闭；重启按原地址恢复，不回退到全网卡。退出应用保留开关；桌面停用服务不撤销授权，撤销设备是独立操作。独立创建的网关默认无磁盘状态。详见 [LAN 参考](../../desktop/bridge/lan/README.md)。
- **扫码网页入口**：[`lan/mobile-web.mjs`](../../desktop/bridge/lan/mobile-web.mjs) 在鉴权前仅提供 `/`、`/index.html`、品牌图与白名单 `assets/` 编译资源，不开放工作区文件。二维码 `http://<LAN 地址>:<端口>/?pair=<配对码>` 可直接进入移动网页；仅放行已配置来源及该 endpoint 的实际 Origin，配对后 API 仍要求 Bearer Token。开发态需先完成 `mobile/` 依赖安装并构建 `mobile/dist`（`npm --prefix mobile install && npm --prefix mobile run build`），打包时 `prepare-resources.mjs` 会在已安装依赖的前提下构建并将其放入发行资源 `bridge/lan/mobile/`；缺少网页入口时返回 503。模型配置投影保留顶层及别名的 `maxTokens`、思考与流式选项，LAN 保存合并保留未暴露的高级字段。
- **进程收尾**：Worker 启动等待 `ready` 上限为 60 秒。退出时先处理已缓冲的回复，再拒绝未完成请求并清理该工作区的运行状态。Host 默认给 Worker 1.5 秒正常退出时间，强制结束后最多再等 0.5 秒；Tauri 给 Host 3 秒退出时间。
- **两阶段 Fast Ready 与按需流订阅**：工作区 Worker 以 `deferMcp: true` 启动并异步拉取 `git status`，首帧 `ready` 不被外部 MCP/Git 阻塞，就绪后分别经 `models_updated` / `git_updated`（携带 `workspaceKey`）增量推送。前端通过 `subscribeRun({ runId, sessionKey, workspaceKey, sinceSeq })` 声明当前聚焦会话（空画布传 `null`），Host 仅转发匹配 `sessionKey`/`runId` 的 `event`/`state`/`bridge_error`（跨工作区同名 `runId` 严格隔离），并基于 `sinceSeq` 补发采样间隙增量事件。LAN `/v1/stream` 支持 `?sessionKey=`（兼容 `?runId=`），跳过 `ephemeral`/`model.delta` 写入回放 `ring`，游标溢出时显式下发 `event: resync_required`。

### Worker SDK 与生命周期契约

- Worker 直接调用公共 SDK 的 `openBackend({ workspace, deferPreflight: true, deferMcp: true, bufferInitialEvents: true })`，使用返回的 `backend.bridge` 订阅事件并处理 RPC；不进入 CLI 参数解析、TTY/皮肤或插件 TUI，也不提前创建或提交会话。启动维持待命态，续跑/恢复仍由桥接 RPC 惰性触发。
- 先安装事件/状态订阅，再发送不含 Git 阻塞的 `ready`；MCP 和 Git 随后增量更新。`bufferInitialEvents` 仅是后端初始事件缓冲，不代替全会话回放；Worker 保持优先使用 `onRunEvent`/`onRunState`，不重复订阅。
- stdin EOF 或 `shutdown` 先关闭输入并退订；正常返回后调用 `backend.close('Interrupted by user')`，`finally` 始终调用 `backend.close('CLI shutdown')`。`close` 幂等，负责停止/排空会话、刷新运行索引并清理 MCP/插件资源；启动或服务异常仍发 fatal `bridge_error` 并以非零状态退出。
- **旧参数名兼容，不再调用 CLI**：`--cli-entry <path>`（含 `--cli-entry=...`）和 `CLAW_CLI_ENTRY` 保留名称，但其值现在必须指向导出 `openBackend` 的公共 SDK ESM 模块；`CLAWMINIONS_SDK_PATH` 同样可指定 SDK。优先级为显式参数、`CLAW_CLI_ENTRY`、`CLAWMINIONS_SDK_PATH`、打包/开发资源中的 `clawminions-sdk.mjs`、仓库 `dist/index.js`。仅导出 `main` 的 CLI 模块不受支持，也不再回退 `dist/cli/index.js`。

---

## 2. 前端分层（`desktop/src/`）

前端按业务职责聚合组件、状态和专属样式；不再以 `components/`、`hooks/`、`lib/` 分散同一功能。共享展示实现直接从 `@claw-view` / `@claw-web` 导入，不保留只转发共享模块的本地文件。

| 目录 / 入口 | 职责与主要定位点 |
| :--- | :--- |
| [`main.tsx`](../../desktop/src/main.tsx)、[`App.tsx`](../../desktop/src/App.tsx) | React 挂载、应用装配与功能连接；模型配置和扩展中心保留各自独立的懒加载入口 |
| [`shell/`](../../desktop/src/shell/) | 工作台骨架 `TopBar` / `NavDock` / `FooterBar`、全局 `CommandPalette` 与斜杠命令注册、`Modals` 薄壳、布局 / 快捷键 / 提示计时 |
| [`bridge/`](../../desktop/src/bridge/) | Tauri 传输 `transport.ts`、协议类型 `types.ts`、连接状态机 `bridgeSession.ts`、连接 / 帧投影 / `RunView` 更新钩子；与 Node Host 的 RPC 对齐 |
| [`features/chat/`](../../desktop/src/features/chat/) | 房间 / 成员列表、消息气泡、输入与定向收件、过程跟踪、团队资料、草稿、历史与发送动作，以及专属样式 |
| [`features/models/`](../../desktop/src/features/models/) | 模型配置编排、列表 / 表单和远端模型选择；字段转换来自 `@claw-web/lib/modelDraft` |
| [`features/artifacts/`](../../desktop/src/features/artifacts/) | `WorkDrawer`、文件清单与变更、`LedgerView`、工作区文件请求和失效控制 |
| [`features/extensions/`](../../desktop/src/features/extensions/) | 插件 / MCP / 技能管理、配置草稿、脚手架与声明式槽位；`slots.ts` 可供底栏独立消费 |
| [`features/sessions/`](../../desktop/src/features/sessions/) | 项目 / 会话列表、历史弹窗、登记 / 切换 / 归档、当前身份上下文及工作区身份比较；[`useRecentRuns.ts`](../../desktop/src/features/sessions/useRecentRuns.ts) 统一刷新本工作区的 `/resume` 候选。切换工作区、收到列表推送、删除会话或再次刷新后，旧请求的结果不再生效 |
| [`features/settings/`](../../desktop/src/features/settings/) | 偏好、预算、压缩、设置作用域、LAN 接入 / 二维码、关于与更新检查；模型和扩展配置仍归各自功能 |
| [`ui/`](../../desktop/src/ui/) | 桌面复用的 `Dialog`、`PaneGrip`、`FormSelects`、`BrandLogo`、`DiffViewer`、`AttachmentCards`、可见性动画和活动时钟，不编排业务流程 |
| [`src/presentation/`](../../src/presentation/)（别名入口） | 共享视图、头像 / Markdown / 图标等 Web 组件，以及聊天投影、滚动状态机、格式化、图片缩放、偏好 / 主题 / 提示音，详见[展示层参考](PRESENTATION.md) |
| [`styles/`](../../desktop/src/styles/) | 跨功能的应用基础、消息展示、工作台布局、导航坞与动效；专属 CSS 与功能就近放置，原入口和加载顺序不变 |

### 聊天模块（`features/chat/`）

`ChatPane.tsx` 按职责拆为薄编排壳与内聚子模块：

| 文件 | 职责 |
| :--- | :--- |
| [`ChatPane.tsx`](../../desktop/src/features/chat/ChatPane.tsx) | **编排层**：房间归一、草稿/搜索/滚动锚点状态、选择渲染器 |
| [`types.ts`](../../desktop/src/features/chat/types.ts) | `ChatPaneProps`、`Conversation`、`RoomMember` 与纯判定函数 |
| [`RoomShell.tsx`](../../desktop/src/features/chat/RoomShell.tsx) | 房间骨架：将团队和资料入口挂载到成员列表的操作区（左侧列表模式下位于对话上方），管理成员筛选条、搜索条、滚动区、未读浮标与顶部状态横幅 |
| [`LiveRoom.tsx`](../../desktop/src/features/chat/LiveRoom.tsx) | 实时 `RunView` → `Conversation` 的纯投影 |
| [`useRoomHistory.ts`](../../desktop/src/features/chat/useRoomHistory.ts) / [`useEarlierMessages.ts`](../../desktop/src/features/chat/useEarlierMessages.ts) | 分页挂载与定位 / 读取并前插同一会话的早期聊天页 |
| [`liveRoomFocus.ts`](../../desktop/src/features/chat/liveRoomFocus.ts) | 实时房间焦点/重试目标推导（含 `stopped`/失败态 `retryMemberId` 顶部横幅「原地重试」动作） |
| [`LiveAnswer.tsx`](../../desktop/src/features/chat/LiveAnswer.tsx) | 待答问题的输入框（仅持有本地草稿） |
| [`FeedEntry.tsx`](../../desktop/src/features/chat/FeedEntry.tsx) / [`ProcessGroup.tsx`](../../desktop/src/features/chat/ProcessGroup.tsx) | 气泡项与连续过程聚合组渲染原子 |

**数据流**：`ChatPane` 归一房间与筛选参数 → `buildLiveConversation` 将实时 `RunView` 投影为 `Conversation` 对象 → `RoomShell` 渲染骨架。

**等待与重试**：等待进度使用共享视图的 `formatWaitProgress`，按目标本轮正常结束结算，不按消息数、成员当前是否空闲或退役推断。停止和失败优先于尚未结算的协同等待展示。成员栏、错误气泡、暂停提示和 `/retry` 使用 `Member.retryable` 筛选，最终由运行时校验。`retryMinion` 在 Worker 和 Host 两层均等待运行时受理，返回真实 `minionId`，拒绝直接返回 RPC 错误，不等整轮执行完成。

**聊天展示**：聊天气泡、`@` 候选与成员资料展示姓名、消息原文、收件人身份胶囊和路由，不添加角色、通信通道或消息语义装饰徽标。真实成员状态、错误与私有草稿标识保留；「用户收件」筛选仅匹配实际发给 `user` 的消息。只有当前待答问题能通过回答框提交，加载旧问题不改变待答状态。

**回看与定位**：本地每页 60 条，滚动窗口最多 240 条；翻到已加载记录顶部后可按页读取更早的聊天，直到会话开头。搜索栏也可「查找更早」，没有匹配时仍可续页，失败可重试。前插保留阅读锚点或当前搜索命中，不计为新消息。切换房间、会话、工作区或断连后丢弃在途结果。引用卡片可定位至当前列表已加载的原消息（含合并发送行）；引用头优先用持久事件号 `#e123`，兼容旧的本地条目号 `#3`。

**普通消息输入框**：默认一行，随内容换行增高，含引用、图片预览和提示的外壳不超过窗口高度的 50%，超出后在框内滚动。点击 `＋` 可选命令或添加图片；仍支持 `/`、`#` 和粘贴图片。点击左侧 `@姓名` 或输入 `@` 可选择收件人，多选时显示首人和 `+N`，悬停可见完整名单。

**拖入文件**：[`useComposerFiles.ts`](../../desktop/src/features/chat/useComposerFiles.ts) 将原生物理坐标换算为 CSS 像素，只处理输入框内的释放。收件人有效、空稿且暂存期间草稿与目标未变才直接发送，否则仅加入草稿。切换会话、工作区或房间后不接收旧结果。每次最多添加 12 个文件，每条消息至多 12 个附件；按 URI 与内容哈希去重，超限则整批不加入。选取或粘贴图片、回答问题时添加图片均不会自动发送，暂存期间的输入仍保留。图片先暂存为 `AttachmentRef`；普通文件（含拖入的文本文件）由 [`attachment.stageFile`](../../desktop/bridge/media/dropped-files.mjs) 按会话/工作区处理，正文逐行加入 `文件：相对路径`。工作区内直接引用，外部复制至 `.clawminions-uploads/`（目录内 `.gitignore` 忽略所有内容，副本保留以供后续读取）。普通文件限 16 MiB，拒绝目录、链接、隐藏路径、保留目录及命中私密规则的文件；不通过 LAN 传入本机路径。

**收件人**：气泡收件人标签及内嵌头像使用明显的圆角矩形。气泡标签通过 `RecipientActivity` 读取当前 `memberActivity`，历史气泡不需重新构建。`ChatComposer` 选择整行或 Enter 单选收起，点击勾选框、右键或 Space 连续切换（输入 `@` 时用 Ctrl+Space），Esc 收起。输入或粘贴 `@` 前缀后即时展示目标，手选优先，不在提交时二次解析。默认对象已勾选；收件人随草稿保留，空选或含退役对象时需重选。用户发信可以建立直接联系，但不会解除成员对同伴的等待。提交拒绝不清空草稿，提交成功按定向归位偏好处理。聚焦输入时仅显示 `.inbar` 外框。

**回复**：「我的消息」启用自动跟随后，默认收件人取最近明确发给 `user` 的消息发送者（跳过已退役成员），无匹配时回退领队。内部通信、通知和提问不改变默认收件人；开始起草或手选后，来信不改投。「我的消息」和「团队群聊」的普通消息可直接回复发送者，保留草稿正文和附件、清除旧引用；「引用回复」则带上所选摘要。

**未读**：实时房间只在窗口和聊天面板均可见、连接就绪、未筛选且跟随底部时推进已读位置。`ChatPane` 检查页面可见性与阅读位置，`App.markRoomRead` 通过既有 `chatCovered` 门禁拒绝聊天被产物专注阅读、会话浮层或窄屏产物面板遮挡时的写入；返回聊天后恢复。上翻或查找历史期间收到的消息，切换房间后仍保留未读；跳到底部与成员栏使用同一来信计数。

**团队与资料**：[`TeamSidebar`](../../desktop/src/features/chat/TeamSidebar.tsx) 从 `parentId` 构建自上而下的组织树。团队和成员资料共用右侧滑出面板，不改变消息流高度。团队树用原生双轴滚动区，支持从空白处或卡片拖动平移，拖动结束不会误入资料；点击卡片看头像、名称、最初提示词、工具授权与写入边界，再切到成员聊天。`MemberPrompt` 优先读取 `Member.initialInstructions`，缺失时才经本机 `getMemberProfile` 按工作区、会话和成员查找首条 `minion.spawn`。[`member-profile.mjs`](../../desktop/bridge/files/member-profile.mjs) 区分原文、旧版预览、仅存当前值和未记录；LAN 不开放该 RPC，也不投影新增的完整初始指令。

**状态与用量**：成员角标仅 `running`、`retry` 为空心旋转高光环，减少动态效果时不旋转；完成、等待、排队等用实心点。底栏使用自绘 SVG：闪电表示 `getTeamThroughput` 的输出速率，入库图标旁显示累计缓存命中率，最近一次留在悬停提示中。

**成员列表**：`LeftRail` 默认使用顶部图文栏，可在「外观与排版 → 成员列表位置」选择「左侧」。左侧列表按会话入口和成员分组，每行显示头像、姓名、时间、状态或消息预览，并保留草稿、未读、上下文及停止/重试入口。两种位置复用当前房间投影、状态判定与 `RoomDrafts` 订阅；`LeftRail` 内的列表与操作区保持同一 DOM 位置，仅通过 CSS grid 切换布局，不重挂 `ChatPane`。不恢复已删除的并排/精简样式。

**上下文占用**：头像圆环及悬停/聚焦详情使用最近一次模型请求的 `inputTokens`（`usage.lastInput`）展示占用。配置成员所用模型别名的 `contextWindowTokens` 后显示百分比；缺少窗口配置时仍直接显示已知输入 token 数，不借用其他默认模型的窗口。没有输入用量且没有窗口时显示 `--`。历史运行依赖事件回放恢复最近输入用量，仅有累计用量快照不能推算当前上下文。回归：`node --test desktop/tests/unit/context-display.test.mjs`，通过真实 reducer 和 LeftRail SSR 覆盖。

**连接状态机与重连契约**：`bridge/bridgeSession.ts` 通过显式 `BridgePhase`（`booting` / `ready` / `switching_workspace` / `reconnecting` / `error`）区分连接加载态与业务空配置态，未到 `ready` 时绝不触发“缺模型配置 / 0 条历史”的空态引导，避免冷启动闪屏。断连或切换工作区时关闭发送门禁；重连前记录当前 runId 并清空旧视图，收到新桥 `ready` 后通过 `getRunSnapshot` + `subscribeRun(runId, lastSeq)` 恢复原会话并补齐增量事件，严格按 `activeRunId` 隔离后台会话帧（空画布绝不被后台 `state`/`events_batch` 强切焦点）。失败时保留待恢复 runId，显示错误并允许再次重连。历史 `running` 快照在 CLI 中作为 `stopped` 展示，下一条输入通过 `continueRun` 恢复执行；没有活动会话时 `sendFromUser` 必须明确失败。发送分流读取当前 `viewRef`，避免 React 批量渲染尚未刷新时误启动新运行。

### 工作台状态与性能边界

- 普通浏览器没有 Tauri 本机桥接时保持空 `RunView`，明确显示桥接不可用；不生成成员、会话、产物或用量，不接受任务发送和图片上传。本地界面命令与偏好设置仍可使用。

- `bridge/useBridgeConnection.ts` 管理长期 Host 首次启动与订阅生命周期，`bridge/useBridgeFrames.ts` 集中处理桥接帧投影（按 `workspaceKey` / `sessionKey` 严格隔离），`features/sessions/useSessionManager.ts` 管理已知工作区同步登记、无感 `selectWorkspace` 切换（不重启 Host、不中断其他工作区后台运行）、多会话切换与归档导入导出（导出提示明确不含附件原文件，见 [归档边界](TELEMETRY_TRACE.md)），`features/chat/useChatActions.ts` 承载消息发送、单成员控制与斜杠命令（含 `/retry [@成员]`）；回调引用保持最新，卸载后异步恢复不再更新 UI。
- `shell/useToast.ts` 和 `shell/useKeyboardShortcuts.ts` 管理提示计时及单一全局键盘监听；存在 `role="dialog"` 时让出键盘处理，避免同时关闭下层面板。
工作台布局状态收口在 `shell/useWorkbenchLayout.ts`（响应式侧栏、产物抽屉、会话列表、命令面板与焦点恢复）；当前运行/工作区身份与快照代际由 `features/sessions/WorkspaceSessionContext.tsx` 管理，并向工作台子树提供上下文。消息行通过 `FeedEntry` 的局部错误边界隔离异常。聊天历史按页挂载，保留锚点与搜索索引。
- `@claw-web/lib/chatModel` 按 `RunView` 缓存房间投影与未读数；流式 tick 只检查新增项和仍在执行的记录，工具原地完成、历史删除/快照替换会使缓存失效。`ChatPane` 以冻结前缀与活动尾部分开渲染；前缀身份、筛选/展示配置或可见窗口变化时才重新生成历史块，仍不宣称任意事件形状下都是 O(1) 的完整增量投影。
- `ui/useClock.ts` 只在活动指示器挂载时订阅，后台页和减少动态效果时暂停周期刷新；主题样式也尊重减少动态效果，隐藏页暂停装饰动画。
- `features/artifacts/useWorkspaceFiles.ts` 对请求做代际失效。Git 清单刷新核对工作区标识，较新的刷新、工作区载入或实时推送会使旧请求失效。切换文件会重置差异续页状态，切换文件、切换工作区或卸载后均忽略旧差异响应；预览使用有界短期缓存，刷新可绕过缓存，失败显示独立错误而不沿用旧文件内容。
- 聊天搜索可选「含附件」，匹配文件名、说明、URI 和 MIME，不读取文件内容。带附件的消息提供「引用文字」（摘要含附件名称、不带文件）和「转发附件」（只把同工作区的附件引用加入当前草稿，不改收件人、不附原文、不自动发送）。不支持的类型或无版本的旧路径不可预览和转发。文件侧栏按 URI 与内容哈希汇总本会话附件。
- `ui/AttachmentCards.tsx` 的预览通过 `createPortal(..., document.body)` 脱离聊天历史的裁剪、变换与绘制包含块，覆盖整个窗口；工具栏和说明区外的剩余空间用于等比适应横图/竖图，随窗口调整自动重排，不修改图片文件分辨率。默认「适应窗口」不等于原图 1:1；放大后保留拖动浏览、缩放及 `0` 复位，打开时移入焦点，关闭后恢复触发控件。图片卡片进入可视区域后加载；文本快照仅在打开时读取，以纯文本展示前 256 KiB，转发仍为完整文件。加载失败可重试。
- `Dialog` 统一 Esc/Tab、背景关闭和焦点恢复；`CommandPalette` 提供 `/` 命令、`@` 成员动态、`#` 变更文件与跨工作区会话搜索，会话或全局搜索可保留查询并一次为各未读完的项目追加 10 条，失败可单独重试。「聊天记录」将当前查询带入房间搜索。切换范围后焦点回到输入框，方向键选择保持可见，选中项通过 `aria-activedescendant` 关联，减少动效时保留静态标记。`PaneGrip` 支持鼠标、方向键、Home/End 与双击复位并记忆宽度。
- `styles/workbench.css` 定义工作台设计变量、深浅与跟随系统外观、响应式和动效。常规布局低于 1400px 自动收产物，低于 1100px 会话栏改为浮层；窄窗左右面板互斥。顶部成员栏保持横向滚动。`LeftRail` 用 `ResizeObserver` 观察 `.chat-lane`；选择左侧列表时，以扣除会话栏和产物侧栏后的实际可用宽度判断：达到 700px 才显示 282px 宽的左侧列表，不足时临时回到顶部，不改写已保存的偏好。专注阅读时缩窄窗口不会自动关闭产物。
- 桌面界面从 `@claw-web/tokens.css` 取 `--text-xs`、`--text-sm`、`--text-base`、`--text-lg` 四档字号，分别用于辅助信息、次要文字、正文、标题。标准为 12 / 13 / 14 / 17px；切换到紧凑或舒适时，四档随 `--ui-font-size` 同步减或加 1px。代码、Diff 和命令输出仍由 `--code-font-size` 独立缩放。
- `styles/app.css` 的 `--accent-fill` / `--accent-fill-ink` / `--accent-fill-hover` 用于主操作、实底控件和强调图形，四主题在深浅模式均保持鲜亮；`--accent` 用于强调文字及焦点，浅色模式另取较深色。深色左坞 Logo、流式游标等使用 fill；浅色 Logo 在原有容器内使用鲜亮 fill 底色与深色 ink 船形。
- 选中项用 `--accent-soft` 底色，不另加选中描边、侧杠或阴影；内置浅色主题以 `--accent-fill` 混入透明色，避免选中底色被文字色压暗。输入框描边、键盘焦点轮廓与选中态独立。
- 气泡与卡片靠背景分层。`--paper` 上的普通成员气泡和卡片用 `--card-surface`（深色取 `--elev`，浅色取 `--bg`），用户气泡用 `--accent-fill`；`--bg` 上的普通卡片用 `--elev`。原描边需要占位时保留透明边框。
- 语义图形、混底、状态边与光晕使用 `--{g,r,o,b2,p,c,y}-fill`，短状态文字继续使用原短 token；实底文字只在有消费者时配对 ink（`--o-fill-ink`、`--r-fill-ink`）。成员头像的 `--avatar-root-fill` / `--avatar-a0-fill` 至 `--avatar-a5-fill` 别名到对应语义 fill，保留各主题身份避撞，不随主强调色替换领队黄色。时间线、用量条和上下文环同样区分图形色与文字色。
- 正常姓名、引用与身份标签使用中性前景，由头像或标记辨识身份；错误姓名保留红色。需注意提示采用鲜橙标记、淡橙承托与 `--fg` 正文，短警告状态仍用 `--o`，不将整段说明染成棕色；次要操作保持中性描边。

### 产物与真实证据

`WorkDrawer` 集中提供文件清单，不在成员栏重复展示。预览和变更分别保留文件选择，可从变更工具栏直接预览当前文件。专注阅读在原组件上展开，Esc 或「还原侧栏」返回；聊天被遮挡期间不自动推进已读。文件目录、成员筛选和 Git 状态与当前会话触及证据分开显示；成员归属保留多个真实参与者，不把 Git 改动默认算给某个成员。“本次输入后操作”只依据保留的成功 write/edit 结构化参数，不覆盖无法归属的 shell 写入。桥接差异同时覆盖暂存与未暂存内容，干净文件不会伪造成新增；`FileDiffPayload` 提供统计与截断说明，并支持续页读取完整 Git diff；原文回退仍受 1 MiB 上限约束。`DiffViewer` 保留每行缩进及 Prism 内联标记，超长行在差异容器内横滚。预览支持双侧行号、行内变化标记、语言高亮、复制、长文件展开/跳行、Markdown 与沙箱页面；文件入口可反向定位聊天记录。工具结果与文件变更保留各自来源，不按消息内容或时序拼接交付卡。非零退出码独立展示，工具参数预览在原处展开，与工作区 Git 差异入口分开。模型普通文本只在对应成员房间的过程跟踪中显示，不作为聊天消息。模型“测试连接”只调用模型列表接口，不表示推理请求已通过。

### 媒体传输与问题回答并发门禁

Desktop 原生桥接的图片和文本附件预览走独立本地二进制 HTTP 通道：NDJSON 只传暂存 ID 与惰性 `AttachmentRef` 元数据，短期来源绑定 Bearer ticket 用后即清；附件字节不会进入 stdout 帧或 `RunView`。`ui/attachmentPreview.ts` 按工作区、URI 与内容哈希合并并发请求，仅缓存图片 Blob；每个预览自行创建、释放对象 URL。移动端继续使用 LAN 鉴权上传与 Blob 预览。多端回答同一问题时，Host 以问题 ID 原子 claim，只有一个请求获准，过期问题返回冲突。

### 设置作用域

- [`SettingsScope`](../../desktop/src/features/settings/SettingsScope.tsx) 统一「当前项目 / 全局默认」和生效来源，点击来源可展开保存位置。偏好设置按「外观与排版」「对话与通知」分组，配色入口集中在前者。项目仅存显式覆盖，继承全局即清除相应覆盖，不把当前全局值复制成项目配置。偏好设置即时保存于本机 `localStorage`，按工作区路径隔离；没有工作区时只修改全局。
- 模型、预算、压缩、插件配置和资源开关通过 `workspaceKey` 路由。Host 串行化设置写入，全局修改后其他已启动工作区在下次使用时刷新。`getModelSettings`、`getLimitsSettings`、`getResourceSettings` 分别读取选择项、预算和资源两层设置；`switchModelProfile` 与 `toggleResource` 支持 `scope: 'inherit'` 删除项目选择。模型配置文件的保存位置与默认激活选择分开：跨层另存保留源文件，项目同名文件优先。文件规则见 [CLI 配置](CLI_CONFIG.md)。

### 模型配置模块（`features/models/`）

桌面与移动端共享[模型字段转换规则](PRESENTATION.md)：别名显示继承值，保存不将继承固化成覆盖；显式值即使等于默认值也保留。未设全局地址时各别名按自己的协议取默认地址，不从首个别名推断全局端点或凭据。LAN 只给同名别名补回未投影的高级字段和原有凭据；清空别名的 Token 上限恢复继承，显式空密钥仍阻断凭据继承。

| 文件 | 职责 |
| :--- | :--- |
| [`ModelConfigModal.tsx`](../../desktop/src/features/models/ModelConfigModal.tsx) | **编排层**：子视图切换、草稿、busy/确认状态、拉取模型缓存 |
| [`@claw-web/lib/modelDraft`](../../src/presentation/web/lib/modelDraft.ts) | 协议目录、选项表、草稿类型、JSON 文档 ↔ 表单的纯转换 |
| [`ProfileListView.tsx`](../../desktop/src/features/models/ProfileListView.tsx) | 默认模型摘要、可展开的别名、切换/编辑/复制/删除入口 |
| [`ProfileFormView.tsx`](../../desktop/src/features/models/ProfileFormView.tsx) | 新建/编辑表单（连接测试、获取与选择模型、别名覆盖、按需展开高级选项） |

**可测性**：共享 `modelDraft.ts` 无 React 依赖，`rawToFormDraft` / `formDraftToPayload` 是纯函数，可直接单测往返不丢失字段，无需渲染组件。两个视图组件均为受控组件，草稿始终由编排层持有。`ProfileListView` 在已有配置和空列表状态都提供添加入口（已有配置时按钮位于目录摘要右侧，路径按需展开）；`node --test desktop/tests/unit/model-profile-add.test.mjs` 通过 SSR 验证入口。

### 插件与扩展中心模块（`features/extensions/`）

原 `ResourcesModalBody` 升级并拆分为独立懒加载的 `ExtensionsModal` 与内聚子模块（样式位于 `features/extensions/extensions.css`）：

| 文件 | 职责 |
| :--- | :--- |
| [`ExtensionsModal.tsx`](../../desktop/src/features/extensions/ExtensionsModal.tsx) | **编排层**：插件/MCP/技能三标签页切换、搜索筛选、重载、脚手架创建与配置/命令调用状态 |
| [`PluginListPane.tsx`](../../desktop/src/features/extensions/PluginListPane.tsx) | 插件左侧清单（状态徽章、来源/贡献计数、快速开关与新建入口） |
| [`PluginDetailPane.tsx`](../../desktop/src/features/extensions/PluginDetailPane.tsx) | 插件详情页（清单元数据、能力/命令运行、钩子、诊断日志与声明式槽位） |
| [`PluginConfigForm.tsx`](../../desktop/src/features/extensions/PluginConfigForm.tsx) | 基于 `configSchema` 动态渲染 7 种字段表单，支持 `global` / `project` 双层切换、重置、`secret` 显隐、`string[]` 行计数以及 `json` 实时语法状态与一键格式化 |
| [`configDraft.ts`](../../desktop/src/features/extensions/configDraft.ts) | 无 React 依赖的纯函数模块：双层草稿构建、覆盖检测、字段校验序列化、`formatJsonDraftValue` 与插件 ID 校验 |
| [`PluginScaffoldDialog.tsx`](../../desktop/src/features/extensions/PluginScaffoldDialog.tsx) | 新建插件脚手架向导（4 种模板、`global`/`project` 作用域） |
| [`PluginSlotRenderer.tsx`](../../desktop/src/features/extensions/PluginSlotRenderer.tsx) + [`slots.ts`](../../desktop/src/features/extensions/slots.ts) | 声明式 `card`/`action`/`theme` 槽位安全渲染器（`plugin-detail`/`extensions-header`/`workbench-badge`，底栏 `FooterBar` 消费 `workbench-badge`） |
| [`McpSkillsTabs.tsx`](../../desktop/src/features/extensions/McpSkillsTabs.tsx) | MCP 服务与 `SKILL.md` 技能管理标签页 |

回归：`node --test desktop/tests/integration/plugins-bridge.test.mjs` 覆盖 `configDraft.ts` 纯逻辑、`ExtensionsModal` SSR、LAN 脱敏与 403 拦截、以及桌面桥接 + 真实 `dist/` SDK 端到端链路。

---

## 3. 跨界面展示层边界

桌面端通过稳定别名消费 [`src/presentation/`](../../src/presentation/) 的跨界面展示代码；职责与事件投影规则见[展示层参考](PRESENTATION.md)：

| 别名 | 目标 | 允许内容 |
| :--- | :--- | :--- |
| `@claw-view` | [`src/presentation/view/index.ts`](../../src/presentation/view/index.ts) | 视图模型、`reduce`、`hydrateFromState`、`Store` —— **数据层全部从这里来** |
| `@claw-web` | [`src/presentation/web/`](../../src/presentation/web/) | Desktop 与 Mobile 共用的纯 Web 组件、Markdown/GFM、图标、头像、聊天投影、模型草稿、偏好工具、图片缩放与错误边界；沿用组件、工具和 CSS 子路径 |

桌面端不设 `@claw-tui` 别名，不直接导入 `src/tui/`。

别名定义在两处，改一处必须同步另一处：

- [`desktop/tsconfig.json`](../../desktop/tsconfig.json)（`paths`）
- [`desktop/vite.config.ts`](../../desktop/vite.config.ts)（`resolve.alias` 与 `server.fs.allow`）

### 展示资源

品牌资源保留原有海贼船与旗帜：导航通过 `BrandLogo` 将 [`brand-ship.png`](../../desktop/src/assets/brand-ship.png) 作为随强调色着色的 CSS mask，关于弹窗显示全彩 [`brand-flag.png`](../../desktop/src/assets/brand-flag.png)，Tauri 沿用已提交的原旗帜 PNG/ICO/ICNS 图标资源。品牌图形独立于已删除的航海皮肤，不影响词包或头像。偏好提供语言、配色和排版等独立设置；头像固定为颜文字，不显示头像风格切换，旧头像偏好值读取时回退 `kaomoji` 且保留其他设置。默认强调色为 `yellow`，橙色标识为 `orange`。

---

## 4. 打包链路

> **前置条件**：执行完整桌面打包或运行 `prepare:resources` 构建局域网扫码移动端网页前，需先完成仓库根目录、`desktop/` 与 `mobile/` 三处依赖安装（`npm install && npm --prefix desktop install && npm --prefix mobile install`）；若仅在开发态使用局域网扫码移动网页，还需先执行 `npm --prefix mobile run build`。

| 命令 | 作用 |
| :--- | :--- |
| `npm run pack -- --target=desktop` | 仓库根统一入口，转调下方脚本 |
| `npm run package`（`desktop/`） | 便携目录 + ZIP（内置 Node 运行时） |
| `npm run package:slim` | 不内置 Node，体积约 10MB |
| `npm run package:installer` | 额外产出 NSIS 安装包 |
| `npm run prepare:resources` | 只做资源准备（`src-tauri/resources/`） |

资源准备脚本 [`desktop/scripts/build/prepare-resources.mjs`](../../desktop/scripts/build/prepare-resources.mjs) 做四件事：

1. 用 esbuild 把 `src/index.ts` 打成零依赖 `clawminions-sdk.mjs`；
2. 递归复制 `desktop/bridge/` 下全部非测试 `.mjs`，保留 `workspaces/`、`rpc/`、`lan/`、`media/`、`files/` 服务目录；缓存同时核验各主要目录的入口产物；
3. 构建或复用 `mobile/dist/`，每次将其复制到 `src-tauri/resources/bridge/lan/mobile/` 供 LAN 扫码网页使用；
4. 可选内嵌 Node 运行时（`--no-embed-node` 关闭）。已有副本按文件大小复用；更换同大小的运行时后请用 `npm run pack -- --target=desktop --force` 重建。

Tauri 的[桌面前端入口](../../desktop/scripts/build/build-frontend.mjs)和资源准备脚本都调用[统一前端构建脚本](../../scripts/build/build-frontend.mjs)。桌面与移动端分别缓存；LAN 扫码网页和 Android 打包复用同一份 `mobile/dist/` 及缓存记录。只有构建输入和 `dist/` 内容均未变且 `dist/index.html` 存在时，才跳过 `npm run build`；传入 `--force` 可强制重建。发行包统一落在仓库根 `release/`，与 CLI 发行包同级。

---

## 5. 验证

先按[测试说明](TESTING.md#2-本地验证命令)准备依赖，并在根目录运行 `npm run check` 或 `npm run build`，为桌面桥接回归生成 `dist/`。

```powershell
npm --prefix desktop run build                            # Desktop Vite 生产构建
npm --prefix mobile run typecheck                         # Mobile 类型检查
npm --prefix mobile test                                  # Mobile 单测
npm --prefix desktop run test:e2e                         # Chromium 回归（含 LAN 移动网页）
node --import tsx scripts/dev/test.mjs desktop/tests      # Desktop 桥接及组件回归
```

浏览器回归：在 `desktop/` 执行 `npm run test:e2e`（首次需 `npx playwright install chromium`）。`tests/` 使用真实 Chromium 验证实时工作台交互、响应式和统一弹窗，并通过模拟 Tauri IPC 驱动真实 transport 验证连接恢复与任务错误隔离。模拟 IPC 不替代原生 Tauri 验收。改动桥接或 `reduce` 消费方式时仍须跑上述桥接与会话恢复回归；发布前需在 `npm run tauri:dev` 人工验证窗口控件、文件选择器、Node 子进程退出/重启和真实模型请求。
