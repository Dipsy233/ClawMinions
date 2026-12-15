# 终端界面与 CLI 交互前端参考

本文以当前源码（`v0.1.0`）为准，描述零运行时依赖的终端界面（`src/tui/`）、CLI `watch` 子命令及交互式 TTY 宿主接入边界。**本模块全部文案、主题、头像与布局均为纯前端展示，不进入模型请求/响应历史，也不写入 `.claw` 运行账本。**

## 1. 设计边界与公开入口

| 入口 / 文件 | 导出与职责 |
| --- | --- |
| [`src/tui/index.ts`](../../src/tui/index.ts) | 模块统一导出（`package.json` `exports["./tui"]`）与 `launchCliTui`、`watchRunTui`、`createTuiPlugin` |
| [`src/cli/index.ts`](../../src/cli/index.ts) | `main()` 在交互式 TTY 且未传 `--plain`/`--verbose` 时自动挂载 `launchCliTui`；同时承载 `clawminions watch` 子命令 |
| [`src/host/index.ts`](../../src/host/index.ts) | 定义 `CliRuntimeBridge` 与 `CliTuiHost`，内置 TUI 与外部插件通过同一宿主契约接入 |
| [`src/index.ts`](../../src/index.ts) | 根 SDK barrel，重导出 TUI 启动、观察、皮肤解析与主题/头像构建 API |
| [`tests/tui.test.ts`](../../tests/tui.test.ts) | 7 项测试：主题/头像/覆盖、Store/四面板列宽对齐、`watch mock --dump`、四套文案包与 `Phrase` 中立性、inline 滚动区与 `/` 命令、未设置计价与云端缓存提示、实时思考流与原地工具更新及 `ephemeral` 事件过滤 |
| [`tests/cli.test.ts`](../../tests/cli.test.ts) | 含 `CliRuntimeBridge` 异步首帧回放、`replyQuestion`、`continueRun`、后台多会话切换与按需水合、`--plugin` 与 `--plain` 降级端到端测试 |

核心导出签名：

```ts
launchCliTui(bridge: CliRuntimeBridge, skinOverrides?: UserSkinConfig): Promise<void>
watchRunTui(options: WatchTuiOptions): Promise<void>
createTuiPlugin(skinOverrides?: UserSkinConfig): ClawPlugin
loadUserSkinConfig(options: {
  workspace: string;
  inlineConfig?: Record<string, unknown>;
  skinArg?: string;
  charsetOverride?: CharsetMode;
  avatarOverride?: string;
  noBell?: boolean;
  layout?: UiLayout;
}): Promise<UserSkinConfig>
resolveSkin(config?: UserSkinConfig, env?: NodeJS.ProcessEnv): UiSkin
saveUserPreference(patch: Pick<UserSkinConfig, 'language' | 'style' | 'theme'>, file?: string): Promise<void>
registerTheme(palette: ThemePalette): void
```

## 2. 模块分层（`src/tui/` 共 30 个文件）

