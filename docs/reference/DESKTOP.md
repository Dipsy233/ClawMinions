# 桌面端（Tauri v2）参考

Tauri v2 + React 19 桌面前端。面向用户的使用说明与打包命令见 [`desktop/README.md`](../../desktop/README.md)；本文只描述**代码结构与模块边界**，供接手开发时定位改动点。

---

## 1. 三条进程与一条协议

```text
React 19 前端 (desktop/src/)
        ↕  invoke('...') / listen('...')       Tauri IPC
Rust 宿主 (desktop/src-tauri/src/)
        ↕  stdin/stdout NDJSON                 桥接协议（长期存活）
Node 长期 Host (desktop/bridge/server.mjs + workspace-host.mjs)
   ├── 持久 LAN HTTP/SSE 网关 (desktop/bridge/lan/ + lan-rpc.mjs)
   └── 懒加载单工作区 Worker 子进程池 (desktop/bridge/workspace-worker.mjs)
        ↕  同进程 import
生产 CLI 组合根 (src/cli/index.ts → CliTuiHost)
```

关键点：

- **长期 Host 与工作区运行时解耦**：Rust 宿主（`desktop/src-tauri/src/lib.rs`）启动一次 `desktop/bridge/server.mjs` 并长期保活；普通切换工作区通过 Host RPC `selectWorkspace` 完成，**绝不重启 Node Host**，因此 LAN 网关（端口、配对码、已配对 Token、移动端 SSE 流）和其它工作区后台运行的会话均保持存活。仅在首次启动、进程异常退出重连（`forceRestart: true`）或关闭应用时启停 Host。
- **Opaque `workspaceKey` / `sessionKey` 与服务端注册表**：[`workspace-host.mjs`](../../desktop/bridge/workspace-host.mjs) 维护服务端 `WorkspaceRegistry`，为每个已登记工作区生成确定性不透明 `workspaceKey`（`ws_<sha256[:16]>`）及完整会话身份 `sessionKey`（`${workspaceKey}__${runId}`）。桌面前端启动后通过 `registerWorkspaces` / `listWorkspacesRuns` 同步已知工作区，使待机态手机即可查询全部历史；空闲工作区只读列表/快照/删除优先直读磁盘，仅在需要运行态交互时按需拉起 [`workspace-worker.mjs`](../../desktop/bridge/workspace-worker.mjs)，且绝不抢占 PC 当前聚焦工作区。
- **项目历史**：`listWorkspacesRuns(workspaces, limits?)` 按工作区路径指定独立读取上限，默认 12 条，多读一条判断 `WorkspaceRunGroup.hasMore`。活动工作区经 Worker 读索引，冷工作区直读；不改变 LAN 列表。`SessionRail` 按项目最近更新时间降序、项目内置顶优先，再按会话更新时间降序。初始及每次展开 5 条，已加载的置顶、当前、后台运行项额外保留。分组读取失败标记 `historyError: true`，界面按工作区保留上次成功的会话及 `hasMore`，可按原深度重试；成功的空页仍清空。项目匹配优先比较双方的 `workspaceKey`，缺键时才比较路径（Windows 盘符和 UNC 路径忽略大小写，POSIX 路径区分大小写）。
- `sendFromUser`（运行中）与 `continueRun`（续跑）均支持单选 `targetId` 或多选 `targetIds: string[]`，二者互斥。多选用一次 RPC 提交非空列表，保序去重并整体校验，任一目标无效则全部不投递；不在前端循环调用续跑。附件与会话路由沿用单选契约，回答待答问题仍经 `replyQuestion`。
- `continueRun`、`replyQuestion` 分别经 `submitContinuation`、`submitAnswer` 等待运行时受理，不等待整轮模型执行结束。提交回答前复核渲染时的 `questionKey` 和运行 ID，避免把旧草稿发送给新问题。桌面和移动端消息引用头写原作者的成员句柄，缺失或含换行、右方括号时回退到 ID；引用用户写 `user`，不写界面显示名。收件人独立使用目标 ID。受理前拒绝走 RPC 错误，保留草稿并释放本次答题占用；后续执行失败通过 `bridge_error` 帧报告，账本写入失败另发临时 `runtime.persistence_error`。多人同时提问时显示完整提问者列表，任一提问者房间均可统一回答。桥接按各端实际显示的题文比对（LAN 使用脱敏文本），同一会话和提问事件共用一个答题占用。
- **stdout 专用于 NDJSON**。`server.mjs` 与 `workspace-worker.mjs` 顶部均将 `console.log` 重定向到 stderr，避免污染协议帧；`WorkspaceWorker` 通过串行 `lineQueue` 保证 RPC 响应与后续事件的严格顺序。
- **`server.mjs` 及其内聚子模块**：`desktop/bridge/server.mjs` 负责长期 Host 入口、stdio 帧投影、订阅过滤与持久 LAN 网关；[`workspace-host.mjs`](../../desktop/bridge/workspace-host.mjs) 负责 `WorkspaceRegistry` 与懒加载 `WorkspaceWorker` 子进程池；[`workspace-worker.mjs`](../../desktop/bridge/workspace-worker.mjs) 是纯单工作区 `CliTuiHost` Worker；图片魔数/尺寸解析与内容寻址暂存收口在 [`attachments.mjs`](../../desktop/bridge/attachments.mjs)；桌面全量 RPC 路由在 [`rpc-handlers.mjs`](../../desktop/bridge/rpc-handlers.mjs)（`registerWorkspaces`/`unregisterWorkspace`/`selectWorkspace`/`subscribeRun`/`getRunSnapshot`/`startGoal`/`stopMinion`/`retryMinion`/`compactMinion`/`exportRunArchive`/`importRunArchive`/`saveModelProfile`/`getPluginConfig`/`updatePluginConfig`/`createPluginScaffold`/`runPluginCommand`/`expandSkillCommand`（兼容 `expandSkill`）/`getFileDiff`/`exportTraceReport`/`checkForUpdates` 以及仅限本地桌面的 `attachment.stagePath`/`attachment.stageBytes`/`attachment.resolvePath`/`attachment.read`，`startGoal`/`startNewSession`/`continueRun`/`replyQuestion`/`sendFromUser` 均支持转发校验后的惰性 `AttachmentRef[]` 与显式 `sessionKey`/`workspaceKey` 路由）；LAN 受限 RPC 网关在 [`lan-rpc.mjs`](../../desktop/bridge/lan-rpc.mjs)（配套 `lan/index.mjs` HTTP/SSE 服务：保持 `POST /v1/rpc` 64 KiB 上限，禁止 `attachment.*` 本地路径 RPC 及 `getPluginConfig`/`updatePluginConfig`/`createPluginScaffold`/`runPluginCommand` 等敏感插件 RPC 并返回 403；另提供 Bearer 鉴权的二进制图片上传 `POST /v1/attachments`［≤ 8 MiB］与不可变缓存预览 `GET /v1/attachments/:id`［`ETag`/`304`］，确保 LAN SSE/RPC 零多兆 base64 传输，移动端通过 `Authorization` 头拉取 `Blob` 生成本地预览 URL 不在 `<img src>` 泄露 Token）；工作区文件与 Git 操作在 [`workspace-files.mjs`](../../desktop/bridge/workspace-files.mjs)；LAN 脱敏投影与按 `sessionKey` 隔离的 `ArtifactRegistry` 在 [`lan-projector.mjs`](../../desktop/bridge/lan-projector.mjs)（保留净化的 `AttachmentRef[]` 元数据并剥离任何 `data:` URI，插件状态投影严格剥离 `entryPath`、`configSchema`、`uiContributions`、`diagnostics` 与任何 secret）；远端模型拉取在 [`remote-models.mjs`](../../desktop/bridge/remote-models.mjs)；模型配置 CRUD 复用 `src/config/profiles.ts`。新增 RPC 能力必须同时改三处：`rpc-handlers.mjs`（如需对 LAN 开放再同步 `lan-rpc.mjs`）、`desktop/src/lib/transport.ts`、`desktop/src/types/bridge.ts`。
- **LAN 设置路由**：手机对模型配置、预算、压缩、资源的读写通过 `workspaceKey` 选择已登记工作区；旧客户端缺省时取请求开始时的电脑焦点。读取原配置和写入共用同一目标，`models_updated` 带工作区键推送，非焦点工作区的更新不替换电脑端快照。
- **LAN 恢复**：只有长期 Host 向 [`lan/preferences.mjs`](../../desktop/bridge/lan/preferences.mjs) 注入 `~/.clawminions/desktop-lan.json`。保存开关、选定的 IPv4 地址和端口、授权设备元数据及令牌摘要，不保存明文令牌或配对码。首次默认关闭；重启按原地址恢复，不回退到全网卡。退出应用保留开关；桌面停用服务不撤销授权，撤销设备是独立操作。独立创建的网关默认无磁盘状态。详见 [LAN 参考](../../desktop/bridge/lan/README.md)。
- **扫码网页入口**：[`lan/mobile-web.mjs`](../../desktop/bridge/lan/mobile-web.mjs) 在鉴权前仅提供 `/`、`/index.html`、品牌图与白名单 `assets/` 编译资源，不开放工作区文件。二维码 `http://<LAN 地址>:<端口>/?pair=<配对码>` 可直接进入移动网页；仅放行已配置来源及该 endpoint 的实际 Origin，配对后 API 仍要求 Bearer Token。开发态需先完成 `mobile/` 依赖安装并构建 `mobile/dist`（`npm --prefix mobile install && npm --prefix mobile run build`），打包时 `prepare-resources.mjs` 会在已安装依赖的前提下构建并将其放入发行资源 `bridge/lan/mobile/`；缺少网页入口时返回 503。模型配置投影保留顶层及别名的 `maxTokens`、思考与流式选项，LAN 保存合并保留未暴露的高级字段。
- **进程收尾**：Worker 启动等待 `ready` 上限为 60 秒。退出时先处理已缓冲的回复，再拒绝未完成请求并清理该工作区的运行状态。Host 默认给 Worker 1.5 秒正常退出时间，强制结束后最多再等 0.5 秒；Tauri 给 Host 3 秒退出时间。
- **两阶段 Fast Ready 与按需流订阅**：工作区 Worker 以 `deferMcp: true` 启动并异步拉取 `git status`，首帧 `ready` 不被外部 MCP/Git 阻塞，就绪后分别经 `models_updated` / `git_updated`（携带 `workspaceKey`）增量推送。前端通过 `subscribeRun({ runId, sessionKey, workspaceKey, sinceSeq })` 声明当前聚焦会话（空画布传 `null`），Host 仅转发匹配 `sessionKey`/`runId` 的 `event`/`state`/`bridge_error`（跨工作区同名 `runId` 严格隔离），并基于 `sinceSeq` 补发采样间隙增量事件。LAN `/v1/stream` 支持 `?sessionKey=`（兼容 `?runId=`），跳过 `ephemeral`/`model.delta` 写入回放 `ring`，游标溢出时显式下发 `event: resync_required`。
---

