# Changelog

按真实黑盒测试反馈持续迭代。自 `0.0.3` 起，每次修复合并至 `main` 时递增修订号并同步打 Git Tag（`v0.0.x` / `v0.1.x`）。

## Unreleased

- **桌面端执行轨道**：对话上方按时间显示每名成员的思考、工具调用、文件编辑和消息，成员提问时时间停在提问处。点击或拖动可回看任一时刻的对话与文件改动，不影响正在进行的任务。原统计账本中的泳道图由此取代。
- **桌面端界面重做**：布局、配色和弹窗统一为中性底色；成员颜色在头像、轨道、消息和文件归属中一致，强调色只表示需要你处理。浏览器打开时默认浅色，安装版仍默认深色。
- **演示改为可回放的时间线**：打开后自动播放，在提问处等待选择，两个方案的后续过程和代码改动不同。
- 修复消息列表在上方内容重新测量高度后停止自动跟随的问题（桌面端与移动端）。

## 0.4.0

- 改进团队消息展示，合并广播并标识提及的成员。
- 改进会话恢复、分作用域设置和移动端局域网重连。
- GitHub Release 新增 自动签名的 Android Release APK，校验值见 `SHA256SUMS.txt`。从 Debug 版切换时签名不同，需先备份数据并卸载旧版。

## 0.3.0 (2026-12-19)

- **多模态图片链路（CLI / TUI / 桌面端 / 移动端）**：
  - `read` 工具支持惰性 `image_ref` 持久化，事件流与 `state.json` 零 base64；用户与队友附件按需水合为 `[Attachments]` 信封；
  - CLI 新增可重复 `--attach`，TUI 新增 `/attach`、`/paste` 与拖入路径识别；桌面端新增懒加载图片附件渲染与纯图片消息 `[图片]` 预览；
  - `compactWireHistory` 支持媒体窗口折叠，缺失图片自动降级而不阻断推理。
- **局域网手机端（Capacitor 7 + React 19）**：
  - 新增 `desktop/bridge/lan/` HTTP + SSE 通道：配对码、令牌、CORS、请求去重、有序回放与吊销；
  - 桌面端 `LanAccessDialog` 管理启停、轮换配对码与吊销客户端；移动端实现 IM 会话列表、团队面板与产物查看；
  - 桥接层新增 `sessionKey` 路由，长驻 Host 与按工作区 worker 解耦。
- **插件系统现代化**：
  - 插件目录支持清单元数据、事务回滚、归属追踪、声明式 UI 贡献、双层 `plugin-configs` 校验/脱敏与项目级禁用切换；
  - 新增 `setModelFetch` 钩子供插件链式包裹模型请求，CLI 插件禁用后自动还原 `globalThis.fetch`；
  - 插件 JSON 配置面板重构，代理 URL 凭据自动脱敏。
- **桌面端交互与偏好**：
  - 新增引用回复（`> [@成员 #seq]: 摘要`）解析与卡片渲染、`@成员`/`#文件` 光标感知补全、双人对话聚光筛选；
  - 新增 `wordStyle`（plain/ship）、`language`（zh/en）、`avatarPreset`（kaomoji/claw/minimal）、独立 UI 与代码字号偏好，航海皮肤仍严格隔离于提示词与账本；
  - 聊天视图投影引入 WeakMap 缓存（去重、发送证据、shell 测试命令、touched files），避免流式 tick 上重复 `JSON.parse`；
  - 修复扩展面板 CSS 层叠塌陷，重做插件面板布局；修复聊天收件人与历史操作稳定性。
- **运行时与工程化**：
  - 新增成员控制、手动 Compact、归档导入导出与别名匹配的 profile 切换；流隔离与 `0` 上限的全局 FIFO 请求队列；
  - 单会话改为按运行隔离的无状态结构，压缩与 checkpoint 后崩溃恢复保持一致；
  - 新增双层 `AGENTS.md` 指令支持（全局 + 项目 + 工作区合并）；
  - 构建与打包缓存优化，新增 `npm run pack -- --target=cli|release|desktop|all` 统一入口与 LAN 桥接自启动；
  - 测试规模扩至 **252 项**单元测试 + **45 项**桌面桥接 + **21 项**移动端单测 + **24 项**桌面 Playwright E2E。

## 0.2.0 (2026-12-17)

- **版本更新检测与品牌标识升级**：
  - 新增 `clawminions update [--check] [--force]` CLI 命令、TUI 启动自动检测与 `/update` 斜杠命令，以及桌面端 `AboutModal` 版本信息与一键更新入口；
  - 新增统一版本同步脚本 `scripts/package/set-version.mjs`（`npm run version:set` / `npm run version:check`）及 Tag 触发的 GitHub Releases 自动构建工作流（`.github/workflows/release.yml`）；
  - 更新桌面端品牌图标（`BrandLogo` 与 `src-tauri/icons`）。
- **Tauri v2 桌面协同工作台完善**：
  - 完善实时团队活动折叠、交付真实测试命令证据、房间专注状态、断连重连恢复门禁与目录分组多会话切换；
  - 优化模型配置表单下拉 Portal 与已有列表中添加配置入口。
