# 终端界面与 CLI 交互前端参考

零运行时依赖终端前端（[`src/tui/`](../../src/tui/index.ts)），通过 [`CliRuntimeBridge`](../../src/host/index.ts) 与 `CliTuiHost` 接入。**所有文案、主题、头像与布局均只用于前端展示，绝不进入模型上下文或 `.clawminions` 账本。**

---

## 1. 公开入口与降级规则

- 核心导出（`exports["./tui"]`）：`launchCliTui`、`watchRunTui`、`createTuiPlugin`、`loadUserSkinConfig`、`resolveSkin`、`saveUserPreference`、`registerTheme`、`Store`、`reduce`、`hydrateFromState`、`WORD_PACKS`、`buildWords`、`renderMarkdownLines`。
- **自动挂载与降级**：交互式 TTY 且未传 `--plain`/`--verbose` 时启用 TUI（优先级：`mainOptions.tui` → 插件 `setTuiHost` → `launchCliTui`）；非 TTY、`--plain` 或 `--verbose` 退化为静默纯文本。`CliRuntimeBridge` 在 `onEvent` 订阅前缓冲帧 0 事件并回放，支持 `/new`/`/resume` 多会话后台保活与退出清理；处于待命或切换至未恢复历史会话（`!activeSession`）时退出返回 `0`，未完成任务被中止返回 `2`。
- **`clawminions watch [runDir|latest|mock]`**：只读观察（不调用 `preflight()`，不创建 `.clawminions/runs/`）。`TelemetrySource` 每 200ms 增量轮询 `events.jsonl`/`state.json`（每块 ≤64 KiB）；`MockSource` 内置免 Key 双轮演示（支持 `--speed N` 与 `--dump inline|chat|tree|stats|diff|receipt`）。

---

## 2. 模块分层（`src/tui/` 共 39 个文件）