| 分层 | 文件 | 核心职责 |
| --- | --- | --- |
| 入口 | [`index.ts`](../../src/tui/index.ts) | 公共导出、默认宿主 `launchCliTui`、`watchRunTui` 离线/旁路观察与 `--dump` 静态渲染 |
| 终端底座 | [`term/ansi.ts`](../../src/tui/term/ansi.ts) | `detectColorDepth`（`truecolor`/`256`/`16`/`none`，支持 `NO_COLOR`/`FORCE_COLOR`/`COLORTERM`/`WT_SESSION`）与 `Styler` |
|  | [`term/width.ts`](../../src/tui/term/width.ts) | 基于 `Intl.Segmenter('zh-CN', { granularity: 'grapheme' })` 的 CJK/Emoji/ANSI 精确列宽计算、`truncateAnsi`/`wrapAnsi`/`joinColumns` |
|  | [`term/keys.ts`](../../src/tui/term/keys.ts) | `KeyParser`（方向键/功能键/Ctrl 组合/`Alt+Enter` 换行/保留换行的 Bracketed Paste）与字素级 `LineEditor`（长粘贴折叠、输入历史、`@文件` 替换） |
|  | [`term/inline-screen.ts`](../../src/tui/term/inline-screen.ts) | 默认 `inline` 屏驱动：将历史条目追加至终端普通滚动区，原地重绘底部交互/状态行并将硬件光标停在输入位（适配中文 IME），使用 CSI 2026 同步帧 |
|  | [`term/screen.ts`](../../src/tui/term/screen.ts) | 全屏 `DifferentialScreen`（备用缓冲区 `\x1b[?1049h`、逐行 Diff 刷屏、CSI 2026、`encodeOsc7501` 与窗口标题） |
| 皮肤与文案 | [`skin/types.ts`](../../src/tui/skin/types.ts) | `UiSkin`、`UserSkinConfig`、`ThemePalette`、`AvatarProvider`、`GlyphSet`、`AuthoritySeals`、`UiBehaviorConfig`、`UiLayout` |
|  | [`skin/presets.ts`](../../src/tui/skin/presets.ts) | `BUILTIN_THEMES`（`reef`/`pink`/`yellow`/`green`）、`registerTheme`、漂浮小船动画 `brandFrames`、Unicode/ASCII 字形与 4 种头像预设 |
|  | [`skin/loader.ts`](../../src/tui/skin/loader.ts) | `loadUserSkinConfig`、`mergeSkinLayers`、`resolveSkin`、`withWords`、`detectCharset`、`saveUserPreference`（支持 `CLAWMINIONS_DIR` 与 `.clawminions/ui.json`） |
|  | [`i18n/words.ts`](../../src/tui/i18n/words.ts) | `zh`/`en` × `ship`/`plain` 四套展示文案包、`WORD_PACKS`、`buildWords`、`tr`、`parseLanguage`/`parseStyle` |
| 模型与状态 | [`model/view-model.ts`](../../src/tui/model/view-model.ts) | `RunView`、`Member`（含 `liveThink`）、`ConvItem`（含 `think` 与流式工具字段 `callId`/`status`/`toolArgs`/`toolResult`/`exitCode`）、`Phrase`、`GateView`、`SpanView` |
|  | [`model/tree.ts`](../../src/tui/model/tree.ts) | `buildForest`、`flattenForest`（支持 `all`/`active`/`attention`/`retired` 筛选）、`traceWaitChain`（阻塞链与环检测） |
|  | [`adapter/raw-event.ts`](../../src/tui/adapter/raw-event.ts) | 事件与模型单价输入契约（`RawEvent`、`Prices`） |
|  | [`adapter/reduce.ts`](../../src/tui/adapter/reduce.ts) | `reduce(view, event, prices)` 将 `RuntimeEvent`（含 `model.start`/`model.delta` 思考流与 `tool.start`→`tool.complete`/`tool.error` 原地更新）归约为 `RunView`、费用与 `Phrase` |
|  | [`adapter/state.ts`](../../src/tui/adapter/state.ts) | `hydrateFromState(view, state)` 从 `state.json` 或 `onPersistState` 快照补全组织、`waitStates`、`touchedByMinion` 与门禁 |
|  | [`state/store.ts`](../../src/tui/state/store.ts) | 带节流（实时 60ms / `launchCliTui` 50ms / `--dump` 10ms）、`reset`、`setPrices` 与 `flush` 的单向状态容器 |
| 数据源 | [`source/types.ts`](../../src/tui/source/types.ts) | `RunSource` 统一接口（`start`/`stop` 及待命/回复/追单/插话/模型与预算切换/扩展启停/热重载钩子） |
|  | [`source/bridge-source.ts`](../../src/tui/source/bridge-source.ts) | `BridgeSource`（`hosted: true`），对接同进程 `CliRuntimeBridge` |
|  | [`source/telemetry-source.ts`](../../src/tui/source/telemetry-source.ts) | `TelemetrySource`（`hosted: false`），200ms 只读轮询 `.claw/runs/<runId>/events.jsonl` 与 `state.json`，含 `resolveWatchRunDir`/`loadOptionalPrices` |
|  | [`source/mock-source.ts`](../../src/tui/source/mock-source.ts) | `MockSource` 内置双轮演示剧本（含 `spawn_team`、门禁、写入越界与澄清提问，免 API Key） |
| 视图与控制器 | [`ui/inline.ts`](../../src/tui/ui/inline.ts) | 默认 `inline` 布局、全套控制 `SLASH_COMMANDS`、`@文件` 补全、`!命令` 执行、`inlineVisible` 过滤 `act`/`think`、`renderInlineTranscript`、`.claw/.style-tip` |
|  | [`ui/markdown.ts`](../../src/tui/ui/markdown.ts) | 零依赖终端 Markdown 排版器（标题、代码块边框、引用、列表、行内代码与加粗） |
|  | [`ui/controller.ts`](../../src/tui/ui/controller.ts) | 全屏 `dashboard` 主控制器（`runTuiApp`，支持独立运行与从 `inline` 以 `embedded: true` 浮层打开） |
|  | [`ui/top-bar.ts`](../../src/tui/ui/top-bar.ts) | 路径优先顶栏（工作区路径、小船图标、轮次 `R2`、运行状态、耗时/费用/预算% 与四页签） |
|  | [`ui/format.ts`](../../src/tui/ui/format.ts) | `fmtCacheHitPair`（`本轮%/整轮%` 即时/累计双缓存率格式化）、`fmtTps`（最近一次请求输出速率 `t/s`）、成员状态/头像/事实交付印章 `⚑`、大副活动态与单行班子脉搏条 `renderSquadStrip` |
|  | [`ui/chat-panel.ts`](../../src/tui/ui/chat-panel.ts) | 甲板/对话面板（左侧会话列表宽 ≥82 列时显示，支持树形/活跃排序、思考预览与连续动作折叠） |
|  | [`ui/tree-panel.ts`](../../src/tui/ui/tree-panel.ts) | 名单/组织面板（成员树、筛选、写域 `writablePaths`、冲突/越界计数、`本轮%/整轮%` 缓存命中与具名 `waitFor` 阻塞链） |
|  | [`ui/stats-panel.ts`](../../src/tui/ui/stats-panel.ts) | 统计面板（用时/产出/花费分组、最近请求 `t/s` 速率、`本轮%/整轮%` 双缓存命中率、未设置单价提示 `未设置`、ASCII/Unicode 并发泳道、按模型分档汇总与云端 KV 缓存健康度） |
|  | [`ui/diff-panel.ts`](../../src/tui/ui/diff-panel.ts) | 船舱/文件面板（异步缓存 `git diff --no-color --unified=3`，无 git 差异时预览文件前 120 行，最多 300 行） |
|  | [`ui/receipt.ts`](../../src/tui/ui/receipt.ts) | 退出留痕回执（展示 `本轮%/整轮%` 缓存率；`compact` 模式用于 `inline`；`hosted: true` 时跳过重复账单以衔接 CLI 3 行摘要） |