- **运行时与仓库结构重整（面向后续接手的 Agent 与贡献者）**：
  - **抽出前端无关视图层 `src/shared/view/`**：`RunView`、`reduce*`、`Store`、`state.json` 水合从 `src/tui/model|adapter|state` 上提。此前桌面端只能通过 `@claw-tui/model/view-model` 等深路径引用终端前端内部文件，改一次 TUI 内部结构就会编译失败；现在 `src/tui/` 与 `desktop/` 统一从 `src/shared/view/index.ts` 导入（桌面端经 `@claw-view` 别名），边界单向且可校验；
  - **`src/shared/` 纳入文档体系**：新增 [docs/reference/SHARED.md](docs/reference/SHARED.md) 登记 `jsonc`/`workspace-paths`/`run-locator`/`plugin-entry` 与视图层职责，并在实现契约中新增第 4 条红线；
  - **新增桌面端代码结构文档 [docs/reference/DESKTOP.md](docs/reference/DESKTOP.md)**：三进程链路、NDJSON 协议、前端文件分层与别名边界（此前 11k 行桌面端只有面向用户的 README）；
  - **`scripts/` 按用途分组**：`build/`（编译产物）、`package/`（发行包）、`install/`、`dev/`（基准），`desktop/scripts/` 同步镜像；新增统一入口 `npm run pack -- --target=cli|release|desktop|all`；`desktop/package.json` 补 `esbuild` 依赖使子包自洽；
  - **`tests/` 按 `src/` 分层**：`core/`、`capabilities/`、`runtime/`、`frontend/`、`cli/`；
  - **删除死壳**：`src/cli/config.ts` 与 `src/cli/home.ts`（纯 re-export，仅测试在用）；
  - **拆分 `desktop/src/components/ChatPane.tsx`（1690 → 361 行）**：按职责拆为 `chat/types.ts`（共享类型与纯判定）、`chat/RoomShell.tsx`（房间骨架）、`chat/DemoRoom.tsx`（演示数据投影）、`chat/LiveRoom.tsx`（实时视图投影）、`chat/LiveAnswer.tsx`（待答输入框）。两者均返回同一个 `Conversation` 对象，新增房间类型无需改骨架；拆分后 Vite 产物 hash 与拆分前完全一致，证明渲染输出未变；
  - **拆分 `desktop/src/components/ModelConfigModal.tsx`（1640 → 362 行）**：按职责拆为 `model-form/draft.ts`（协议目录与 JSON↔表单纯转换，无 React 依赖）、`model-form/ProfileListView.tsx`（配置列表）、`model-form/ProfileFormView.tsx`（新建/编辑表单）。两个视图均为受控组件，草稿由编排层持有；`draft.ts` 的转换函数可直接单测。
- **统一项目目录与运行存储治理**：
  - 项目运行数据统一写入 `<workspace>/.clawminions/`（配置、`runs/`、`snapshots/`、`latest.json`、`ui.json`），不再生成第二个 `.claw/` 文件夹；旧 `.claw/` 在启动时自动无损迁移，冲突文件备份到 `.clawminions/.legacy/`，只读命令/桌面端兼容未迁移数据回退；
  - `resume`、等待答复与 TUI 历史会话追问复用原 `runs/<runId>/` 目录并累计 `summary.json` 账本、追加 `events.jsonl`/`run.log`，消除重复时间戳运行目录与重复历史占用；
  - 新增可选 `runsMaxCount`（默认 `0` 关闭）自动清理最旧非活动运行目录，启用时保留当前/受保护会话。

## 0.1.0 (2026-12-05)

- **双层配置中心（`~/.clawminions` + 项目 `.clawminions`）与四大扩展目录自动扫描**：
  - **全局/项目双层配置结构（`src/cli/home.ts`）**：默认扫描 `~/.clawminions/`（可通过 `CLAWMINIONS_DIR` 覆盖）并叠加当前工作区 `<workspace>/.clawminions/`；首次运行若 `models/` 为空且存在旧版 `claw.config.local.json`，自动无损迁移至 `models/default.json` 与 `limits.json`；显式传入 `--config <path>` 时保持原有确定性单文件模式（适合脚本化或确定性运行）；
  - **`models/*.json` 模型组与独立 `limits.json` 解耦**：每个 `models/<id>.json` 代表一套模型组配置（支持 1 个、2 个、3 个或任意自定义命名与描述的模型角色及可选 `meta`），预算与运行参数独立存放于共享 `limits.json`，启动仅对当前激活模型组懒校验密钥，支持 `--model <id>` 或界面内 `/model` 一键切换并记住偏好；
  - **插件模型切换联动钩子与自定义斜杠命令（`src/host/index.ts`）**：`ClawPluginAPI` 新增 `onModelSwitch(({ profile, getLimits, setLimits, loadLimitsFile }) => ...)` 与 `addCommand(...)`；自动扫描 `plugins/` 下单文件或带 `package.json`/`index.mjs` 的子目录插件，允许需要“切换模型自动联动切换配套预算 JSON”的用户直接通过插件实现；
  - **`mcp/` 目录与 `skills/` 技能体系（`src/capabilities/skills/index.ts`）**：`mcp/` 支持单服务 JSON 与通用 `mcp.json`（含 `${ENV}` 环境变量插值与离线容错状态汇总）；新增零依赖 `SKILL.md` 技能扫描与按需只读能力 `skill.load`（启动仅在持有 `skill.load` 的成员静态提示词末尾列出技能名与简介，0 KV 缓存破坏、0 无关叶节点膨胀，支持 `/skill:<name> <task>` 直接点名调用）。
- **CLI 待命会话、全套控制 `/` 命令与编辑器体验补齐（`src/tui/` & `src/cli/index.ts`）**：
  - **零参数交互待命启动**：在任意目录直接运行 `clawminions` 即可进入待命界面（发送首条任务前不创建空 `.claw/runs/`），顶部显示当前模型组、预算与已挂载扩展摘要及缺 Key 提示；
  - **新增 10 个核心交互控制命令**：补齐 `/model`（可视化切换模型组）、`/budget` / `/limits`（查看或调整预算/并发/快照并可写回 `limits.json`）、`/stop`（及 `Esc` 键仅中止当前运行而不退出软件）、`/new`（同窗口开新会话）、`/resume`（历史运行列表选择续跑）、`/plugins`、`/mcp`、`/skills`（状态查看与启停开关）、`/reload`（热刷新目录）与 `/trace`（一键导出 HTML 甘特报告）；
  - **输入与阅读升级**：保留多行粘贴并将长粘贴折叠为 `[paste #1 +N lines]`（提交时还原完整换行）、支持 `Alt+Enter`/`Shift+Enter` 换行、`↑`/`↓` 输入历史、`@文件` 工作区路径搜索补全、`!命令` 快捷执行、运行期底部紧凑小队实时脉搏条，以及零依赖终端 Markdown 排版（`src/tui/ui/markdown.ts`）。