## 2. 前端分层（`desktop/src/`）

| 层 | 文件 | 职责 |
| :--- | :--- | :--- |
| 入口 | [`main.tsx`](../../desktop/src/main.tsx)、[`App.tsx`](../../desktop/src/App.tsx) | React 挂载点与应用装配；桥接帧投影、会话切换、消息动作与演示播放拆入 `hooks/`（`useBridgeFrames`/`useSessionManager`/`useChatActions`/`useDemoPlayback` 等） |
| 类型契约 | [`types/bridge.ts`](../../desktop/src/types/bridge.ts) | 桥接帧与 RPC 参数/返回类型（与 `rpc-handlers.mjs` 对齐） |
| 传输与媒体 | [`lib/transport.ts`](../../desktop/src/lib/transport.ts)、[`lib/imageResize.ts`](../../desktop/src/lib/imageResize.ts) | Tauri `invoke` 封装、事件订阅与有超时的 RPC（退出/IPC 失败立即拒绝待处理请求），以及基于原生 `createImageBitmap` + `<canvas>` 的超大图暂存前自动缩放压缩（保留 ≤8 MiB 动图 GIF） |
| 领域模型 | [`lib/chatModel.ts`](../../desktop/src/lib/chatModel.ts)、[`lib/scrollFollow.ts`](../../desktop/src/lib/scrollFollow.ts) | `RunView` → IM 会话/消息列表投影（房间划分、未读数、连续同内容多收件人群发合并与 `mergedTo` 收件人列表），以及分离程序自动贴底与用户主动上滚脱离的滚动跟随状态机 |
| 静态资源与偏好 | [`lib/avatars.ts`](../../desktop/src/lib/avatars.ts)、[`lib/theme.ts`](../../desktop/src/lib/theme.ts)、[`lib/sound.ts`](../../desktop/src/lib/sound.ts)、[`lib/preferences.ts`](../../desktop/src/lib/preferences.ts)、[`lib/demoData.ts`](../../desktop/src/lib/demoData.ts) | 颜文字头像（复用 `@claw-web/lib/avatars`）、配色主题、提示音、用户偏好持久化（含「我的消息」默认 `@` 自动跟随最近发言成员与定向发后自动归位开关）、免 Key 演示数据 |
| 文案与命令 | [`lib/slashCommands.ts`](../../desktop/src/lib/slashCommands.ts)、[`lib/format.ts`](../../desktop/src/lib/format.ts) | `/` 命令注册表、数值与时间格式化（复用 `@claw-web/lib/format`） |
| 组件 | [`components/`](../../desktop/src/components/) | 纯展示或局部交互，全部通过 props 接收 `RunView` 切片 |

