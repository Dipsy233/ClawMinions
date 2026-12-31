# 终端界面与 CLI 交互前端参考

零运行时依赖终端前端（[`src/tui/`](../../src/tui/index.ts)），通过 [`CliRuntimeBridge`](../../src/backend/contracts.ts) 与 `CliTuiHost` 接入。**所有文案、主题、头像与布局均只用于前端展示，绝不进入模型上下文或 `.clawminions` 账本。**

> 运行状态数据层（`RunView`、`reduce`、`Store`、`state.json` 水合）已移至前端无关的 [`src/presentation/view/`](../../src/presentation/view/index.ts)，由终端与桌面端共用。详见 [PRESENTATION.md](PRESENTATION.md)。

---

## 1. 公开入口与降级规则

- **品牌展示**：顶栏、inline 与退出回执保留原品牌船标，运行时轻移、其余状态静止；Unicode 与 ASCII 均为等宽帧。船标仅属产品视觉，不代表航海文案或头像风格选项。
- 核心导出（`exports["./tui"]`）：`launchCliTui`、`watchRunTui`、`createTuiPlugin`、`loadUserSkinConfig`、`resolveSkin`、`saveUserPreference`、`registerTheme`、`Store`、`reduce`、`hydrateFromState`、`WORD_PACKS`、`buildWords(lang, labels = {})`、`renderMarkdownLines`。
- **自动挂载与降级**：交互式 TTY 且未传 `--plain`/`--verbose` 时启用 TUI（优先级：`mainOptions.tui` → 插件 `setTuiHost` → `launchCliTui`）；非 TTY、`--plain` 或 `--verbose` 退化为静默纯文本。`CliRuntimeBridge` 在 `onEvent` 订阅前缓冲帧 0 事件并回放，支持 `/new`/`/resume` 多会话后台保活与退出清理；处于待命或切换至未恢复历史会话（`!activeSession`）时退出返回 `0`，未完成任务被中止返回 `2`。
- **`clawminions watch [runDir|latest]`**：只读观察真实运行账本（不调用 `preflight()`，不创建 `.clawminions/runs/`）。`TelemetrySource` 每轮读取完成后等 200ms 再轮询：按 ≤64 KiB 的块增量读取 `events.jsonl`，按修改时间整文件重读 `state.json`；`--dump inline|chat|tree|stats|diff|receipt` 读取同一真实账本并输出对应视图后退出。

---

## 2. 模块分层（`src/tui/`）

| 分层 | 文件 | 职责 |
| :--- | :--- | :--- |
| 入口 | [`index.ts`](../../src/tui/index.ts) | 公共导出、`launchCliTui`、`watchRunTui` 与 `--dump` |
| 终端底座 | [`term/ansi.ts`](../../src/tui/term/ansi.ts), [`term/width.ts`](../../src/tui/term/width.ts), [`term/keys.ts`](../../src/tui/term/keys.ts), [`term/terminal-screen.ts`](../../src/tui/term/terminal-screen.ts), [`term/inline-screen.ts`](../../src/tui/term/inline-screen.ts), [`term/screen.ts`](../../src/tui/term/screen.ts) | 色深检测、CJK/Emoji 精确列宽、字素级 `LineEditor`（粘贴折叠/历史/`@文件`）、`inline` 滚动区驱屏与 `dashboard` 差分全屏（CSI 2026）；`TerminalScreen` 统一处理窗口标题与 OSC 7501 状态的编码、去重与退出清理 |
| 皮肤文案 | [`skin/types.ts`](../../src/tui/skin/types.ts), [`skin/presets.ts`](../../src/tui/skin/presets.ts), [`skin/loader.ts`](../../src/tui/skin/loader.ts), [`i18n/words.ts`](../../src/tui/i18n/words.ts), [`copy/words.ts`](../../src/presentation/copy/words.ts) | 4 套主题（`yellow` 默认 / `orange` / `pink` / `green`）、2 种头像（`kaomoji` 默认 / `none`）、`zh`/`en` 中性文案包与语言无关 `Phrase`；支持自定义 `AvatarProvider`，不识别的旧头像配置回退 `kaomoji`，其余偏好保持不变。**桌面端共用 `presentation/copy` 文案，`skin/presets` 属于终端展示层** |
| 终端专有模型 | [`model/tree.ts`](../../src/tui/model/tree.ts) | 用 `GlyphSet` 展平成员树，处理终端筛选与折叠；成员森林构建、子树统计和等待链检测重导出自 [`presentation/view`](../../src/presentation/view/index.ts) |
| 数据源 | [`source/types.ts`](../../src/tui/source/types.ts), [`source/bridge-source.ts`](../../src/tui/source/bridge-source.ts), [`source/telemetry-source.ts`](../../src/tui/source/telemetry-source.ts) | `RunSource` 统一接口（含 `stageAttachment` 与各发送入口 `attachments` 透传）、同进程桥接、200ms 只读轮询 |
| 状态提示 | [`ui/terminal-signals.ts`](../../src/tui/ui/terminal-signals.ts) | 两种布局共用 `RunView` 到窗口标题、OSC 状态和提问响铃的映射；仅进入等待状态时按配置响铃 |
| 视图控制 | [`ui/inline.ts`](../../src/tui/ui/inline.ts), [`ui/inline-render.ts`](../../src/tui/ui/inline-render.ts), [`ui/inline-suggestions.ts`](../../src/tui/ui/inline-suggestions.ts), [`ui/inline-commands.ts`](../../src/tui/ui/inline-commands.ts), [`ui/prompt-draft.ts`](../../src/tui/ui/prompt-draft.ts), [`ui/attachments.ts`](../../src/tui/ui/attachments.ts), [`ui/markdown.ts`](../../src/tui/ui/markdown.ts), [`ui/controller.ts`](../../src/tui/ui/controller.ts), [`ui/top-bar.ts`](../../src/tui/ui/top-bar.ts), [`ui/format.ts`](../../src/tui/ui/format.ts), [`ui/chat-panel.ts`](../../src/tui/ui/chat-panel.ts), [`ui/tree-panel.ts`](../../src/tui/ui/tree-panel.ts), [`ui/stats-panel.ts`](../../src/tui/ui/stats-panel.ts), [`ui/diff-panel.ts`](../../src/tui/ui/diff-panel.ts), [`ui/receipt.ts`](../../src/tui/ui/receipt.ts) | `inline` 对话流 + `/` 命令 + 脉搏条、零依赖系统剪贴板读图/拖入图片路径识别与附件标签芯片渲染、Markdown 排版、四面板 `dashboard`（`Tab`/`Shift+Tab` 切换）、`git diff`/前 120 行预览与退出回执 |