- **双形态软件打包与分发体系（`scripts/build-bundle.mjs`、`scripts/build-release.mjs`、`scripts/install.*`）**：
  - **形态 A（免安装独立发行包）**：`npm run build:release` 生成单文件零依赖 bundle 及平台免安装压缩包（Windows 含原生启动器 `clawminions.exe` 与独立运行时，支持 `bun build --compile`），配套 `scripts/install.ps1` / `scripts/install.sh` 一键安装至 `~/.clawminions/bin`；
  - **形态 B（标准 npm 全局包）**：开放 `package.json` 发布配置，统一提供 `clawminions` 命令入口及精简 `files` 白名单。

## 0.0.19 (2026-12-04)

- **TUI 改为「单对话 + / 命令」，界面文案可切换语言与风格（均为纯前端显示，不进入模型输入输出与运行账本）**：
  - **默认 inline 布局**：对话直接写入终端滚动区（可原生滚动、复制，退出后保留），底部只重绘输入行（仅提示符 ›，颜色与占位文字说明 Enter 的作用）和一行状态（小船 + 状态 + 用时 / 费用 / 预算 / 缓存命中 + 提示）；输入 `/` 弹出可选列表（前缀优先、包含匹配兜底，`↑↓` 选择、`Enter` 执行高亮项、`Tab` 补全）；`/style`、`/language`、`/theme` 这类固定选项命令按 `Enter` 打开选择菜单（当前值带 ✓）：`/crew` `/stats` `/files` `/group` `/dashboard` 以浮层打开原全屏面板（`Esc` 返回对话），`/style ship|plain`、`/language zh|en`、`/theme <name>` 即时切换并写入 `~/.clawminions/ui.json`，`/help`、`/exit`；所有按键归输入框，不再有单字母快捷键冲突；硬件光标停在输入处以便中文输入法候选框定位；
  - **原全屏看板保留**：`--dashboard` 或 `ui.layout: "dashboard"` 启用；
  - **文案包（`src/tui/i18n/words.ts`）**：中文 / English × 航海（ship，默认）/ 简洁（plain）四套，`ui.language`、`ui.style`、`CLAW_LANG`、`CLAW_STYLE` 可配置；reducer 改为存储与语言无关的 `Phrase`，切换后新旧事件统一按当前语言渲染；`labels.*` 覆盖仍优先于文案包；
  - **新项目提示**：首次在某个工作区打开时提示当前风格与 `/style`、`/language`（标记写入 `.claw/.style-tip`，每个项目只提示一次）；
  - **模型错误**：括号内直接保留原始原因（如 `风浪太大 (HTTP 429 rate_limit)`、`不见了! (timeout)`、`漏水了 (HTTP 400)`、`模型逃跑了 (HTTP 500)`），简洁风格为 `限流 / 超时 / 请求错误 / 服务端错误 (...)`；
  - **新主推配色 `reef`（默认）**：蟹壳珊瑚主色 + 深海石板灰，等待为潟湖青、工作为阳光沙金、完成为海玻璃绿，头像底色取珊瑚 / 潟湖 / 沙 / 海带 / 水母 / 虾 / 深海七种；`pink` / `yellow` / `green` 保留；
  - **`--dump inline`**：离线打印 inline 布局下的完整对话与底部区域。
- **TUI 航海风文案与顶栏精简（仅前端显示，不进入任何模型输入输出）**：
  - **角色与界面用词**：用户称「船长」、初始成员称「大副」（`ui.behavior.labels` 可改），成员列表标题「虾兵蟹将」（新增 `labels.crewName`）；拉人显示「xx 被捞上船了 · @谁 撒的网」，裁撤显示「丢到海里了」，交付为「靠岸」，验收门禁为「验货」，快照为「抛锚点」，停止为「搁浅」；`stepBack` 显示为「掌舵」，大副思考时随机显示「钓鱼中 / 捞蟹中 / 给鱼缸换水…」；四页更名为「甲板 / 名单 / 统计 / 船舱」；去掉甲方 / 乙方 / 总包 / 锦囊 / 追单等说法，统计页与账单改为「用时 / 产出 / 花费」；精简主题与文案命名；
  - **错误分类**：429「风浪太大」、超时「等太久了」、连接「失联了」、额度「钱袋空了」、密钥「船票不对」、其他 4xx「漏水了」、5xx「模型逃跑了」，括号内保留原始原因与 HTTP 码；
  - **去掉按能力猜测的身份印章**（招人 / 交付 / 提问）：仅在真正调用 `org.complete` 的成员旁标 ⚑；
  - **顶栏**：标题换成工作区路径；运行时左侧小船 `\_▲_/` 在浪上漂动，空闲时静止（`GlyphSet.brandFrames` 可自定义）；去掉 spinner 与预算条；
  - **脉搏条**：去掉标签、方括号与印章，只在甲板页侧栏不可见时显示；
  - **按键**：页面切换只用 `Tab` / `Shift+Tab`，移除 `1`–`4` 与 `d`，数字及其他非快捷键字符可直接开始输入。

## 0.0.18 (2026-12-04)