### 组件分组

| 分组 | 组件 |
| :--- | :--- |
| 布局骨架 | `TopBar`、`NavDock`（左侧导航坞）、`SessionRail`（工作区与会话）、`LeftRail`（成员列表，默认顶部、可选左侧）、`FooterBar`（用量与账本入口） |
| 会话与聊天 | `ChatPane` + `chat/`（见下表）、`ChatBubble`（`React.memo`，收件人/`@提及`/引用作者用圆角矩形迷你头像 + 成员色圆角矩形标签，群发合并后并排展示全部收件人；输入区 `@` 定向选择、发给行与引用条同样使用身份胶囊）、`AttachmentCards`（消息图片缩略卡片与全屏灯箱预览）、`ChatComposer`（文件选择/剪贴板粘贴/DOM+Tauri 拖拽图片暂存）、`SessionRail`、`CollapsibleTrace`（`React.memo`） |
| 配置面板 | `ModelConfigModal` + `model-form/`（见下表）、`ExtensionsModal` + `extensions/`（见下表）、`FetchedModelPickerDialog`、`CompactModal`、`PreferencesModal`（交互偏好/提示音/外观与主题）、`AboutModal`（版本信息与更新检测）、`Modals`（薄壳）+ `modals/`（`BudgetModalBody`/`RunsModalBody`/`HelpModalBody`）、`FormSelects` |
| 产物与账本 | `WorkDrawer`、`LedgerView` |
| 通用原子 | `Avatar`、`BrandLogo`、`Icons`、`MarkdownText` |

