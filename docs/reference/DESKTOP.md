# 桌面端（Tauri v2）参考

Tauri v2 + React 19 桌面前端。面向用户的使用说明与打包命令见 [`desktop/README.md`](../../desktop/README.md)；本文只描述**代码结构与模块边界**，供接手开发时定位改动点。

---

## 1. 三条进程与一条协议

```text
React 19 前端 (desktop/src/)
        ↕  invoke('...') / listen('...')       Tauri IPC
Rust 宿主 (desktop/src-tauri/src/)
        ↕  stdin/stdout NDJSON                 桥接协议
Node 桥接 (desktop/bridge/server.mjs)
        ↕  同进程 import
生产 CLI 组合根 (src/cli/index.ts → CliTuiHost)
```

关键点：

- **前端不直接跑 Agent**。它通过 Tauri IPC 调用 Rust，Rust 拉起 Node 子进程，Node 侧挂载一个自定义 `CliTuiHost` 到 `main()` 的待命模式上。
- `continueRun` 的成功响应表示续发请求已提交，不等待整轮模型执行结束；后续执行失败通过 `bridge_error` 帧报告，前端可及时清空输入框并恢复编辑。
- **stdout 专用于 NDJSON**。`server.mjs` 顶部把 `console.log`/`console.info` 重定向到 stderr，避免污染协议帧。
- **`server.mjs` 的 `switch` 是 RPC 的唯一事实来源**（`ping`/`startGoal`/`switchSessionToRun`/`saveModelProfile`/`getFileDiff`/`exportTraceReport` 等）。新增能力必须同时改三处：`server.mjs` 的 case、`desktop/src/lib/transport.ts`、`desktop/src/types/bridge.ts`。

---

## 2. 前端分层（`desktop/src/`，35 文件 / 约 11k 行）

| 层 | 文件 | 职责 |
| :--- | :--- | :--- |
| 入口 | [`main.tsx`](../../desktop/src/main.tsx)、[`App.tsx`](../../desktop/src/App.tsx)（1405 行） | React 挂载点；`App.tsx` 是**唯一的状态容器与编排层**：持有 `RunView`、订阅 NDJSON 事件、分发 `reduce`、驱动全部子组件 |
| 类型契约 | [`types/bridge.ts`](../../desktop/src/types/bridge.ts) | 桥接帧与 RPC 参数/返回类型（与 `server.mjs` 对齐） |
| 传输 | [`lib/transport.ts`](../../desktop/src/lib/transport.ts) | Tauri `invoke` 封装、事件订阅、断线重连与命令队列 |
| 领域模型 | [`lib/chatModel.ts`](../../desktop/src/lib/chatModel.ts) | `RunView` → IM 会话/消息列表的投影（房间划分、未读数、消息合并） |
| 静态资源 | [`lib/avatars.ts`](../../desktop/src/lib/avatars.ts)、[`lib/theme.ts`](../../desktop/src/lib/theme.ts)、[`lib/sound.ts`](../../desktop/src/lib/sound.ts)、[`lib/demoData.ts`](../../desktop/src/lib/demoData.ts) | 颜文字头像（复用 `@claw-tui/skin/presets`）、配色主题、提示音、免 Key 演示数据 |
| 文案与命令 | [`lib/slashCommands.ts`](../../desktop/src/lib/slashCommands.ts)、[`lib/format.ts`](../../desktop/src/lib/format.ts) | `/` 命令注册表、数值与时间格式化（复用 `@claw-tui/i18n/words`） |
| 组件 | [`components/`](../../desktop/src/components/)（20 文件） | 纯展示或局部交互，全部通过 props 接收 `RunView` 切片 |

### 组件分组

| 分组 | 组件 |
| :--- | :--- |
| 布局骨架 | `TopBar`、`NavDock`（左侧导航坞）、`LeftRail`、`FooterBar` |
| 会话与聊天 | `ChatPane` + `chat/`（见下表）、`ChatBubble`、`ChatComposer`、`SessionRail`、`CollapsibleTrace` |
| 配置面板 | `ModelConfigModal` + `model-form/`（见下表）、`FetchedModelPickerDialog`、`CompactModal`、`Modals`、`FormSelects` |
| 产物与账本 | `WorkDrawer`、`LedgerView` |
| 通用原子 | `Avatar`、`Icons`、`MarkdownText` |

### 聊天模块（`components/chat/`）

`ChatPane.tsx` 曾是一个 1690 行的单体文件，现已按职责拆为 6 个模块：

| 文件 | 行数 | 职责 |
| :--- | ---: | :--- |
| [`ChatPane.tsx`](../../desktop/src/components/ChatPane.tsx) | 361 | **编排层**：房间归一、草稿/搜索/滚动锚点状态、选择渲染器 |
| [`chat/types.ts`](../../desktop/src/components/chat/types.ts) | 128 | `ChatPaneProps`、`Conversation`、`RoomMember` 与纯判定函数 |
| [`chat/RoomShell.tsx`](../../desktop/src/components/chat/RoomShell.tsx) | 153 | 房间骨架：头部、成员筛选条、搜索条、滚动区、未读浮标 |
| [`chat/DemoRoom.tsx`](../../desktop/src/components/chat/DemoRoom.tsx) | 743 | 离线演示数据 → `Conversation` 的纯投影 |
| [`chat/LiveRoom.tsx`](../../desktop/src/components/chat/LiveRoom.tsx) | 531 | 实时 `RunView` → `Conversation` 的纯投影 |
| [`chat/LiveAnswer.tsx`](../../desktop/src/components/chat/LiveAnswer.tsx) | 34 | 待答问题的输入框（仅持有本地草稿） |