- **零依赖差分全屏 TUI 前端接入与三款高对比分裂互补调色皮肤（`src/tui/`）**：
  - **零生产依赖差分渲染底座（`src/tui/term/`）**：基于 CSI 2026 同步帧输出、逐行 Diff 刷屏、CJK/ANSI 精确列宽折行、Grapheme 码点级行编辑器与 OSC 7501 终端状态协议实现全屏 TUI，交互式 TTY 默认自动挂载，非 TTY、`--plain` 与 `--verbose` 自动退化为静默纯文本模式；
  - **三款定制主题与解耦皮肤接口（`src/tui/skin/`）**：精调 `pink`（霓虹晚霞粉 + 海湾青互补）、`yellow`（落日流金黄 + 海岸蓝互补）、`green`（格罗夫翡翠绿 + 现金青柠互补）三款内置色板及默认等宽颜文字徽章（`kaomoji`），开放 `config.ui`、`.claw/ui.json`、`--skin`、`registerTheme` 与 `AvatarProvider` 自定义扩展接口，支持运行中 `T`/`a` 热键切换；
  - **四大招牌面板、同进程全闭环交互与 `watch` 命令**：内置甲方台（含班子脉搏条、连续动作折叠、澄清答复、运行中无损插话 `sendFromUser` 与交付后原班热缓存追单 `continueRun`）、分权契约沙盘（权力印章、领地围栏、具名阻塞链）、实时并发泳道与缓存省钱效能屏、改动文件 `git diff` 验货台及退出留痕回执；CLI 新增 `clawminions watch [runDir|latest|mock]` 旁路观察与离线演示子命令。

## 0.0.17 (2026-12-04)

- **统一插件与前端宿主桥接（`ClawPlugin` / `CliRuntimeBridge`）及实时可观测事件契约**：
  - **显式插件宿主（`src/host/index.ts`）**：新增零依赖 `PluginRegistry`、`loadPluginModule`、`ClawPluginAPI`（`addCapability`、`setModelAdapter`、`setRunner`、`addSnapshotMode`、`onEvent`、`onState`、`setTuiHost`）与根 SDK barrel `src/index.ts`，支持 `config.plugins`、`--plugin <path>` 与编程式挂载；
  - **同进程交互式 TUI 桥接（`CliRuntimeBridge`）**：`ClawConfig` 透传可选 `ui` 个性化配置块，`FileTelemetry` 新增 `onPersistState` 零反序列化内存快照回调，CLI 支持首帧事件缓冲回放、`replyQuestion`、`continueRun` 热团队多轮追单、`sendFromUser` 与 `--plain` 纯文本静默降级；
  - **全链路结构化事件与实时插话**：补齐 `runtime.start`（`goal`/`limits`/`continuedFromPhase`）、根成员首帧 `minion.spawn`（含 `name`/`capabilities`/`instructionsPreview`）、`LlmRunner` 工具执行前 `tool.start`、`user.question.interrupted`（同时修复被中断在途同伴误结算下游 `waitFor` 的问题）、`user.resume.answer`、`wait.settled`、`budget.tokens`、`workspace.denied`、`workspace.conflict`、`ModelErrorKind` 错误分类、非打断式运行中用户插话 `Runtime.sendFromUser` 与按需可选 `org.notify_user`。
- **工程边界加固、零拷贝快照与按需 MCP 桥接**：
  - **零依赖 MCP 能力桥接（`src/capabilities/mcp/index.ts`）**：支持 `stdio` 与 Streamable HTTP MCP 服务端，默认以 `deferred: true` 能力包挂载，未激活前零 Schema Token 开销；
  - **递归退役、多模态与截断自愈**：`org.retire` 支持 `recursive: true` 整棵子树裁撤；`OpenAIAdapter` 支持多模态 `contentParts`、错误凭据自动掩码、`finish_reason=length` 用量记账与 `LlmRunner` 单步分块自愈；`FileTelemetry` 支持 `cachedInputCostPerMillion` 缓存折扣估价；
  - **工作区原子写、零重复拷贝 `git-shadow` 与 CLI 体验**：`workspace.write`/`edit` 采用同目录临时文件原子替换；Git 根目录下 `git-shadow` 直接利用 Git 对象库与私有索引实现零双倍拷贝抓拍/恢复并支持 `maxSnapshots` 自动淘汰与 `AbortSignal`；`loadConfig` 严格拦截未知配置键，CLI 支持 `--opt=value`、`--` 结束选项与自动 `.env` 加载。

## 0.0.16 (2026-12-04)

- **协作唤醒去噪、KV 前缀缓存步长稳态与系统提示词去过拟合**：
  - **下游等待拓扑感知（`RunnerContext.awaitedBy`）**：运行时向当前成员注入正在通过 `waitFor` / `org.wait` 等待其完工的下游队友列表（仅挂载于单步尾部状态，不污染 `system` 前缀），并修正 `Reporting` 死板强制汇报规则——已被下游监听的成员完工直接收工移交，消除休眠总包被冗余 `org.send` 误唤醒的额外开销；
  - **固定步长折叠（`WIRE_FOLD_STRIDE`）修复滑动窗口击穿缓存**：`compactWireHistory` 在超长上下文触发旧工具输出折叠时采用固定步长分块推进水位，避免原先 `history.length - N` 滑动窗口每走一步都改写中间消息、连续击穿后半段 KV Prefix Cache；
  - **实验驱动的提示词去过拟合与分层管理回归**：移除 `prime.txt` 与 `buildSystemPrompt` 中针对特定题型的具象清单与冗余说教，保留经四类对比实验（`003`/`006`/`009`/`011`）验证的核心物理边界（单文件/不可分割任务不硬拆文件、多模块自动分层组队、`writablePaths` 下内联临时校验与大表区间抽样），`009` 单篇草案开销下降 86%（`3.0w` Tokens），`003` 六人三档并发零误唤醒全绿，`011` 财务盲测 90.9% 缓存命中 100% 精确通过。

## 0.0.15 (2026-12-04)