### 聊天模块（`components/chat/`）

`ChatPane.tsx` 按职责拆为薄编排壳与内聚子模块：

| 文件 | 职责 |
| :--- | :--- |
| [`ChatPane.tsx`](../../desktop/src/components/ChatPane.tsx) | **编排层**：房间归一、草稿/搜索/滚动锚点状态、选择渲染器 |
| [`chat/types.ts`](../../desktop/src/components/chat/types.ts) | `ChatPaneProps`、`Conversation`、`RoomMember` 与纯判定函数 |
| [`chat/RoomShell.tsx`](../../desktop/src/components/chat/RoomShell.tsx) | 房间骨架：将团队和资料入口挂载到成员列表的操作区（左侧列表模式下位于对话上方），管理成员筛选条、搜索条、滚动区、未读浮标与顶部状态横幅 |
| [`chat/DemoRoom.tsx`](../../desktop/src/components/chat/DemoRoom.tsx) | 离线演示数据 → `Conversation` 的纯投影 |
| [`chat/LiveRoom.tsx`](../../desktop/src/components/chat/LiveRoom.tsx) | 实时 `RunView` → `Conversation` 的纯投影 |
| [`chat/liveRoomFocus.ts`](../../desktop/src/components/chat/liveRoomFocus.ts) | 实时房间焦点/重试目标推导（含 `stopped`/失败态 `retryMemberId` 顶部横幅「原地重试」动作） |
| [`chat/LiveAnswer.tsx`](../../desktop/src/components/chat/LiveAnswer.tsx) | 待答问题的输入框（仅持有本地草稿） |
| [`chat/FeedEntry.tsx`](../../desktop/src/components/chat/FeedEntry.tsx) / [`chat/ProcessGroup.tsx`](../../desktop/src/components/chat/ProcessGroup.tsx) | 气泡项与连续过程聚合组渲染原子 |

**数据流**：`ChatPane` 算出 `safeDemoRoom`/`safeLiveRoom` 与筛选参数 → 分派给 `buildDemoConversation` 或 `buildLiveConversation` → 两者返回同一个 `Conversation` 对象 → `RoomShell` 渲染骨架。新增房间类型时只需实现一个返回 `Conversation` 的构建函数，无需碰骨架。

**等待与重试**：等待进度使用共享视图的 `formatWaitProgress`，按目标本轮正常结束结算，不按消息数、成员当前是否空闲或退役推断。停止和失败优先于尚未结算的协同等待展示。成员栏、错误气泡、暂停提示和 `/retry` 使用 `Member.retryable` 筛选，最终由运行时校验。`retryMinion` 在 Worker 和 Host 两层均等待运行时受理，返回真实 `minionId`，拒绝直接返回 RPC 错误，不等整轮执行完成。

**聊天标记**：聊天气泡、`@` 候选与成员资料不再显示「领队 / 直连 / 内部邮箱」角色或通信通道徽标，普通成员协作消息也不显示「协作」徽标。姓名、消息原文、收件人身份胶囊与路由提示不变；提问、交付、进展、提醒、错误、私有草稿及成员状态等功能标记保留。