| 分层 | 文件 | 职责 |
| :--- | :--- | :--- |
| 入口 | [`index.ts`](../../src/tui/index.ts) | 公共导出、`launchCliTui`、`watchRunTui` 与 `--dump` |
| 终端底座 | [`term/ansi.ts`](../../src/tui/term/ansi.ts), [`term/width.ts`](../../src/tui/term/width.ts), [`term/keys.ts`](../../src/tui/term/keys.ts), [`term/inline-screen.ts`](../../src/tui/term/inline-screen.ts), [`term/screen.ts`](../../src/tui/term/screen.ts) | 色深检测、CJK/Emoji 精确列宽、字素级 `LineEditor`（粘贴折叠/历史/`@文件`）、`inline` 滚动区驱屏与 `dashboard` 差分全屏（CSI 2026 + OSC 7501） |
| 皮肤文案 | [`skin/types.ts`](../../src/tui/skin/types.ts), [`skin/presets.ts`](../../src/tui/skin/presets.ts), [`skin/loader.ts`](../../src/tui/skin/loader.ts), [`i18n/words.ts`](../../src/tui/i18n/words.ts) | 4 套主题（`reef` 默认 / `pink` / `yellow` / `green`）、4 种头像（`kaomoji` 默认 / `claw` / `minimal` / `none`）、`zh`/`en` × `ship`/`plain` 语言无关 `Phrase` 文案包 |
| 状态模型 | [`model/view-model.ts`](../../src/tui/model/view-model.ts), [`model/tree.ts`](../../src/tui/model/tree.ts), [`adapter/raw-event.ts`](../../src/tui/adapter/raw-event.ts), [`adapter/reduce.ts`](../../src/tui/adapter/reduce.ts), [`adapter/reduce-context.ts`](../../src/tui/adapter/reduce-context.ts), [`adapter/reduce-utils.ts`](../../src/tui/adapter/reduce-utils.ts), [`adapter/reduce-lifecycle.ts`](../../src/tui/adapter/reduce-lifecycle.ts), [`adapter/reduce-model.ts`](../../src/tui/adapter/reduce-model.ts), [`adapter/reduce-tools.ts`](../../src/tui/adapter/reduce-tools.ts), [`adapter/reduce-org.ts`](../../src/tui/adapter/reduce-org.ts), [`adapter/state.ts`](../../src/tui/adapter/state.ts), [`state/store.ts`](../../src/tui/state/store.ts) | `RunView`、阻塞链 `traceWaitChain`、事件归约（含 `model.delta` 流与 `tool.start` 原地更新）、`state.json` 水合与 50–60ms 节流容器 |
| 数据源 | [`source/types.ts`](../../src/tui/source/types.ts), [`source/bridge-source.ts`](../../src/tui/source/bridge-source.ts), [`source/telemetry-source.ts`](../../src/tui/source/telemetry-source.ts), [`source/mock-source.ts`](../../src/tui/source/mock-source.ts) | `RunSource` 统一接口、同进程桥接、200ms 只读轮询与离线 Mock |
| 视图控制 | [`ui/inline.ts`](../../src/tui/ui/inline.ts), [`ui/inline-render.ts`](../../src/tui/ui/inline-render.ts), [`ui/inline-suggestions.ts`](../../src/tui/ui/inline-suggestions.ts), [`ui/inline-commands.ts`](../../src/tui/ui/inline-commands.ts), [`ui/markdown.ts`](../../src/tui/ui/markdown.ts), [`ui/controller.ts`](../../src/tui/ui/controller.ts), [`ui/top-bar.ts`](../../src/tui/ui/top-bar.ts), [`ui/format.ts`](../../src/tui/ui/format.ts), [`ui/chat-panel.ts`](../../src/tui/ui/chat-panel.ts), [`ui/tree-panel.ts`](../../src/tui/ui/tree-panel.ts), [`ui/stats-panel.ts`](../../src/tui/ui/stats-panel.ts), [`ui/diff-panel.ts`](../../src/tui/ui/diff-panel.ts), [`ui/receipt.ts`](../../src/tui/ui/receipt.ts) | `inline` 对话流 + `/` 命令 + 脉搏条、Markdown 排版、四面板 `dashboard`（`Tab`/`Shift+Tab` 切换）、`git diff`/前 120 行预览与退出回执 |

---

## 3. 布局、`/` 命令与皮肤层叠

- **`inline`（默认）**：正文/提问/交付写入滚动区，高噪音 `act`/`think` 过滤进底部「小队实时脉搏」。空输入 `Esc` 或 `/stop` 仅中止当前轮不退出；`Ctrl+C` 运行中连按两次退出。内置 20 个 `/` 命令（`/model`、`/budget`、`/stop`、`/new`、`/resume`、`/plugins`、`/mcp`、`/skills`、`/reload`、`/trace`、`/crew`、`/stats`、`/files`、`/group`、`/dashboard`、`/style`、`/language`、`/theme`、`/help`、`/exit`）+ `/skill:<name>` + 插件命令；`/model`、`/budget`、`/resume`、`/style`、`/language`、`/theme` 按 `Enter` 展开选项菜单（`/plugins`、`/mcp`、`/skills` 输入空格或前缀后展开动态候选项）。
- **`dashboard`（`--dashboard` 或浮层）**：`chat` / `tree` / `stats` / `diff` 四面板，仅在真实交付者 `deliveryActorId` 旁标 `⚑`；`stepBack` 后根成员展示为「掌舵 / at helm」。
- **皮肤层叠优先级**（后者覆盖前）：`~/.clawminions/ui.json` → `<workspace>/.claw/ui.json`（旧版兼容） → `<workspace>/.clawminions/ui.json` → `config.ui` → CLI 参数；缺省由 `resolveSkin` 回退环境变量（`CLAW_THEME` / `CLAW_AVATAR` / `CLAW_LANG` / `CLAW_STYLE`）及默认值（`reef` / `kaomoji` / `zh` / `ship` / `inline`）。