- **用户自定义模型分级别名与底层推理参数解耦**：
  - 移除 Agent 侧全部 `thinkingLevel` 接口（`MinionSpec.thinkingLevel`、`ModelRequest.thinkingLevel`、`ModelConfig.thinkingLevels`、`org.spawn`/`org.spawn_team`/`org.configure` 中的 `thinkingLevel` 字段及 CLI 全局 `--thinking-level`/`--thinking-field` 覆盖），不再让模型直接选择或感知底层思考等级；
  - 模型型号、思考等级（`thinkingLevel` / `thinkingField`）、专有请求参数（`requestOptions`）、网关地址与成本描述统一收敛至用户在 `claw.config.json` 中自定义的模型别名（如 `planner` / `manager` / `worker` 或 `high` / `medium` / `low`）；
  - `buildModelHints` 仅向拥有委派权的成员展示用户配置的别名说明（`description`）与相对成本提示，总包与子主管仅通过选择 `model: "<alias>"` 按角色职责完成分级调度，且运行账本 `byModel` 天然按用户定义档位独立统计开销（`003` 四包并发修复实测 `121.6s` 一次全绿通过，总包 `planner` 自动将模块实现分配给 `worker`、验收整合分配给 `manager`）。

## 0.0.14 (2026-12-04)

- **由四阶高拟真梯度实测（`011`–`014`）驱动的五项内核与协议加固**：
  - **SSE 流式分片空闲超时自愈（`OpenAIAdapter.streamIdleTimeoutMs`）**：新增可重置分片/首包空闲计时器（默认 `90s`），当网关或上游连接在 HTTP 200 SSE 流中途静默假死时自动中止当前尝试并触发内置指数退避重试，消除整轮傻等 300s 超时失败（由 `014` 压测捕获）。
  - **KV Prefix Cache 经济学加权预算（`Runtime.budgetTokens`）**：账本 `usage.totalTokens` 保持 100% 原始精确统计，而预算阈值（`warnTokens` / `maxTokens`）将服务商已命中的 `cachedInputTokens` 按 `0.2x` 权重折算（未缓存输入与输出仍按 `1.0x` 计），并在单步剩余额度临近硬停线时升级为显式 `FINAL CALL BEFORE HARD STOP` 强收尾指令，解决多轮活体组织保留热上下文时被廉价缓存重放误杀的问题（由 `011`/`012`/`014` 捕获）。
  - **跨轮次 `org.configure(waitFor)` 完工目标自动结算（`reconcileIdleWaiters`）**：修复多轮演进中子成员在总包编排期间已提前完工回到 `idle`，随后总包再对 `integrator` 配置 `waitFor` 时陷入永久等待死锁的时序缺陷（由 `014` 第 2 轮捕获）。
  - **无 `shell` 叶子防空转、大表抽样读取与跨轮缓存保活指引**：`buildSystemPrompt` 严格按成员是否持有 `workspace.shell` 区分完工准则（消除无 `shell` 代码写手反复读隔壁文件“肉眼自检”空转 9 轮及越界写临时自检脚本的 13 万 Token 损耗，由 `013` 捕获）；补充大 CSV/JSONL/日志行区间抽样、内联临时计算清理、跨轮次用 `initialMessage`/`org.send` 替代改写 `instructions` 保活前缀缓存，以及锁契约一线编码成员默认 `thinkingLevel:"none"` 防单步长考阻塞（`011`–`014` 全四阶梯度及外部盲测 `verify.mjs` 100% 通关）。

## 0.0.13 (2026-12-04)

- **零拷贝虚拟写边界（`MinionSpec.writablePaths`）**：
  - `org.spawn`、`org.spawn_team`、`org.configure` 支持按成员声明相对 POSIX 路径/通配符写范围（支持前缀目录简写与 `!` 排除项，如 `["packages/query/**", "!**/*.test.mjs"]`），在 `workspace.write`/`edit` 本地毫秒级拦截越界写入，无需重型 `git worktree` 克隆即可防止多成员并发踩踏与误改只读测试/规格文件。
- **契约化客观验收门禁（`AcceptanceGate` on `org.complete`）**：
  - 总包（持有可转授 `org.complete`）可在 `org.spawn_team`、`org.spawn` 或 `org.configure` 时绑定轻量验收门禁 `gate`（`requiredFiles` 必达产物、`forbiddenPatterns` 禁用词/残留正则零命中、`protectedPaths` 基于 SHA-256 摘要锁定的防篡改文件及 `command` 验收命令）；下游调用 `org.complete` 时自动完成全量硬指标校验，未通过则精确列出全部违规项打回修补（非可转授叶节点无法清除门禁），跨 `waiting`/`stopped` 断点持久化并在新一轮 `completed` 续写目标开始时自动重置。
- **渐进/竞速流式唤醒（`waitMode: "any"`）、热重配信箱保活与工具参数确定性自愈**：
  - `MinionSpec.waitMode` 与 `org.wait({ mode: "any" })` 支持首个关注目标落定即唤醒（自动附带 `[Still active: ...]` 列表，配合 `org.retire` 实时 `AbortSignal` 中断慢分支实现双路竞速或渐进式整合）；
  - `org.configure` 新增 `waitFor` / `waitMode` 热重配支持（与同批 `org.send` 顺序无关），并修复重配 `contacts` 时误断开与上级 `parentId` 信箱连接的问题；
  - `LlmRunner` 新增零依赖 `repairJsonArguments` 兜底（仅在原生 `JSON.parse` 失败时修复长字符串内裸双引号、未转义换行/制表符与尾随逗号），消除大参数工具调用的 20k+ Token 重试税（黑盒实测：`003` 四包并发修复耗时由 186.6s 降至 127.3s、提速 32%，`integrator` Token 下降 78%；`004` 双域八模块迁移耗时由 151.6s 降至 115.6s、提速 24%，均 0 错误一次通过）。

## 0.0.12 (2026-12-04)