## 3. CLI 接入与 `watch` 子命令

### 3.1 挂载与自动降级规则

在 [`src/cli/index.ts`](../../src/cli/index.ts) 的 `run` 与 `resume` 模式下：

- `useTui = Boolean((mainOptions.isTTY ?? (stdin.isTTY && stdout.isTTY)) && !plain && !verbose)`。
- `useTui` 为 `true` 时，CLI 在 `runtime.start()` 前启动 `activeTuiHost(bridge)`（优先级：`mainOptions.tui` → 插件 `pluginRegistry.tuiHost` → 内置 `launchCliTui(bridge, cliSkinOverrides)`）。
- `CliRuntimeBridge` 在 TUI 订阅前通过 `earlyTuiEvents` 缓存帧 0 事件（如 `runtime.start` 与根 `minion.spawn`），待 `onEvent` 首次注册时一次性回放；`onPersistState` 在首次订阅 `onState` 且已有 `latestPersistedState` 时立即同步推送当前状态；切换会话（`/resume` / `/new`）时将旧会话保留在内存 `liveSessions` 中继续运行（通过 `listActiveRunIds`、`onActiveRunsChange`、`getSessionReplayEvents`、`stopSession` 对接桌面端与交互切换）。
- 非 TTY 子进程、传入 `--plain`（或 `--plain=true|1`）或 `--verbose`（或 `--verbose=true|1`）时，自动退化为静默纯文本 CLI。
- 当 TUI 退出（`await tuiPromise` 返回）时，CLI 调用 `activeRuntime.stop('Interrupted by user')` 等待活跃 turn 收尾，并在 `finally` 中写入 `summary.json`、打印 `Summary` / `Log` / `State` 三行摘要。

### 3.2 `clawminions watch` 行为

`watch` 模式直接调用 `watchRunTui`（不读取必填模型配置，不做 `preflight()`，不创建 `.claw/runs/`）：

```powershell
node dist/cli/index.js watch [runDir|latest|mock] [options]
```

