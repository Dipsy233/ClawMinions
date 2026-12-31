# ClawMinions Mobile (Capacitor + React 19)

ClawMinions 局域网移动端前端，基于 **Capacitor 7 + React 19 + TypeScript + Vite 6**，通过桌面端 LAN 网关（`desktop/bridge/lan/`）以 Bearer 配对鉴权与 SSE 事件流远程观察并指挥本机 ClawMinions 团队。视图数据层通过 `@claw-view` 复用 [`src/presentation/view/index.ts`](../src/presentation/view/index.ts)，通用 Web 展示通过 `@claw-web/*` 复用 [`src/presentation/web/`](../src/presentation/web/)。

---

## 1. 模块结构（`mobile/src/`）

| 归属 | 入口与目录 | 职责 |
| :--- | :--- | :--- |
| 入口与导航 | [`main.tsx`](src/main.tsx)、[`App.tsx`](src/App.tsx) | React 挂载、视口适配、Android 返回键、页面导航与功能接线；不持有运行内核 |
| 连接功能 | [`features/connection/`](src/features/connection/)（`useLanConnection.ts`、`ConnectScreen.tsx`、`ConnectionScreen.tsx`） | 配对与连接界面、LAN 客户端、SSE 重连/游标回放、快照水合与 RPC；`sessionKey`/`workspaceKey` 无状态路由与幂等控制 |
| 聊天功能 | [`features/chat/`](src/features/chat/)（`ChatScreen.tsx`、`ChatHeader.tsx`、`ChatFeed.tsx`、`useChatWindow.ts`、`MobileAttachmentCards.tsx`、`MobileAttachmentLightbox.tsx`、`ChatComposer.tsx`、`chatControls.ts`、`mobileDrafts.ts`） | 房间消息、思考/工具流、定向回复与提问答复；按电脑、工作区/会话、运行和房间隔离草稿，文字持久化，其他状态跨页面导航保留 |
| 设置功能 | [`features/settings/`](src/features/settings/)（`SettingsScreen.tsx`、`preferences.ts` 与各设置面板） | 本地外观偏好、模型配置、预算、压缩和资源设置；模型表单转换直接复用 `@claw-web/lib/mobileModelDraft` |
| 独立页面与面板 | [`components/`](src/components/)（`MemberListScreen.tsx`、`HistoryScreen.tsx`、`ArtifactsPanel.tsx`、`SessionTelemetryBar.tsx`） | 成员控制、多工作区历史筛选、按会话/运行隔离的产物预览与吞吐统计 |
| LAN 类型与版本 | [`types/lan.ts`](src/types/lan.ts)、[`lib/version.ts`](src/lib/version.ts) | 移动端 LAN 客户端的数据契约；版本常量保留为发布脚本的稳定入口 |
| 测试 | 各功能内的 `*.test.ts`、[`integration/`](src/integration/) | 聊天草稿、扫码配对、流式刷新等功能测试就近放置；`integration/` 验证模型表单与 LAN 桥接往返，以及重连后领队身份、提及和消息接收者的一致性。移动端不引入终端实现，等待链与 TUI 的一致性由根测试覆盖。纯展示测试归仓库 [`tests/presentation/web/`](../tests/presentation/web/) |

> Web 连接页与 favicon 使用与桌面端一致的红旗标志（`src/assets/brand-flag.png`、`public/brand-flag.png`），历史页使用船形标志（`src/assets/brand-ship.png`）；Android 启动图标（`android/app/src/main/res/mipmap-*`）同样采用红旗品牌图。品牌图不作为可选皮肤。

本地偏好支持深浅色外观、强调色、术语语言与字号等设置。外观和强调色选项复用 [Web 主题](../src/presentation/web/lib/theme.ts)，字号映射复用 [Web 偏好](../src/presentation/web/lib/preferences.ts)；移动端独立保存偏好。强调色为 `yellow`（默认）、`orange`、`pink`、`green`；成员头像统一使用 `kaomoji` 颜文字，不提供风格切换。读取偏好时忽略已移除的字段，保留其他有效设置；未知强调色回退默认值，旧头像值回退 `kaomoji`。