**收件人**：气泡收件人标签及内嵌头像使用明显的圆角矩形；其他头像、`@提及`、引用、候选与输入栏样式不变。气泡标签通过 `RecipientActivity` 读取当前 `memberActivity`，历史气泡不需重新构建。`ChatComposer` 选择整行或 Enter 单选收起，点击勾选框、右键或 Space 连续切换（输入 `@` 时用 Ctrl+Space），Esc 收起。输入或粘贴 `@` 前缀后即时展示目标，手选优先，不在提交时二次解析。默认对象已勾选；收件人随草稿保留，空选或含退役对象时需重选。用户发信可以建立直接联系，但不会解除成员对同伴的等待。提交拒绝不清空草稿，提交成功按定向归位偏好处理。聚焦输入时仅显示 `.inbar` 外框。

**未读**：实时房间只在窗口和聊天面板均可见、连接就绪、未筛选且跟随底部时推进已读位置。`ChatPane` 检查页面可见性与阅读位置，`App.markRoomRead` 通过既有 `chatCovered` 门禁拒绝聊天被产物专注阅读、会话浮层或窄屏产物面板遮挡时的写入；返回聊天后恢复。上翻或查找历史期间收到的消息，切换房间后仍保留未读；跳到底部与成员栏使用同一来信计数。

**团队与资料**：[`TeamSidebar`](../../desktop/src/components/chat/TeamSidebar.tsx) 从 `parentId` 构建自上而下的组织树。团队和成员资料共用右侧滑出面板，不改变消息流高度。团队树用原生双轴滚动区，支持从空白处或卡片拖动平移，拖动结束不会误入资料；点击卡片看头像、名称、最初提示词、工具授权与写入边界，再切到成员聊天。`MemberPrompt` 优先读取 `Member.initialInstructions`，缺失时才经本机 `getMemberProfile` 按工作区、会话和成员查找首条 `minion.spawn`。[`member-profile.mjs`](../../desktop/bridge/member-profile.mjs) 区分原文、旧版预览、仅存当前值和未记录；LAN 不开放该 RPC，也不投影新增的完整初始指令。

**状态与用量**：成员角标仅 `running`、`retry` 为空心旋转高光环，减少动态效果时不旋转；完成、等待、排队等用实心点。底栏使用自绘 SVG：闪电表示 `getTeamThroughput` 的输出速率，入库图标旁显示累计缓存命中率，最近一次留在悬停提示中。

**成员列表**：`LeftRail` 默认使用顶部图文栏，可在「外观与排版 → 成员列表位置」选择「左侧」。左侧列表按会话入口和成员分组，每行显示头像、姓名、时间、状态或消息预览，并保留草稿、未读、上下文及停止/重试入口。两种位置复用当前房间投影、状态判定与 `RoomDrafts` 订阅；`LeftRail` 内的列表与操作区保持同一 DOM 位置，仅通过 CSS grid 切换布局，不重挂 `ChatPane`。不恢复已删除的并排/精简样式。

**上下文占用**：头像圆环及悬停/聚焦详情使用最近一次模型请求的 `inputTokens`（`usage.lastInput`）展示占用。配置成员所用模型别名的 `contextWindowTokens` 后显示百分比；缺少窗口配置时仍直接显示已知输入 token 数，不借用其他默认模型的窗口。没有输入用量且没有窗口时显示 `--`。历史运行依赖事件回放恢复最近输入用量，仅有累计用量快照不能推算当前上下文。回归：`node --test desktop/bridge/context-display.test.mjs`，通过真实 reducer 和 LeftRail SSR 覆盖。

**连接状态机与重连契约**：`lib/bridgeSession.ts` 通过显式 `BridgePhase`（`booting` / `ready` / `switching_workspace` / `reconnecting` / `error`）区分连接加载态与业务空配置态，未到 `ready` 时绝不触发“缺模型配置 / 0 条历史”的空态引导，避免冷启动闪屏。断连或切换工作区时关闭发送门禁；重连前记录当前 runId 并清空旧视图，收到新桥 `ready` 后通过 `getRunSnapshot` + `subscribeRun(runId, lastSeq)` 恢复原会话并补齐增量事件，严格按 `activeRunId` 隔离后台会话帧（空画布绝不被后台 `state`/`events_batch` 强切焦点）。失败时保留待恢复 runId，显示错误并允许再次重连。历史 `running` 快照在 CLI 中作为 `stopped` 展示，下一条输入通过 `continueRun` 恢复执行；没有活动会话时 `sendFromUser` 必须明确失败。发送分流读取当前 `viewRef`，避免 React 批量渲染尚未刷新时误启动新运行。

### 工作台状态与性能边界