| 目标 / 参数 | 精确行为 |
| --- | --- |
| 省略或 `latest` | 读取 `<workspace>/.claw/latest.json` 指向的运行目录（缺省回退 `<workspace>/.claw`），使用 `TelemetrySource` 只读轮询 |
| `<runDir>` | 支持传入运行目录或含 `.claw/` 的工作区目录；同时读取双层目录 `models/*.json`（或回退 `<workspace>/claw.config.local.json`）中的 `models` 单价估算费用（未配置价格时显示 `-` / `未设置`） |
| `mock` | 使用内置 `MockSource` 双轮剧本进行免 Key 离线演示；可通过 `--speed N`（下限 `0.1`）加速回放 |
| `--dashboard` | 以全屏四面板看板启动（替代默认的 `inline` 对话流） |
| `--dump <view>` | 跑完/加载后向 stdout 输出单次静态渲染并退出 0；支持 `inline`、`chat`、`tree`、`stats`、`diff`、`receipt` |

`TelemetrySource` 串行轮询，按实际读取字节推进偏移，每块最多 64 KiB，跨块保留未完成的 UTF-8 字符和 JSON 行；文件缩短后从头读，已展示的事件不会自动清空。状态解析失败将在下轮重试。

`TelemetrySource` 为只读观察器，不提供 `reply`/`followUp`/`sendNote` 接口；处于 `waiting` 或 `completed` 的历史运行在提示栏给出对应的 `clawminions resume ...` 命令，而非在 `watch` 内直接输入。

## 4. 双布局与交互操作

### 4.1 默认 `inline` 布局（`src/tui/ui/inline.ts`）

- **输入与历史**：光标前的可见区域按字素逆向计算，不会在左侧省略号处拆开 emoji。历史记录保存提交正文而非粘贴占位符；调回历史时重新折叠长内容，返回草稿时恢复草稿自己的粘贴内容。
- **滚动区与底部重绘分离**：`renderInlineItem` 将用户输入、提问（`ask`）、汇报进度（`notify`）、最终交付（`deliver`）、成员间消息摘要（`msg`）、系统/告警/错误输出写入终端正常滚动区（其中提问、进展与交付正文经 `ui/markdown.ts` 进行零依赖终端 Markdown 排版）；高噪音的逐个工具动作（`act`）与流式思考（`think`）经 `inlineVisible` 过滤不刷入滚动区，而是在 `running` 期间于底部动态挂载一行紧凑的「小队实时脉搏」（`renderSquadStrip`），完工即收起。底部原地重绘候选菜单、分隔线、输入行（硬件光标停在输入位以适配中文 IME；多行大段粘贴自动折叠为 `[paste #1 +N lines]` 并在提交时完整还原；空闲时 `↑`/`↓` 翻阅输入历史；输入 `@` 搜索补全工作区文件路径；以 `!` 开头快捷执行工作区命令）和单行状态栏（显示状态、耗时、费用、预算%、最近一次请求输出速率 `t/s` 与云端缓存命中率）。
- **输入与状态行为**：
  - `idle`（零参数待命进入）：回车调用 `source.startGoal` 启动首轮任务（首帧前不创建 `.claw/runs/` 空目录）；
  - `waiting`（待回复澄清）：回车调用 `source.reply` 提交答复；
  - `running`（运行中）：回车调用 `source.sendNote` 向初始成员（`rootId`）排队非打断插话；输入框为空时按 `Esc`（或 `/stop`）仅合作式中止当前轮次而不退出会话；
  - `completed` / `stopped`（已结束）：回车调用 `source.followUp`（即 `continueRun`）开启新一轮热团队追单；
  - `Ctrl+C`：待命或已结束时按一次即退出；运行中连续按两次（2 秒窗口）确认停止并退出。
- **首次工作区提示**：若 `<workspace>/.claw/.style-tip` 不存在，首次打开打印一行当前风格与 `/style`、`/language` 提示并创建该标记文件（只读工作区下跳过写入）。

#### 内置 `/` 命令、扩展命令与选项菜单

输入 `/` 后自动弹出候选列表（**前缀匹配优先，包含匹配兜底**，同时合并插件通过 `api.addCommand` 注册的命令与已启用技能 `/skill:<name>`）；`↑`/`↓` 选择、`Tab` 补全、`Enter` 执行高亮项（`/model`、`/budget`、`/resume`、`/style`、`/language`、`/theme` 按 `Enter` 直接展开可视化选项菜单并用 `✓` 标出当前项）。