---

## 2. 扫码网页与草稿生命周期

收件箱只展示真实通信。成员普通模型文本仅在其自己的房间开启「展开过程」后可见，标记为私有草稿，不参与未读、引用或完成判断。成员发信不等于休眠，单个成员休眠也不表示整个运行完成。

设置页使用手机选中的工作区（包括空白待命），不跟随电脑切换。模型、预算、压缩和资源请求携带 `workspaceKey`，忽略其他工作区的设置更新或迟到回复。保存压缩配置直接使用网关返回的全局和项目两层配置。

LAN 使用同一份瘦快照恢复领队身份、成员状态、未处理消息数、等待进度及可重试标志，不传递邮箱正文或模型历史。旧版电脑端未提供领队 ID 时，优先沿用创建事件确认的领队；若早期事件已被截断，则按快照的成员顺序兼容推断。成员等待队友期间，普通来信排队但不解除等待。只有运行时确认可重试时才显示重试按钮。成员列表的“待取”是该成员邮箱中的消息数，未读角标则是你在该房间还没看的通信；页面可见、已同步且停在未筛选的消息底部时才推进房间已读。聊天顶栏可点选正在等待的成员；“更多”中区分仅停当前成员和停止整个会话，两者均需确认。

重连时，快照 `touchedFiles` 只补充会话文件列表和变更计数，不作为成员署名依据。产物页仅标注有成员写入记录或明确文件报告的作者；只有快照路径或 Git 变更的文件不署名。目录加载、失败与成功空列表分别展示；失败保留已知文件并提示列表可能不完整，可单独重试，不与文件预览错误混用。

「我的消息」和「团队群聊」都只发给一个人，输入区标明实际收件人。群聊默认发给领队；收件箱可设置空草稿跟随最近明确给你发普通消息的在队成员，提问、通知和队内互发不触发跟随。开始打字或添加附件后锁定收件人，可以点选成员改发。来信旁「回复」只指定发件人为收件人，「引用」还会附上文字摘要；手动定向是否发送后归位可在设置里调整。

进入聊天先显示最近 120 条，向前或向后翻页时保留重叠消息，最多渲染 240 条。用「加载更早消息」翻到本地记录开头后，继续按运行事件游标请求 `getRunHistory`；只补聊天，不改实时订阅、成员状态和未读水位。搜索和「仅附件」筛选针对已加载的记录，找不到时可继续向前加载。点引用可跳到本房间已加载的原消息；点「回到底部」恢复实时跟随。

普通消息与待回答的问题分开。只有收件箱、群聊或提问者房间可以回答。多人同时提问时，输入区显示全部收件人，提交一次会答复所有提问者。答题稿按当前问题隔离，仅保存在内存；问题抵达不会将正在输入的普通消息、附件或引用转为回答。上传过程中若问题、提问者、领队身份或会话变化，停止提交并提示重新核对。

桌面 LAN 二维码指向网关托管的移动网页 `http://<电脑地址>:<端口>/?pair=<配对码>`，浏览器打开后预填配对信息，确认连接后访问会话。已配对手机在同一浏览器、同一地址（含端口）可复用本地授权；重启、停用与撤销的区别见 [LAN 连接契约](../desktop/bridge/lan/README.md)。开发时先运行 `npm --prefix mobile run build`；桌面发行资源准备步骤会自动构建和复制网页。此路径无需 Android 深链接，但仍需在真实手机及实际局域网、防火墙条件下验收。

附件卡片展示原文件名和说明，搜索支持文件名、说明和「仅附件」筛选。「引用文字」只带正文摘要与附件名；「转发附件」将原引用加入当前草稿，不改变收件人、不自动发送。转发按 URI 和 SHA-256 去重，限定当前电脑、工作区与会话，提交前再次核对；仅本地新选的 PNG、JPEG、GIF、WebP 图片走上传接口。接收的 `text/plain` 快照按需加载为纯文本，只预览开头 256 KiB，转发仍是完整版本。