- **按角色动态调档的「算力与思考齿轮」（`MinionSpec.thinkingLevel` & `"none"` 极速直通）**：
  - `MinionSpec`（`org.spawn`、`org.spawn_team`、`org.configure`）与 `ModelRequest` 支持按成员覆盖 `thinkingLevel`（`ModelConfig` 可选配置 `thinkingLevels` 作为候选提示）；传 `"none"` 可在单模型配置下显式为常规锁规格执行成员省略推理字段，将深思考算力聚焦在总包研判、复杂设计与终审验收上。
- **跨轮次「活体组织记忆」、多播调度与批量整合减税**：
  - `Runtime.continueRun` 在对已 `completed` 组织发起新一轮用户目标时开启独立的本轮 `maxTokens`/`maxTurns` 预算窗口，同时在 `state.json` 与 `WorkspaceTracker` 间持久化恢复 `touchedByMinion`，并在 `teamSummary` 展示各存活成员已负责的文件归属，使多轮迭代可直接唤醒热上下文原负责人（86%–95% KV 缓存命中）做增量修改；
  - `org.send` 新增 `toIds` 多播群发支持；升级批量读取/批量修订整合指引与“基于已有工作区规格编写初稿不误阻断”策略（黑盒实测：用例 `008` 总 Token 由 27.2 万降至 13.4 万、节省 51%；三轮渐进式用例 `005` 首次全流程三轮通关）。

## 0.0.11 (2026-12-04)

- **开放式思考等级与模型请求透传（`thinkingLevel` / `thinkingField` / `requestOptions`）**：
  - `ModelConfig` 支持 provider 自定义思考等级 `thinkingLevel`、目标字段 `thinkingField`（默认 `reasoning_effort`）及专有 `requestOptions` 原样透传，不做枚举限制；CLI 新增 `--thinking-level` / `--thinking-field` 单次运行覆盖，并在 `buildModelHints` 与运行摘要中展示思考等级提示。
- **总包与专职对接角色的需求获取及跨轮次等待恢复**：
  - 升级 `src/prompts/prime.txt` 与 `buildSystemPrompt`：明确普通文本对用户不可见，阻塞可执行交付的关键未知必须经 `org.ask_user` 确认；支持总包直接发问或按需委派精简客户对接角色（`workspace.read`、`org.ask_user`、`org.send`）专职挖掘需求，同时消除写手对刚生成纯文档的冗余多轮复读；
  - `Runtime` 持久化与 `Runtime.hydrate` 完整保存/恢复 `waitStates`（`org.wait` 与 `waitFor`），并保持等待用户答复的 `askingActor` 为 `waiting` 状态，确保专职对接角色跨 `resume` 轮次向用户提问时不会提前误唤醒总包或下游执行成员（用例 `006` 实测 10.8s 问齐全部 7 类核心约束并零报错并发交付；用例 `009` 免问草案 54.6s 零追问直出）。

## 0.0.10 (2026-12-02)

- **CLI 静默终端输出与结构化日志落盘（`run.log` / `--log`）**：
  - 每次运行默认将带时间戳的人类可读事件流（模型步数、工具调用/错误、组织变更、澄清提问）写入 `.claw/runs/<runId>/run.log`，并支持通过 `--log <path>` 同步写入指定日志文件；
  - 终端默认保持清爽克制：不再向终端刷出工具调用过程，也不再倾倒整段 `Ledger` JSON，仅输出澄清提问、最终交付正文与 3 行精简摘要（`Summary` / `Log` / `State`）；保留 `--verbose` 显式实时镜像至 `stderr`，显著降低人工与 AI 测试阅读终端时的噪音与 Token 消耗。

## 0.0.9 (2026-12-02)

- **自治乙方团队编排原语（`org.spawn_team`、`waitFor`、`start:"standby"`、`manager` 移交）**：
  - `MinionSpec` 与 `org.spawn` 新增 3 个通用可选字段：`waitFor`（出生即 0-Token `waiting`，待上游落定后自动带汇总回复与客观 `touchedFiles` 唤醒）、`start: "standby"`（0-Token 休眠待命直至收到消息）与 `manager`（将 `parentId`、默认连通与失败通知路由移交给指定存活后代，且非 manager 的下游 `waitFor` 成员不会被可恢复上游失败提前误唤醒）；
  - 新增原子批量建队能力 `org.spawn_team({ members, stepBack })`（`Runtime.spawnTeam`）：单次调用声明全队拓扑，支持任意顺序的前向 `contacts`/`manager`/链式 `waitFor` 引用；`stepBack: true` 允许总包建队后跳过尾随模型步立刻休眠并释放并发槽位。
- **退居二线感知、实时预算剩额与联系人可见性**：
  - 当总包已下放 `org.complete` 并休眠退居二线时，`budget.warning` 直达活跃/等待中的交付负责人而不无故吵醒总包；
  - `RunnerContext` 新增 `budgetStatus()`，跨过 `warnTokens` 后在 wire tail 动态展示当前实时剩余 Token（未超预警线前 0 字节开销，不破坏 KV Cache），修复 `waitFor` 下游醒来看到过时剩额的问题；
  - `teamSummary()` 为已连通队友附加 `contact` 标记，`buildSystemPrompt` 显示 `Manager` 归属，`org.send(yield:true)` 汇报正文为 `settleWaiter` 提供兜底。
- **去中心化总包与协作提示词升级**：
  - 更新 `src/prompts/prime.txt` 与 `buildSystemPrompt`：小任务保持单兵直出；多单元/多阶段任务优先以 `org.spawn_team(..., stepBack: true)` 一次性拉起含 `org.complete` 的自闭环乙方团队并退居二线，减少总包中心路由瓶颈与上下文膨胀（同日黑盒 A/B 实测：`003`/`004` 总包 Token 占比由 30%–71% 降至 9%–21%，全队 Token 节省 16%–29%，`001` 仍保持 14s/14.7k 单兵直出）。