| 命令 | 别名 | 作用 |
| --- | --- | --- |
| `/model [profile]` | — | 列出或切换 `models/*.json` 模型组方案，触发插件 `onModelSwitch` 钩子并持久化至 `settings.json` |
| `/budget [tokens\|preset]` | `/limits` | 查看或即时调整 `maxTokens`、`concurrent:N`、`minions:N`、`snapshot:git-shadow`，传 `save` 写入 `limits.json` |
| `/stop` | — | 合作式中止当前运行轮次，留在当前交互会话中继续调整或输入 |
| `/new [goal]` | — | 在同一窗口内重置并开启干净新会话 |
| `/resume [runId]` | — | 弹出当前工作区历史运行选择器并切换水合该会话 |
| `/plugins [id]` | — | 查看 `~/.clawminions/plugins` 与 `.clawminions/plugins` 已扫描插件，传 `id` 切换启用/禁用 |
| `/mcp [server]` | — | 查看已扫描 MCP 服务连接状态与工具数，传 `server` 切换启用/禁用并重连 |
| `/skills [skill]` | — | 查看已扫描 `SKILL.md` 技能列表，传 `skill` 切换启用/禁用；亦支持 `/skill:<name> <task>` 直接点名调用 |
| `/reload` | — | 热刷新 `.env`、`models/`、`limits.json`、`mcp/` 与 `skills/` |
| `/trace [file.html]` | — | 将当前或最近一次运行导出为单文件 HTML 并发泳道甘特报告 |
| `/crew` | — | 以全屏浮层打开「名单 / 成员（`tree`）」面板（`Esc` 或 `q` 返回对话） |
| `/stats` | — | 以全屏浮层打开「统计（`stats`）」面板 |
| `/files` | — | 以全屏浮层打开「船舱 / 文件（`diff`）」面板 |
| `/group` | — | 以全屏浮层打开「群聊（`chat` - `group`）」视图 |
| `/dashboard` | — | 以全屏浮层打开四面板看板（`chat` - `root`） |
| `/style [ship\|plain]` | — | 切换或指定航海/简洁文案风格并保存至 `~/.clawminions/ui.json` |
| `/language [zh\|en]` | `/lang` | 切换或指定中/英文界面并保存至 `~/.clawminions/ui.json` |
| `/theme [name]` | — | 切换或轮换主题配色并保存至 `~/.clawminions/ui.json` |
| `/help` | — | 在滚动区打印内置及插件 `/` 命令清单 |
| `/exit` | `/quit` | 退出界面（运行中需二次确认） |

### 4.2 全屏看板 `dashboard` 布局（`src/tui/ui/controller.ts`）

通过 `--dashboard`、`ui.layout: "dashboard"` 或从 `inline` 执行 `/crew` 等浮层命令进入：

- **面板切换**：仅使用 `Tab` / `Shift+Tab` 在 `chat`（甲板/对话）、`tree`（名单/成员）、`stats`（统计）、`diff`（船舱/文件）间轮换；移除早期 `1`–`4` 与 `d` 快捷键，保证在可输入态下输入数字或字母不会误切面板。
- **全局与面板快捷键**：
  - 全局：`Ctrl+C`（已结束或浮层一次退出，运行中两次停止）、`q`（已结束或浮层退出）、`a`（轮换头像预设 `kaomoji` → `claw` → `minimal` → `none`）、`T`（轮换主题）、`i` / `Enter`（可输入时聚焦输入框，其他非快捷键可打印字符亦直接开始输入；`Esc` 取消输入或从浮层返回）；
  - `chat`：`↑`/`↓` 切换会话（`root` / `group` / 成员）、`PageUp`/`PageDown` 滚屏、`g`/`G` 跳顶/回底、`o` 切换侧栏排序（`tree` / `activity`）、`f` 折叠/展开连续动作；
  - `tree`：`↑`/`↓` 移动光标、`←`/`→` 折叠/展开子树、`Enter` 跳转对应成员对话、`t` 切换子树聚合统计、`f` 轮换筛选（`all`/`active`/`attention`/`retired`）；
  - `diff`：`↑`/`↓` 切换已改动文件、`PageUp`/`PageDown` 滚动 diff 预览。
- **事实展示原则**：不在成员名旁根据授权猜测角色印章，仅在真正交付的 `deliveryActorId` 旁标记 `⚑`；`stepBack` 后初始成员状态显示为「掌舵 / at helm」。