---

## 3. 布局、`/` 命令与皮肤层叠

- **`inline`（默认）**：显式消息和提问写入滚动区，普通模型正文不作为聊天消息，高噪音 `act`/`think` 过滤进底部「小队实时脉搏」。支持终端直接拖入本地图片路径自动识别暂存、`Alt+V`/`Ctrl+V` 或 `/paste` 读取系统剪贴板截图（Windows PowerShell / macOS `pngpaste`+`osascript` / Linux `wl-paste`+`xclip`，零第三方依赖），待发与已发附件在输入框上方及 `inline`/`dashboard` 消息中按顺序展示为 `[image #N: name (WxH, size)]` 或 `[text #N: name (size)]` 芯片。启动时后台静默检测 GitHub Releases，若有新版本则在滚动区提示运行 `clawminions update`（可通过 `CLAWMINIONS_NO_UPDATE_CHECK=1` 关闭）。空输入 `Esc` 或 `/stop` 仅中止当前轮不退出；`Ctrl+C` 运行中连按两次退出。内置 22 个 `/` 命令（`/attach`［别名 `/img`/`/image`，支持工作区图片自动补全与 `clear`］、`/paste`、`/model`、`/budget`［别名 `/limits`，支持 `0`/`unlimited`/`off`/`none`、`500k`/`1m`、`concurrent:N`、`minions:N`、`turns:N`、`steps:N`、`snapshot:<mode>` 与 `save`］、`/stop`、`/new`、`/resume`、`/plugins`［支持 `<id>` 启停切换、`info <id>` 详情与 `new <id> [template] [global|project]` 脚手架］、`/mcp`、`/skills`、`/reload`、`/trace`、`/crew`、`/stats`、`/files`、`/group`、`/dashboard`、`/language`［别名 `/lang`］、`/theme`、`/update`、`/help`、`/exit`［别名 `/quit`］）+ `/skill:<name>` + 插件命令；`/attach`、`/model`、`/budget`、`/resume`、`/language`、`/theme` 按 `Enter` 展开选项菜单（`/plugins`、`/mcp`、`/skills` 输入空格或前缀后展开动态候选项）。
- **会话切换**：`/resume`、`/new` 以宿主的 `runDir` 变化为准，在新会话的首个事件或快照写入前重置视图；无推送时在切换返回后同步。加载失败且焦点未变时保留原会话和待答问题。
- **`dashboard`（`--dashboard` 或浮层）**：`chat` / `tree` / `stats` / `diff` 四面板，不从模型正文或运行结束事件推断交付者；仅在 `stepBack` 后的空闲期将根成员展示为「待命 / standing by」，普通等待与休眠按真实状态展示。等待链有环但 `any` 有可推进的出口时不报死锁。退出回执按顺序列出视图中的全部用户收件（含附件），另列待答问题或停止原因；`inline` 已有滚动记录，不重复输出。
- **附件**：两个布局的 `/attach` 均接受本地图片路径或已暂存的 `attachment://<sha256>.<ext>` 图片和文本 URI（范围同 [CLI `--attach`](CLI_CONFIG.md#2-子命令常用参数与退出码)）。拖入、剪贴板和文件补全只识别图片。直接回车发送仅含附件的消息时，全为图片用 `[Attached image]`，含文本则用 `[Attachments]`。
- **消息提交**：两个布局共享草稿与附件处理。追问和答复以宿主接收为准（支持 `submitContinuation` / `submitAnswer` 时无需等本轮执行结束）；合并提问时提示全部收件人，成员树的关注筛选标出所有提问者；提交被拒时显示原因并恢复附件，输入框仍为空时恢复原文，否则保留新输入。
- **皮肤层叠优先级**（后者覆盖前）：`~/.clawminions/ui.json` → `<workspace>/.claw/ui.json`（旧版兼容） → `<workspace>/.clawminions/ui.json` → `config.ui` → `--skin` → 其他显式 CLI 显示参数（例如 `--ascii` 只改字符集）；缺省由 `resolveSkin` 回退环境变量（`CLAW_THEME` / `CLAW_AVATAR` / `CLAW_LANG`）及默认值（`yellow` / `kaomoji` / `zh` / `inline`）。
