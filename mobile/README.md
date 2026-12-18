# ClawMinions Mobile (Capacitor + React 19)

ClawMinions 局域网移动端前端，基于 **Capacitor 7 + React 19 + TypeScript + Vite 6**，通过桌面端 LAN 网关（`desktop/bridge/lan/` + `lan-rpc.mjs`）以 Bearer 配对鉴权与 SSE 事件流远程观察并指挥本机 ClawMinions 团队。视图数据层通过 `@claw-view` 复用 [`src/shared/view/index.ts`](../src/shared/view/index.ts)。

---

## 1. 模块结构（`mobile/src/`）

| 分层 | 文件 | 职责 |
| :--- | :--- | :--- |
| 入口与导航 | [`main.tsx`](src/main.tsx)、[`App.tsx`](src/App.tsx)、[`hooks/useLanConnection.ts`](src/hooks/useLanConnection.ts) | React 挂载、底部页签与会话/连接状态接线 |
| 协议与连接 | [`types/lan.ts`](src/types/lan.ts)、[`lib/transport.ts`](src/lib/transport.ts)、[`lib/connection.ts`](src/lib/connection.ts)、[`lib/stream-consumer.ts`](src/lib/stream-consumer.ts)、[`lib/connection-rpc.ts`](src/lib/connection-rpc.ts) | LAN 配对/快照/RPC 客户端、SSE 断线重连与游标回放、per-run 无状态操作与幂等控制 |
| 视图投影与偏好 | [`lib/projectEvent.ts`](src/lib/projectEvent.ts)、[`lib/runtimeSnapshot.ts`](src/lib/runtimeSnapshot.ts)、[`lib/settings.ts`](src/lib/settings.ts) | `@claw-view` 事件归约适配、快照水合与本地偏好存储 |
| 聊天界面 | [`components/ChatScreen.tsx`](src/components/ChatScreen.tsx) + [`components/chat/`](src/components/chat/)（`ChatHeader.tsx`、`ChatFeed.tsx`、`ChatComposer.tsx`） | 房间顶栏、消息与思考/工具流、消息发送与定向回复输入 |
| 团队、历史与产物 | [`components/MemberListScreen.tsx`](src/components/MemberListScreen.tsx)、[`components/HistoryScreen.tsx`](src/components/HistoryScreen.tsx)、[`components/ArtifactsPanel.tsx`](src/components/ArtifactsPanel.tsx)、[`components/SessionTelemetryBar.tsx`](src/components/SessionTelemetryBar.tsx) | 成员控制（停止/重试/压缩）、历史会话列表、按 `runId` 隔离的产物预览与吞吐统计 |
| 设置与配置中心 | [`components/SettingsScreen.tsx`](src/components/SettingsScreen.tsx) + [`components/settings/`](src/components/settings/)（`ModelsSettingsPanel.tsx`、`ModelsProfileList.tsx`、`ModelsProfileForm.tsx`、`modelDraft.ts`、`LimitsSettingsPanel.tsx`、`CompactSettingsPanel.tsx`、`ResourcesSettingsPanel.tsx`、`LocalPreferencesSections.tsx`） | 模型方案管理、预算与超时设置、Compact 配置、插件/MCP/技能启停与本地偏好 |
| 配对与通用原子 | [`components/ConnectScreen.tsx`](src/components/ConnectScreen.tsx)、[`components/ConnectionScreen.tsx`](src/components/ConnectionScreen.tsx)、[`components/Avatar.tsx`](src/components/Avatar.tsx)、[`components/Icons.tsx`](src/components/Icons.tsx)、[`components/MarkdownText.tsx`](src/components/MarkdownText.tsx) | 局域网扫码/配对码连接、连接状态页、头像与 Markdown 渲染 |

> Android 启动图标（`android/app/src/main/res/mipmap-*`）与 Web favicon 已统一为与桌面端一致的红旗标志。

---

## 2. 开发、测试与打包命令

在仓库根目录或 `mobile/` 目录运行：

```powershell
# 安装依赖并运行 17 项单元测试 + TypeScript 类型检查
npm --prefix mobile install
npm --prefix mobile test
npm --prefix mobile run typecheck

# 本地浏览器开发与生产构建
npm --prefix mobile run dev
npm --prefix mobile run build

# 同步并构建 Android Debug APK（需要本机 Android SDK / ANDROID_HOME）
npm --prefix mobile run android:sync
npm --prefix mobile run android:debug   # 产物：mobile/artifacts/clawminions-debug.apk + .sha256
```

桌面端 LAN 网关与共享边界详见 [`docs/reference/DESKTOP.md`](../docs/reference/DESKTOP.md) 与 [`docs/reference/SHARED.md`](../docs/reference/SHARED.md)。
