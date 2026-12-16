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
- **stdout 专用于 NDJSON**。`server.mjs` 顶部把 `console.log`/`console.info` 重定向到 stderr，避免污染协议帧。
- **`server.mjs` 的 `switch` 是 RPC 的唯一事实来源**（`ping`/`startGoal`/`switchSessionToRun`/`saveModelProfile`/`getFileDiff`/`exportTraceReport` 等）。新增能力必须同时改三处：`server.mjs` 的 case、`desktop/src/lib/transport.ts`、`desktop/src/types/bridge.ts`。

---

## 2. 前端分层（`desktop/src/`，30 文件 / 约 11k 行）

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
| 会话与聊天 | `ChatPane`（1690 行，IM 主视图）、`ChatBubble`、`ChatComposer`、`SessionRail`、`CollapsibleTrace` |
| 配置面板 | `ModelConfigModal`（1640 行）、`FetchedModelPickerDialog`、`CompactModal`、`Modals`、`FormSelects` |
| 产物与账本 | `WorkDrawer`、`LedgerView` |
| 通用原子 | `Avatar`、`Icons`、`MarkdownText` |

**三个超大文件是已知的重构候选**（`ChatPane` 1690 / `ModelConfigModal` 1640 / `App` 1405 行）。改动它们前先看文件内的顶层函数分组注释，不要整体通读。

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
node --test desktop/bridge/directed-messaging.test.mjs   # 桥接 3 项回归
```

桌面端**没有**组件级单测；改动桥接或 `reduce` 消费方式时，必须跑上面第 3 条回归，并手动验证 `npm run tauri:dev`。