## 5. 皮肤、主题、头像与多语言文案包

### 5.1 配置层叠优先级与环境变量

`loadUserSkinConfig` 按以下顺序合并（后者覆盖前者）：

1. `~/.clawminions/ui.json`（用户全局偏好，受 `CLAWMINIONS_DIR` 覆盖；`inline` 中执行 `/style`、`/language`、`/theme` 时由 `saveUserPreference` 自动写入，保留其他字段）
2. `<workspace>/.claw/ui.json` 与 `<workspace>/.clawminions/ui.json`（工作区局部覆盖，后者优先）
3. `claw.config.json` 中的 `"ui"` 字段（`cli/config.ts` 允许任意非数组 JSON 对象透传）
4. CLI 显式选项：`--skin <theme|path>`、`--avatar <preset>`、`--ascii`/`--unicode`、`--no-bell`、`--dashboard`

随后 `resolveSkin(config, env)` 解析最终 `UiSkin`，当上述层级未指定对应项时回退到环境变量与内置默认值：

| 属性 | `resolveSkin` 代码默认值 | 环境变量回退 | 配置模板 `claw.config.example.json` 显式值 |
| --- | --- | --- | --- |
| `theme` / `preset` | `'reef'` | `CLAW_THEME` | `"theme": "pink"` |
| `avatar` | `'kaomoji'` | `CLAW_AVATAR` | `"avatar": "kaomoji"` |
| `language` | `'zh'` | `CLAW_LANG` | 未设置（按默认值 `'zh'`） |
| `style` | `'ship'` | `CLAW_STYLE` | 未设置（按默认值 `'ship'`） |
| `layout` | `'inline'` | — | 未设置（按默认值 `'inline'`） |
| `charset` | 自动检测（非控制台旧环境为 `'unicode'`） | Windows 无 `WT_SESSION`/`TERM_PROGRAM`/`VSCODE_PID` 时为 `'ascii'` | 未设置 |

### 5.2 主题、头像与文案扩展

- **内置主题（`BUILTIN_THEMES`）**：
  - `reef`（默认，别名 `coral` / `sea`）：蟹壳珊瑚主色 + 深海石板灰，潟湖青等待、阳光沙金工作、海玻璃绿完成，头像池 7 色循环；
  - `pink`（别名 `vice`）、`yellow`（别名 `amber` / `gold`）、`green`（别名 `grove` / `emerald`）；
  - 可通过 `ui.colors` 局部覆盖单个 hex 槽位，或调用 `registerTheme(palette)` 编程注册自定义主题。
- **头像（`AvatarProvider`）**：内置 `kaomoji`（按 `runId` 做 FNV-1a + xorshift 确定性乱序，跨 `resume` 同 `runId` 不变脸；严格 5 列/3 列宽度保证 CJK 对齐）、`claw`、`minimal`、`none`，亦可在 `ui.avatar` 传对象自定义颜文字池，或传入自定义 `AvatarProvider` 实例。
- **四套文案包（`zh`/`en` × `ship`/`plain`）与语言无关 `Phrase`**：
  - reducer 不拼接最终文本，而是存入 `{ k, a }` 结构的 `Phrase`（`@` 前缀参数按角色解析），因此切换 `/language` 或 `/style` 会立即重渲染所有新旧事件；
  - `model.retry` / `model.error` 经 `classifyError` 将错误类型本地化（如 `风浪太大` / `限流` / `Rough seas`），但**始终在括号内原样保留 HTTP 状态码与 `ModelErrorKind`**（如 `风浪太大 (HTTP 429 rate_limit)`）；
  - `ui.behavior.labels`（`rootName`、`youName`、`groupName`、`crewName`）优先级高于文案包默认称谓。

## 6. 限制与已知边界

- 本模块仅负责终端渲染与交互，不包含 Web UI / HTTP 服务；内置 TUI 退出时若任务尚未完成，会触发 `activeRuntime.stop()` 合作式停止（退出码 `2`）。
- `clawminions watch <runDir>` 为只读轮询（200ms 间隔），不支持直接回复澄清或注入消息；续跑或追单请使用 `clawminions resume`。
- `diff` 面板通过 `git diff --no-color --unified=3` 按文件预览（非 Git 仓库或无 git diff 时截取文件前 120 行，最多 300 行），不等同于完整 patch 工具。
