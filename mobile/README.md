# ClawMinions Mobile (Capacitor + React 19)

ClawMinions 局域网移动端前端，基于 **Capacitor 7 + React 19 + TypeScript + Vite 6**，通过桌面端 LAN 网关（`desktop/bridge/lan/` + `lan-rpc.mjs`）以 Bearer 配对鉴权与 SSE 事件流远程观察并指挥本机 ClawMinions 团队。视图数据层通过 `@claw-view` 复用 [`src/shared/view/index.ts`](../src/shared/view/index.ts)。

---

## 1. 模块结构（`mobile/src/`）

| 分层 | 文件 | 职责 |
| :--- | :--- | :--- |
| 入口与导航 | [`main.tsx`](src/main.tsx)、[`App.tsx`](src/App.tsx)、[`hooks/useLanConnection.ts`](src/hooks/useLanConnection.ts) | React 挂载、底部页签与会话/连接状态接线 |
| 协议与连接 | [`types/lan.ts`](src/types/lan.ts)、[`lib/transport.ts`](src/lib/transport.ts)、[`lib/connection.ts`](src/lib/connection.ts)、[`lib/stream-consumer.ts`](src/lib/stream-consumer.ts)、[`lib/connection-rpc.ts`](src/lib/connection-rpc.ts) | LAN 配对/快照/RPC 客户端、SSE 断线重连与游标回放、多工作区 `sessionKey`/`workspaceKey` 无状态路由与幂等控制 |
| 视图投影与偏好 | [`lib/projectEvent.ts`](src/lib/projectEvent.ts)、[`lib/runtimeSnapshot.ts`](src/lib/runtimeSnapshot.ts)、[`lib/settings.ts`](src/lib/settings.ts) | `@claw-view` 事件归约适配、快照水合与本地偏好存储 |
| 草稿与投递 | [`lib/mobileDrafts.ts`](src/lib/mobileDrafts.ts)、[`lib/chatControls.ts`](src/lib/chatControls.ts) | 电脑地址、工作区/会话、运行与房间隔离的外部 Store；文字持久化，附件、引用、收件人和准备状态跨页面导航保留 |
| 聊天界面 | [`components/ChatScreen.tsx`](src/components/ChatScreen.tsx) + [`components/chat/`](src/components/chat/)（`ChatHeader.tsx`、`ChatFeed.tsx`、`ChatComposer.tsx`） | 房间顶栏、消息与思考/工具流、消息发送与定向回复输入 |
| 团队、历史与产物 | [`components/MemberListScreen.tsx`](src/components/MemberListScreen.tsx)、[`components/HistoryScreen.tsx`](src/components/HistoryScreen.tsx)、[`components/ArtifactsPanel.tsx`](src/components/ArtifactsPanel.tsx)、[`components/SessionTelemetryBar.tsx`](src/components/SessionTelemetryBar.tsx) | 成员控制（停止/重试/压缩）、多工作区筛选与历史会话列表、按 `sessionKey`/`runId` 隔离的产物预览与吞吐统计 |
| 配对与通用原子 | [`components/ConnectScreen.tsx`](src/components/ConnectScreen.tsx)、[`components/ConnectionScreen.tsx`](src/components/ConnectionScreen.tsx)、[`components/Avatar.tsx`](src/components/Avatar.tsx)、[`components/Icons.tsx`](src/components/Icons.tsx)、[`components/MarkdownText.tsx`](src/components/MarkdownText.tsx) | 局域网扫码/配对码连接、连接状态页、头像与 Markdown 渲染 |

> Web 连接页与 favicon 使用与桌面端一致的红旗标志（`src/assets/brand-flag.png`、`public/brand-flag.png`），历史页使用船形标志（`src/assets/brand-ship.png`）；Android 启动图标（`android/app/src/main/res/mipmap-*`）同样采用红旗品牌图。品牌图不作为可选皮肤。

本地偏好支持深浅色外观、强调色、术语语言与字号等设置。强调色为 `yellow`（默认）、`orange`、`pink`、`green`；成员头像统一使用 `kaomoji` 颜文字，不提供风格切换。读取偏好时忽略已移除的字段，保留其他有效设置；未知强调色回退默认值，旧头像值回退 `kaomoji`。

---

## 2. 扫码网页与草稿生命周期

收件箱只展示真实通信。成员普通模型文本仅在其自己的房间开启「展开过程」后可见，标记为私有草稿，不参与未读、引用或完成判断。成员发信不等于休眠，单个成员休眠也不表示整个运行完成。

设置页使用手机选中的工作区（包括空白待命），不跟随电脑切换。模型、预算、压缩和资源请求携带 `workspaceKey`，忽略其他工作区的设置更新或迟到回复。保存压缩配置直接使用网关返回的全局和项目两层配置。