- `hooks/useBridgeConnection.ts` 管理长期 Host 首次启动与订阅生命周期，`hooks/useBridgeFrames.ts` 集中处理桥接帧投影（按 `workspaceKey` / `sessionKey` 严格隔离），`hooks/useSessionManager.ts` 管理已知工作区同步登记、无感 `selectWorkspace` 切换（不重启 Host、不中断其他工作区后台运行）、多会话切换与归档导入导出，`hooks/useChatActions.ts` 承载消息发送、单成员控制与斜杠命令（含 `/retry [@成员]`），`hooks/useDemoPlayback.ts` 管理演示播放；回调引用保持最新，卸载后异步恢复不再更新 UI。
- `hooks/useToast.ts` 和 `useKeyboardShortcuts.ts` 管理提示计时及单一全局键盘监听；存在 `role="dialog"` 时让出键盘处理，避免同时关闭下层面板。
工作台布局状态收口在 `hooks/useWorkbenchLayout.ts`（响应式侧栏、产物抽屉、会话列表、命令面板与焦点恢复）；当前运行/工作区身份与快照代际由 `hooks/WorkspaceSessionContext.tsx` 管理，并向工作台子树提供上下文。消息行通过 `FeedEntry` 的局部错误边界隔离异常。聊天历史按页挂载，保留锚点与搜索索引。
- `lib/chatModel.ts` 按 `RunView` 缓存房间投影与未读数；流式 tick 只检查新增项和仍在执行的记录，工具原地完成、历史删除/快照替换会使缓存失效。`ChatPane` 以冻结前缀与活动尾部分开渲染；前缀身份、筛选/展示配置或可见窗口变化时才重新生成历史块，仍不宣称任意事件形状下都是 O(1) 的完整增量投影。
- `hooks/useClock.ts` 只在活动指示器挂载时订阅，后台页和减少动态效果时暂停周期刷新；主题样式也尊重减少动态效果，隐藏页暂停装饰动画。
- `hooks/useWorkspaceFiles.ts` 对请求做代际失效。Git 清单刷新核对工作区标识，较新的刷新、工作区载入或实时推送会使旧请求失效。切换文件会重置差异续页状态，切换文件、切换工作区或卸载后均忽略旧差异响应；预览使用有界短期缓存，刷新可绕过缓存，失败显示独立错误而不沿用旧文件内容。
- `AttachmentCards.tsx` 的预览通过 `createPortal(..., document.body)` 脱离聊天历史的裁剪、变换与绘制包含块，覆盖整个窗口；工具栏和说明区外的剩余空间用于等比适应横图/竖图，随窗口调整自动重排，不修改图片文件分辨率。默认「适应窗口」不等于原图 1:1；放大后保留拖动浏览、缩放及 `0` 复位，打开时移入焦点，关闭后恢复触发控件。
- `Dialog` 统一 Esc/Tab、背景关闭和焦点恢复；`CommandPalette` 提供 `/` 命令、`@` 成员动态、`#` 变更文件与跨工作区会话搜索，会话或全局搜索可保留查询并一次为各未读完的项目追加 10 条，失败可单独重试。「聊天记录」将当前查询带入房间搜索。切换范围后焦点回到输入框，方向键选择保持可见，选中项通过 `aria-activedescendant` 关联，减少动效时保留静态标记。`PaneGrip` 支持鼠标、方向键、Home/End 与双击复位并记忆宽度。
- `styles/workbench.css` 定义工作台设计变量、深浅与跟随系统外观、响应式和动效。常规布局低于 1400px 自动收产物，低于 1100px 会话栏改为浮层；窄窗左右面板互斥。顶部成员栏保持横向滚动。`LeftRail` 用 `ResizeObserver` 观察 `.chat-lane`；选择左侧列表时，以扣除会话栏和产物侧栏后的实际可用宽度判断：达到 700px 才显示 282px 宽的左侧列表，不足时临时回到顶部，不改写已保存的偏好。专注阅读时缩窄窗口不会自动关闭产物。

### 产物与真实证据