[`lib/attachments.ts`](src/lib/attachments.ts) 按电脑、工作区和会话隔离图片缓存及在途请求，仅在消息临近可视区时下载缩略图所需的原图，下载携带原引用的版本信息；旧工作区路径缺哈希时不可预览或转发，加载失败可点按重试。缩略图和全屏预览分别持有自己的 Blob URL，在卸载时释放。

[全屏附件预览](src/features/chat/MobileAttachmentLightbox.tsx) 独立管理切图、缩放和焦点，通过 Portal 挂到 `document.body`，覆盖整个窗口，不受聊天区或页面切换动画的裁剪限制。图片默认按扣除工具栏、内边距及四边安全区后的空间等比完整显示，旋转屏幕时自动重排，不降低原图分辨率；仍支持缩放、多图切换、关闭按钮、Esc 和 Android 返回键。打开预览时焦点离开输入框，避免软键盘继续遮挡图片。

房间草稿统一由 [`features/chat/mobileDrafts.ts`](src/features/chat/mobileDrafts.ts) 管理，隔离键包含电脑地址、`sessionKey`（无会话时使用 `workspaceKey`）、`runId` 和房间；切房或返回成员列表不会丢失图片、引用或收件人。仅文字写入 v2 localStorage，图片字节、Blob URL 和转发引用不持久化，刷新/关闭页面后需重新添加附件。删除或发送成功后释放附件 Blob URL；HTML CSP 明确允许 `img-src blob:`，不将附件内容放入运行账本。

---

## 3. 开发、测试与打包命令

推送版本标签（如 `v0.4.0`）后，GitHub Release 使用 JDK 21 和 Android SDK 35 构建 `clawminions-v<版本>-android-release.apk`，签名验证通过后将校验值写入 `SHA256SUMS.txt`。设置页优先显示桌面端上报的版本，旧版网关未返回时采用[移动端版本](src/lib/version.ts)。版本脚本同步该常量、`versionName` 和 `versionCode`（主版本 × 1000000 + 次版本 × 1000 + 修订号 + 1，同版本预发布共用编号）。

本地正式包：`npm run pack -- --target=android --release`。签名目录默认为 `~/.android/clawminions`，含 `release.jks` 和 `password.txt`，请加密离线备份，勿提交。首次初始化脚本 `pwsh -File mobile/scripts/setup-signing.ps1` 仅供原仓库维护者使用，需要 JDK 和已登录的 GitHub CLI，会设置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`。已有签名时不要重新生成；换机请恢复备份。

Android 打包与桌面端扫码网页共用 `mobile/dist/` 的构建缓存。`android:debug` 会按需构建网页并执行 Capacitor 同步，无需先跑 `android:sync`。

首次开发请先在仓库根目录运行 `npm ci`，安装共享 Web 组件所需的 React、PrismJS 等依赖。以下命令也在仓库根目录运行；若已进入 `mobile/` 目录，去掉 `--prefix mobile`：

```powershell
# 安装依赖，递归发现 src/ 下功能与集成测试，再运行 TypeScript 类型检查
npm --prefix mobile install
npm --prefix mobile test
npm --prefix mobile run typecheck

# Chromium LAN 移动网页回归（需先安装 desktop/ 依赖与 Playwright Chromium）
# 转发到 desktop/playwright.config.ts，筛选 “LAN mobile” 用例
npm --prefix mobile run test:e2e -- --workers=1

# 本地浏览器开发与生产构建
npm --prefix mobile run dev
npm --prefix mobile run build

# 构建 Android Debug APK（需要本机 Android SDK / ANDROID_HOME）
npm --prefix mobile run android:debug   # 产物：mobile/artifacts/clawminions-debug.apk + .sha256
```

桌面端 LAN 网关与共享边界详见 [`docs/reference/DESKTOP.md`](../docs/reference/DESKTOP.md) 与 [`docs/reference/PRESENTATION.md`](../docs/reference/PRESENTATION.md)。