## 0.0.8 (2026-12-02)

- **完整历史 KV Prefix Cache 保持与缓存/推理账本观测**：
  - 将易变的 `Live teammates` 与 `Final step` 从 `buildSystemPrompt`（`messages[0]`）移至 wire 末尾临时注入（`buildStepContext` / `attachStepContext`），保证系统提示在多成员并发周期内字节级稳定、不再击穿整段对话历史缓存；
  - `OpenAIAdapter`、`Runtime` 与 `FileTelemetry` 解析并汇总 `cachedInputTokens`（`prompt_tokens_details.cached_tokens` / `prompt_cache_hit_tokens` / `cache_read_input_tokens`）与 `reasoningTokens`，`--verbose` 实时显示 `cached=N`（实测 `001`/`003`/`004` 缓存命中率达 71.7%–82.4%）；同时增强非 JSON 200 响应的错误诊断（含状态码、Content-Type 与摘要）。
- **只读工具同轮并发与写操作屏障**：
  - `CapabilityDefinition` 新增可选 `readOnly` 标记（`workspace.read`/`list`/`search`、`org.list`/`diff`）；`LlmRunner` 将同一回复中连续的只读调用并发执行，遇到写或组织变更调用自然作为顺序屏障并保持原始 `toolCallId` 顺序。
- **模型路由提示与委派减税（`seedFiles`、免 `org.send` 叶子交付、唯一名解析）**：
  - `ModelConfig` 新增可选 `description`，CLI 自动结合单价倍率生成路由提示透传给各级委派者；
  - `org.wait` 在落定时自动透传未发 `org.send` 的一次性叶子成员完整末轮回复（上限 1500 字，含竞态早结束场景）；`org.spawn` 支持 `seedFiles` 预加载有界带行号工作区切片；组织工具与 `contacts` 均支持按 ID 或唯一存活 `name` 解析，支持同轮建队即连线。
- **乐观并发冲突检测（CAS）、客观改动透传与语义空转预警**：
  - 新增 per-run `WorkspaceTracker`：检测跨成员过期写入/编辑冲突（防止并行静默覆盖，`seedFiles` 自动预登记已读版本，`org.restore` 自动重置冲突状态），并通过 `RuntimeOptions.touchedFiles` 在 `org.wait` 汇总与 `org.send` 汇报中自动附带实际修改文件清单；
  - `LlmRunner` 新增语义级连续报错检测（仅计 `tool.error`，同一工具连错 2 次附纠偏提示，连续全报错步数达上限自动 `error_loop` 暂停）。
- **能力分组按需展开、断点续跑（`resume`）与轨迹诊断（`trace`）**：
  - `CapabilityRegistry` 支持 `bundle` 分组、`CapabilityGrant.deferred` 延迟加载、`"bundle:<name>"` 整体委派与 `cap.activate` 按需激活；
  - 新增 `Runtime.hydrate` / `continueRun` 与 `clawminions resume <runDir|state.json|latest>`，支持 `waiting` 澄清、`stopped` 提预算续跑与 `completed` 多轮甲方续写；
  - 新增零依赖 `clawminions trace [runDir|latest] [--html report.html]`，输出终端并发泳道、Top 5 瓶颈步、KV Cache 骤降告警及离线单文件 HTML 甘特报告。

## 0.0.7 (2026-12-02)

- **能力驱动的通用分层系统提示词（`buildSystemPrompt`）**：
  - 将原先集中在 `prime.txt` 且偏代码/单测场景的分工与工具规则拆解为「极简入口身份 + 运行时按能力动态拼装的去领域化通用协议」：`src/prompts/prime.txt` 仅保留初始总包身份定位；`LlmRunner` 导出 `buildSystemPrompt`，按成员实际持有的能力子集按需注入 `Runtime`、`Delegation`、`Workspace`、`Reporting`/`Delivery`、`Clarification`、`Snapshots` 协议块。
  - **多级递归自动继承 & 一线执行零冗余**：任何层级持有 `org.spawn`/`org.configure` 的管理者都自动获得通用分权与并行吞吐策略（1–2 步轻摸底、独立单元尽早并发并同轮合并 `org.spawn` + `org.wait`、下放 `delegable: true` 与 `yield: true` 汇报约定），不再依赖用户提示词或上级重复粘贴；无委派/交付/快照权限的一线成员不支付无关协议 Token（实测 step-1 仅约 1.6k–1.9k tokens）。
  - **KV Prefix Cache 友好排布与去重**：将静态协议与半静态能力/模型别名列表统一前置，把每步变化的 `Live teammates` 与 `Final step` 置放末尾，并移除 CLI 在初始指令里重复拼接的 `Configured model aliases`。

## 0.0.6 (2026-12-02)

- **多级递归 `org.wait` 与 `waiting` 状态**：为调用 `org.wait` 的成员引入显式 `waiting` 状态（`org.list`、`Live teammates` 与死锁花名册均可见其等待对象），修复二级域负责人递归派发三级子成员并调用 `org.wait` 时误变 `idle` 导致上级总包被提前唤醒的缺陷。
- **递归分权模型别名校验与自动透传**：`RuntimeOptions` 新增可选 `validModels`（CLI 自动传入全部配置别名），在 `start`/`spawn`/`configure` 阶段即时拦截拼错或未配置的模型别名而不浪费 `maxMinions` 额度与失败唤醒；`LlmRunner` 为所有具备 `org.spawn`/`org.configure` 能力的成员（含递归创建的二级主管）自动注入 `Available model aliases` 列表。

## 0.0.5 (2026-12-02)