`WorkDrawer` 集中提供文件清单，不在成员栏重复展示。预览和变更分别保留文件选择，可从变更工具栏直接预览当前文件。专注阅读在原组件上展开，Esc 或「还原侧栏」返回；聊天被遮挡期间不自动推进已读。文件目录、成员筛选和 Git 状态与当前会话触及证据分开显示；成员归属保留多个真实参与者，不把 Git 改动默认算给某个成员。“本次输入后操作”只依据保留的成功 write/edit 结构化参数，不覆盖无法归属的 shell 写入。桥接差异同时覆盖暂存与未暂存内容，干净文件不会伪造成新增；`FileDiffPayload` 提供统计与截断说明，并支持续页读取完整 Git diff；原文回退仍受 1 MiB 上限约束。`DiffViewer` 保留每行缩进及 Prism 内联标记，超长行在差异容器内横滚。预览支持双侧行号、行内变化标记、语言高亮、复制、长文件展开/跳行、Markdown 与沙箱页面；文件入口可反向定位聊天记录。工具结果与文件变更保留各自来源，不按消息内容或时序拼接交付卡。非零退出码独立展示，工具参数预览在原处展开，与工作区 Git 差异入口分开。模型普通文本只在对应成员房间的过程跟踪中显示，不作为聊天消息。模型“测试连接”只调用模型列表接口，不表示推理请求已通过。

### 媒体传输与问题回答并发门禁

Desktop 原生桥接的图像预览走独立本地二进制 HTTP 通道：NDJSON 只传暂存 ID 与惰性 `AttachmentRef` 元数据，短期来源绑定 Bearer ticket 用后即清；图片字节不会进入 stdout 帧或 `RunView`。移动端继续使用 LAN 鉴权上传与 Blob 预览。多端回答同一问题时，Host 以问题 ID 原子 claim，只有一个请求获准，过期问题返回冲突。

### 设置作用域

- [`SettingsScope`](../../desktop/src/components/SettingsScope.tsx) 统一「当前项目 / 全局默认」和生效来源，点击来源可展开保存位置。偏好设置按「外观与排版」「对话与通知」分组，配色入口集中在前者。项目仅存显式覆盖，继承全局即清除相应覆盖，不把当前全局值复制成项目配置。偏好设置即时保存于本机 `localStorage`，按工作区路径隔离；没有工作区时只修改全局。
- 模型、预算、压缩、插件配置和资源开关通过 `workspaceKey` 路由。Host 串行化设置写入，全局修改后其他已启动工作区在下次使用时刷新。`getModelSettings`、`getLimitsSettings`、`getResourceSettings` 分别读取选择项、预算和资源两层设置；`switchModelProfile` 与 `toggleResource` 支持 `scope: 'inherit'` 删除项目选择。模型配置文件的保存位置与默认激活选择分开：跨层另存保留源文件，项目同名文件优先。文件规则见 [CLI 配置](CLI_CONFIG.md)。

### 模型配置模块（`components/model-form/`）

桌面与移动端共享[模型字段转换规则](SHARED.md)：别名显示继承值，保存不将继承固化成覆盖；显式值即使等于默认值也保留。未设全局地址时各别名按自己的协议取默认地址，不从首个别名推断全局端点或凭据。LAN 只给同名别名补回未投影的高级字段和原有凭据；清空别名的 Token 上限恢复继承，显式空密钥仍阻断凭据继承。

| 文件 | 职责 |
| :--- | :--- |
| [`ModelConfigModal.tsx`](../../desktop/src/components/ModelConfigModal.tsx) | **编排层**：子视图切换、草稿、busy/确认状态、拉取模型缓存 |
| [`model-form/draft.ts`](../../desktop/src/components/model-form/draft.ts) | 协议目录、选项表、草稿类型、JSON 文档 ↔ 表单的纯转换 |
| [`model-form/ProfileListView.tsx`](../../desktop/src/components/model-form/ProfileListView.tsx) | 默认模型摘要、可展开的别名、切换/编辑/复制/删除入口 |
| [`model-form/ProfileFormView.tsx`](../../desktop/src/components/model-form/ProfileFormView.tsx) | 新建/编辑表单（连接测试、获取与选择模型、别名覆盖、按需展开高级选项） |

**可测性**：`draft.ts` 无 React 依赖，`rawToFormDraft` / `formDraftToPayload` 是纯函数，可直接单测往返不丢失字段，无需渲染组件。两个视图组件均为受控组件，草稿始终由编排层持有。`ProfileListView` 在已有配置和空列表状态都提供添加入口（已有配置时按钮位于目录摘要右侧，路径按需展开）；`node --test desktop/bridge/model-profile-add.test.mjs` 通过 SSR 验证入口。

### 插件与扩展中心模块（`components/extensions/`）

原 `ResourcesModalBody` 升级并拆分为独立懒加载的 `ExtensionsModal` 与内聚子模块（样式位于 `styles/extensions.css`）：