LAN 使用同一份瘦快照恢复成员状态、未处理消息数、等待进度及可重试标志，不传递邮箱正文或模型历史。成员等待队友期间，普通来信排队但不解除等待。只有运行时确认可重试时才显示重试按钮。成员列表的“待取”是该成员邮箱中的消息数，未读角标则是你在该房间还没看的通信；页面可见、已同步且停在未筛选的消息底部时才推进房间已读。聊天顶栏可点选正在等待的成员；“更多”中区分仅停当前成员和停止整个会话，两者均需确认。

重连时，快照 `touchedFiles` 只补充会话文件列表和变更计数，不作为成员署名依据。产物页仅标注有成员写入记录或明确文件报告的作者；只有快照路径或 Git 变更的文件不署名。目录加载、失败与成功空列表分别展示；失败保留已知文件并提示列表可能不完整，可单独重试，不与文件预览错误混用。

群聊不是广播，输入区标明实际收件人。只有收件箱、群聊或提问者房间可以回答。多人同时提问时，输入区显示全部收件人，提交一次会答复所有提问者。答题稿按当前问题隔离，仅保存在内存；问题抵达不会将正在输入的普通消息、附件或引用转为回答。上传过程中若问题、提问者或会话变化，停止提交并提示重新核对。

桌面 LAN 二维码指向网关托管的移动网页 `http://<电脑地址>:<端口>/?pair=<配对码>`，浏览器打开后预填配对信息，确认连接后访问会话。已配对手机在同一浏览器、同一地址（含端口）可复用本地授权；重启、停用与撤销的区别见 [LAN 连接契约](../desktop/bridge/lan/README.md)。开发时先运行 `npm --prefix mobile run build`；桌面发行资源准备步骤会自动构建和复制网页。此路径无需 Android 深链接，但仍需在真实手机及实际局域网、防火墙条件下验收。

图片预览通过 Portal 挂到 `document.body`，覆盖整个窗口，不受聊天区或页面切换动画的裁剪限制。默认按扣除工具栏、内边距及四边安全区后的空间等比完整显示，旋转屏幕时自动重排，不降低原图分辨率；仍支持缩放、多图切换、关闭按钮、Esc 和 Android 返回键。打开预览时焦点离开输入框，避免软键盘继续遮挡图片。

房间草稿统一由 `mobileDrafts.ts` 管理，隔离键包含电脑地址、`sessionKey`（无会话时使用 `workspaceKey`）、`runId` 和房间；切房或返回成员列表不会丢失图片、引用或收件人。仅文字写入 v2 localStorage，图片字节和 Blob URL 不持久化，刷新/关闭页面后需重新添加图片。删除或发送成功后释放附件 Blob URL；HTML CSP 明确允许 `img-src blob:`，不将附件内容放入运行账本。

---

## 3. 开发、测试与打包命令

推送版本标签（如 `v0.4.0`）后，GitHub Release 使用 JDK 21 和 Android SDK 35 构建 `clawminions-v<版本>-android-release.apk`，签名验证通过后将校验值写入 `SHA256SUMS.txt`。设置页优先显示桌面端上报的版本，旧版网关未返回时采用[移动端版本](src/lib/version.ts)。版本脚本同步该常量、`versionName` 和 `versionCode`（主版本 × 1000000 + 次版本 × 1000 + 修订号 + 1，同版本预发布共用编号）。

本地正式包：`npm run pack -- --target=android --release`。签名目录默认为 `~/.android/clawminions`，含 `release.jks` 和 `password.txt`，请加密离线备份，勿提交。首次初始化脚本 `pwsh -File mobile/scripts/setup-signing.ps1` 仅供原仓库维护者使用，需要 JDK 和已登录的 GitHub CLI，会设置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`。已有签名时不要重新生成；换机请恢复备份。

在仓库根目录或 `mobile/` 目录运行：

```powershell
# 安装依赖并运行单元测试 + TypeScript 类型检查（测试数量见 TESTING.md）
npm --prefix mobile install
npm --prefix mobile test
npm --prefix mobile run typecheck

# Chromium LAN 移动网页回归（需先安装 desktop/ 依赖与 Playwright Chromium）
# 转发到 desktop/playwright.config.ts，筛选 “LAN mobile” 用例
npm --prefix mobile run test:e2e -- --workers=1

# 本地浏览器开发与生产构建
npm --prefix mobile run dev
npm --prefix mobile run build

# 同步并构建 Android Debug APK（需要本机 Android SDK / ANDROID_HOME）
npm --prefix mobile run android:sync
npm --prefix mobile run android:debug   # 产物：mobile/artifacts/clawminions-debug.apk + .sha256
```

桌面端 LAN 网关与共享边界详见 [`docs/reference/DESKTOP.md`](../docs/reference/DESKTOP.md) 与 [`docs/reference/SHARED.md`](../docs/reference/SHARED.md)。