**数据流**：`ChatPane` 算出 `safeDemoRoom`/`safeLiveRoom` 与筛选参数 → 分派给 `buildDemoConversation` 或 `buildLiveConversation` → 两者返回同一个 `Conversation` 对象 → `RoomShell` 渲染骨架。新增房间类型时只需实现一个返回 `Conversation` 的构建函数，无需碰骨架。

**上下文占用**：左侧成员列表使用最近一次模型请求的 `inputTokens`（`usage.lastInput`）展示占用。配置成员所用模型别名的 `contextWindowTokens` 后显示百分比；缺少窗口配置时仍直接显示已知输入 token 数，不借用其他默认模型的窗口。没有输入用量且没有窗口时显示 `--`。历史运行依赖事件回放恢复最近输入用量，仅有累计用量快照不能推算当前上下文。回归：`node --test desktop/bridge/context-display.test.mjs`，通过真实 reducer 和 LeftRail SSR 覆盖。

**重连契约**：`lib/bridgeSession.ts` 在断连或开始切换工作区时关闭发送门禁；重连前记录当前 runId 并清空旧视图，收到新桥 `ready` 后先通过 `switchSessionToRun` 恢复原会话。会话快照到达且恢复 RPC 成功后才开放发送；失败时保留待恢复 runId，显示错误并允许再次重连。历史 `running` 快照在 CLI 中作为 `stopped` 展示，下一条输入通过 `continueRun` 恢复执行；没有活动会话时 `sendFromUser` 必须明确失败。发送分流读取当前 `viewRef`，避免 React 批量渲染尚未刷新时误启动新运行。

**重构候选**：`App` 仍是单体，改前先看文件内顶层分组注释。

### 模型配置模块（`components/model-form/`）

`ModelConfigModal.tsx` 曾是 1640 行单体，现已按职责拆为 4 个模块：

| 文件 | 行数 | 职责 |
| :--- | ---: | :--- |
| [`ModelConfigModal.tsx`](../../desktop/src/components/ModelConfigModal.tsx) | 362 | **编排层**：子视图切换、草稿、busy/确认状态、拉取模型缓存 |
| [`model-form/draft.ts`](../../desktop/src/components/model-form/draft.ts) | 478 | 协议目录、选项表、草稿类型、JSON 文档 ↔ 表单的纯转换 |
| [`model-form/ProfileListView.tsx`](../../desktop/src/components/model-form/ProfileListView.tsx) | 205 | 已保存配置列表与切换/编辑/复制/删除入口 |
| [`model-form/ProfileFormView.tsx`](../../desktop/src/components/model-form/ProfileFormView.tsx) | 687 | 新建/编辑表单（基础连接、别名覆盖、全局高级选项） |

**可测性**：`draft.ts` 无 React 依赖，`rawToFormDraft` / `formDraftToPayload` 是纯函数，可直接单测往返不丢失字段，无需渲染组件。两个视图组件均为受控组件，草稿始终由编排层持有。

---

## 3. 与终端前端的共享边界

桌面端**只允许**从两个别名导入仓库内代码：

| 别名 | 目标 | 允许内容 |
| :--- | :--- | :--- |
| `@claw-view` | [`src/shared/view/index.ts`](../../src/shared/view/index.ts) | 视图模型、`reduce`、`hydrateFromState`、`Store` —— **数据层全部从这里来** |
| `@claw-tui/*` | `src/tui/` | 仅限**无终端副作用**的静态资源：`skin/presets`（头像/配色）、`i18n/words`（文案包） |

禁止：`@claw-tui/model/*`、`@claw-tui/adapter/*`、`@claw-tui/state/*`、`@claw-tui/term/*`、`@claw-tui/ui/*`。

别名定义在两处，改一处必须同步另一处：

- [`desktop/tsconfig.json`](../../desktop/tsconfig.json)（`paths`）
- [`desktop/vite.config.ts`](../../desktop/vite.config.ts)（`resolve.alias` 与 `server.fs.allow`）

---

## 4. 打包链路

| 命令 | 作用 |
| :--- | :--- |
| `npm run pack -- --target=desktop` | 仓库根统一入口，转调下方脚本 |
| `npm run package`（`desktop/`） | 便携目录 + ZIP（内置 Node 运行时） |
| `npm run package:slim` | 不内置 Node，体积约 10MB |
| `npm run package:installer` | 额外产出 NSIS 安装包 |
| `npm run prepare:resources` | 只做资源准备（`src-tauri/resources/`） |

资源准备脚本 [`desktop/scripts/build/prepare-resources.mjs`](../../desktop/scripts/build/prepare-resources.mjs) 做三件事：

1. 用 esbuild 把 `src/index.ts` 打成零依赖 `clawminions-sdk.mjs`；
2. 复制 `bridge/server.mjs`；
3. 可选内嵌 `node.exe`（`--no-embed-node` 关闭）。

产物统一落在仓库根 `release/`，与 CLI 发行包同级。

---

## 5. 验证

```powershell
cd desktop
npm run typecheck                                    # tsc --noEmit，覆盖 @claw-view 别名
npm run build                                        # tsc + vite build
cd ..
node --test desktop/bridge/directed-messaging.test.mjs desktop/bridge/reconnect.test.mjs   # 消息与重连回归
node --import tsx --test tests/cli/reconnect.test.ts       # 历史 running 会话恢复/跟进
```

桌面端**没有**组件级单测；改动桥接或 `reduce` 消费方式时，必须跑上面的桥接与会话恢复回归，并手动验证 `npm run tauri:dev`。