| 文件 | 职责 |
| :--- | :--- |
| [`ExtensionsModal.tsx`](../../desktop/src/components/extensions/ExtensionsModal.tsx) | **编排层**：插件/MCP/技能三标签页切换、搜索筛选、重载、脚手架创建与配置/命令调用状态 |
| [`extensions/PluginListPane.tsx`](../../desktop/src/components/extensions/PluginListPane.tsx) | 插件左侧清单（状态徽章、来源/贡献计数、快速开关与新建入口） |
| [`extensions/PluginDetailPane.tsx`](../../desktop/src/components/extensions/PluginDetailPane.tsx) | 插件详情页（清单元数据、能力/命令运行、钩子、诊断日志与声明式槽位） |
| [`extensions/PluginConfigForm.tsx`](../../desktop/src/components/extensions/PluginConfigForm.tsx) | 基于 `configSchema` 动态渲染 7 种字段表单，支持 `global` / `project` 双层切换、重置、`secret` 显隐、`string[]` 行计数以及 `json` 实时语法状态与一键格式化 |
| [`extensions/configDraft.ts`](../../desktop/src/components/extensions/configDraft.ts) | 无 React 依赖的纯函数模块：双层草稿构建、覆盖检测、字段校验序列化、`formatJsonDraftValue` 与插件 ID 校验 |
| [`extensions/PluginScaffoldDialog.tsx`](../../desktop/src/components/extensions/PluginScaffoldDialog.tsx) | 新建插件脚手架向导（4 种模板、`global`/`project` 作用域） |
| [`extensions/PluginSlotRenderer.tsx`](../../desktop/src/components/extensions/PluginSlotRenderer.tsx) + [`slots.ts`](../../desktop/src/components/extensions/slots.ts) | 声明式 `card`/`action`/`theme` 槽位安全渲染器（`plugin-detail`/`extensions-header`/`workbench-badge`，底栏 `FooterBar` 消费 `workbench-badge`） |
| [`extensions/McpSkillsTabs.tsx`](../../desktop/src/components/extensions/McpSkillsTabs.tsx) | MCP 服务与 `SKILL.md` 技能管理标签页 |

回归：`node --test desktop/bridge/plugins-bridge.test.mjs` 覆盖 `configDraft.ts` 纯逻辑、`ExtensionsModal` SSR、LAN 脱敏与 403 拦截、以及桌面桥接 + 真实 `dist/` SDK 端到端链路。

---

## 3. 与终端前端的共享边界

桌面端**只允许**从仓库内的共享别名导入核心共享代码：

| 别名 | 目标 | 允许内容 |
| :--- | :--- | :--- |
| `@claw-view` | [`src/shared/view/index.ts`](../../src/shared/view/index.ts) | 视图模型、`reduce`、`hydrateFromState`、`Store` —— **数据层全部从这里来** |
| `@claw-web` | [`src/shared/web/`](../../src/shared/web/) | Desktop 与 Mobile 共用的纯 Web 组件、Markdown/GFM、图标、头像、聊天投影、模型草稿、偏好工具、图片缩放与错误边界 |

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
2. 复制 `desktop/bridge/` 下所有非测试 `.mjs`（`server.mjs`、`workspace-host.mjs`、`workspace-worker.mjs`、`rpc-handlers.mjs`、`member-profile.mjs`、`attachments.mjs`、`lan-rpc.mjs`、`lan-projector.mjs`、`workspace-files.mjs`、`remote-models.mjs`）及 `bridge/lan/`；
3. 在 `mobile/` 执行生产构建（`npm run build`）并将 `mobile/dist/` 复制到 `src-tauri/resources/bridge/lan/mobile/` 供 LAN 扫码网页使用；
4. 可选内嵌 `node.exe`（`--no-embed-node` 关闭）。
产物统一落在仓库根 `release/`，与 CLI 发行包同级。

---

## 5. 验证

```powershell
npm --prefix desktop run typecheck                        # Desktop 类型检查
npm --prefix desktop run build                            # Desktop Vite 生产构建
npm --prefix mobile run typecheck                         # Mobile 类型检查
npm --prefix mobile test                                  # Mobile 单测
npm --prefix desktop run test:e2e                         # Chromium 回归（含 LAN 移动网页）
node --import tsx scripts/dev/test.mjs desktop/bridge                     # Desktop 桥接及组件回归
```

浏览器回归：在 `desktop/` 执行 `npm run test:e2e`（首次需 `npx playwright install chromium`）。`tests/` 使用真实 Chromium 验证演示交互、响应式和统一弹窗，并通过模拟 Tauri IPC 驱动真实 transport 验证连接恢复与任务错误隔离。模拟 IPC 不替代原生 Tauri 验收。改动桥接或 `reduce` 消费方式时仍须跑上述桥接与会话恢复回归；发布前需在 `npm run tauri:dev` 人工验证窗口控件、文件选择器、Node 子进程退出/重启和真实模型请求。