- **批量局部编辑**：`workspace.edit` 支持 `edits[]` 数组在单次调用中按顺序完成同一文件的多处局部替换（内存原子应用，任一项失败不写入残缺文件），兼容原有单次 `oldText`/`newText` 参数与 CRLF/LF 换行保持，减少整文件 `workspace.write` 重写带来的双倍 Token 开销。
- **精细化预算预警与末步提示**：`Runtime` 跟踪最近单次模型请求 Token 消耗，在 `budget.warning` 中明确剩余额度与末步风险（当剩余额度接近单步消耗时提示在本回复内合并收尾写入与 `org.complete`）；当总包正在 `org.wait` 等待活跃子成员时，预算预警先直达运行中子成员并排队待总包落定后一并送达，避免提前唤醒空耗；默认 `maxTokens` 调整为 `250000`（适配多成员并行场景），CLI 新增 `--max-tokens N` 单次覆盖选项；`LlmRunner` 在单次 wake 到达最后一步（`maxSteps`）时附加末步提醒。
- **长上下文线级折叠**：`LlmRunner` 新增确定性 `compactWireHistory`（仅在历史超过 80k 字符时触发，不影响常规运行的提示词前缀缓存），将较早的大段 `tool` 返回折叠为头尾摘要，完整保留 `tool_call_id` 配对与持久化历史。
- **工具描述瘦身、可读 Wire 名称与上下文减噪**：`OpenAIAdapter` 将含点号工具名优先映射为可读短名（如 `workspace.read` → `workspace__read`，仅在碰撞或超长时回退 SHA-256 哈希），消除模型偶发拼错 61 位哈希并降低每步 Token 开销；精简工作区与组织工具描述；`LlmRunner` 为持有 `org.spawn` / `org.configure` 的成员直接提供 `Delegable capabilities` 单行清单，且按成员是否持有 `org.send` 动态调整 `PROTOCOL` 与预警提示；`org.wait` 在无显式汇报时附带成员最终回复摘要。

## 0.0.4 (2026-12-02)

- **工作区工具与 Windows Shell 体验**：
  - `workspace.shell` 在 Windows 下优先解析 Git Bash（含 `MSYS_NO_PATHCONV=1`），其次 PowerShell（UTF-8 输出编码），最后回退 `cmd.exe`，并在工具描述中明确告知当前 OS 与 Shell，消除真实测试中反复踩坑 `cmd.exe` 引号/多行命令/GBK 乱码的无效轮次。
  - 新增零依赖 `workspace.search`（字面量/正则、忽略 `.git`/`.claw`/`node_modules`/二进制文件，输出 `path:line: text`）。
  - `workspace.read` 输出 1-based 行号（`N| text`）并修正越过 EOF 时的 `endLine`；`workspace.write` / `workspace.edit` 返回写入后的总行数 `lines`；`workspace.list` 移除重复的 `content` 字段以节省约一半列表 Token；`workspace.edit` 容忍 CRLF/LF 差异并保留原文件换行符，同时对同路径并发写入/编辑按内存队列串行化；越界路径报错明确提示使用工作区相对路径。
- **推理模型适配与诊断降噪**：
  - `OpenAIAdapter` 在 SSE 与非流式响应中提取 `reasoning_content`（或 `reasoning`），并在同一轮多步工具调用内原样回传（跨轮次自动丢弃以控成本），避免 DeepSeek 等推理模型每步丢失思维链。
  - 将 HTML 形态的网关错误页（如 Cloudflare 524）提炼为简洁单行诊断文本，不再将大段 HTML/CSS 塞入错误日志与上级通知。
- **中途可观测性与协作减噪**：
  - `RunnerContext` 新增 `checkpoint()` 与 `teamSummary()`：`LlmRunner` 每完成一步工具调用即持久化历史到 `state.json`（超时/中断不再丢失对话记录），并在存在其他存活成员时于系统上下文附带单行 `Live teammates` 摘要；`tool.complete`/`tool.error` 记录参数预览。
  - CLI 同时监听 `SIGTERM` 与 `SIGINT`，并增强 `--verbose` 输出（显示步数、Token、耗时与工具名/错误）。
  - 新增可选聚合等待能力 `org.wait`（等待指定成员或全部活跃直接子成员汇报/结束后一次性批量唤醒，失败或系统预警立即打断）及 `org.send({ yield: true })`（汇报后立即休眠省去尾随空步骤）；`org.spawn` / `org.configure` 省略 `delegable` 默认按 `false` 处理（并容忍简写能力名字符串）；`org.send` 返回 `recipientStatus`（`waking` / `running` / `queued`）；`budget.warning` 同步提醒运行中的子成员及时收尾汇报；更新 `PROTOCOL` 与 `prime.txt` 减少冗余重写与 Shell 复验。

## 0.0.3 (2026-12-02)

- **SSE 流式请求**：`OpenAIAdapter` 默认启用 `stream: true`（含 `stream_options.include_usage`）并支持 `stream: false` 与 JSON 自动回退，解决长响应触发上游网关 `HTTP 524` 超时问题（`32ba928`）。
- **版本化基线**：`package.json` 版本统一调整为 `0.0.3` 并建立变更日志与 Tag 约定，配合黑盒测试报告按版本回溯对比。

## 0.0.2 (2026-12-02)

- **唤醒内实时预警**：`RunnerContext.drainMessages()` 使 `LlmRunner` 在单次唤醒的每一步前实时拉取新入队消息，确保 `budget.warning` 立即送达模型（`4eb460b`）。
- **工作区边界收敛**：`workspace.*` 工具屏蔽 `.claw` 目录，防止模型将临时脚本写入运行账本（`4eb460b`）。
- **提示词收敛**：更新 `src/prompts/prime.txt`，明确按任务体量核验后及时调用 `org.complete`，减少无效自检循环（`4eb460b`）。

## 0.0.1 (2026-12-01)

- 初始可运行 MVP：薄内核调度、动态递归分权、OpenAI 兼容工具循环、故障恢复、预算止损、重试与独立运行账本（`98d0eb9`、`170a54a`）。
