# ClawMinions

[![npm version](https://img.shields.io/npm/v/clawminions.svg)](https://www.npmjs.com/package/clawminions)
[![CI](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml/badge.svg)](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | 简体中文

**ClawMinions（虾兵蟹将）** 是一个基于 **TypeScript / Node.js 22+** 的轻量级动态多智能体（Multi-Agent）编排运行时、交互式终端工具、**Tauri v2 桌面工作台**与**局域网移动端**（当前版本 `v0.4.0`，核心运行时**零第三方运行时依赖**）。

你只需向领队（`orchestrator`）说明目标。领队组建团队，决定成员分工、模型、工具权限、联系人和文件写入范围。成员可以直接协作，团队也能在任务中继续调整。

---

## 界面预览

### 自主建队、请示澄清与上下文监控（桌面端内置免 Key 演示）
> 无需配置 API Key 即可体验完整协同链路：领队动态拉起团队、遇到歧义时附带选项向你请示，左侧实时展示各成员上下文占用圆环。

![ClawMinions 桌面端演示 - 团队创建与请示澄清](docs/show1.png)

### 团队消息与右侧实时产物预览
> 在团队消息旁查看文件改动，右侧滑出 **产物** 抽屉支持 **预览 / 变更 / 追溯**（图中为 `320px` 移动端窄屏实时对比预览）。

![ClawMinions 桌面端 - 交付汇报与 320px 产物预览](docs/show2.png)

### 十人多智能体群聊与实时拓扑追溯
> 真实 10 成员协作运行的 **团队群聊** 与 **追溯** 面板：支持多收件人定向邮箱胶囊、单成员控制、实时吞吐指标（`tok/s`）与自治团队拓扑 / 等待链视图。

![ClawMinions 桌面端 - 多智能体团队群聊与拓扑追溯](docs/show3.png)

---

## 核心特性

- **动态船队编排与递归委派**：不写死岗位模板或单兵二传手外包；支持 `spawn({ members })` 原子建队（用 `brief` 共享目标、`seedFiles` 预载共用资料、`sharedCapabilities` 批量授予共用工具，同批船员与 `waitFor` 上下游默认双向互通）、多级委派（`delegable`）、待命休眠（`standby`）、依赖聚合等待（`waitFor` / `waitMode: "all" | "any"`）、点对点返工闭环（`send` + `wait`）、`stepBack` 建队后让出，以及单成员控制（停止 / 原地重试 / 手动压缩）。持有 `send` 与 `"user"` 联系权的成员可通过 `send({ to: "user", content })` 直接向用户回复。
- **[显式邮箱协议](docs/交流逻辑.md)**：`send` 默认只投递，`sleep: true` 在投递成功后结束本轮。`wait` / `waitFor` 按目标正常 `sleep()` 事件结算，不按普通文本或收到的消息结算。等待期间来信只排队；忙碌成员在当前工具批次结束、下一模型请求前收信。模型普通文本可在成员历史和审计日志中查看，但不会作为消息发给队友或用户。`sleep()` 只结束当前成员本轮执行，不结束整个团队运行。
- **事件驱动与 KV 前缀缓存保活**：成员空闲或等待时不消耗 Token；通过系统提示词前缀静态保活与固定步长历史折叠提升云端前缀命中率，并支持自动（默认 90% 上下文窗口）与手动成员级上下文压缩（`compact.json`）。**缓存命中率与计费完全依据云端 API 返回指标计算**，预算消耗支持按云端缓存命中折算（`cachedInputTokens × 0.2`）。
- **零拷贝写边界、恢复与多模态图片链路**：支持成员级 `writablePaths` 虚拟写边界与 `WorkspaceTracker` 乐观并发冲突检测（CAS）、同目录临时文件原子写与模糊匹配编辑回退、可选 `git-shadow` 零重复拷贝快照回退、`write` / `edit` 的 `AcceptanceGate.protectedPaths` 写保护，以及贯穿 CLI（`--attach`）、TUI（`/attach`、`/paste`、拖入图片）、桌面端与移动端的惰性内容寻址 `image_ref` 图片链路（`events.jsonl` 与 `state.json` 零 base64 持久化）。
- **多协议模型混编、插件、MCP 与 Skill**：内置零依赖多协议 SSE 流式适配器（支持在同一 `models` 配置中按别名混搭 `openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`，支持实时思考/文本流、SSE 空闲超时自愈、自定义 `headers`、按需单价与凭据脱敏）、零依赖 `stdio` / Streamable HTTP MCP 桥接（默认延迟激活）、`SKILL.md` 按需技能、多层 `AGENTS.md` 指令叠加，以及统一插件宿主 `ClawPlugin`（支持 `/reload` 热重载、`setModelFetch` 请求拦截链与双层插件配置）。
- **开箱即用的全端协同体验（TUI · 桌面端 · 局域网移动端）**：
  - **交互式终端（TUI）**：零依赖交互界面（默认 `inline` 滚动对话流 + `--dashboard` 全屏四面板，内置 23 个 `/` 命令、`@文件` 补全、`!命令` 快捷方式、`/attach` 与剪贴板 `/paste` 读图、中英文 × `ship`/`plain` 文案与多套配色主题），支持 `watch` 旁路观察与 `trace --html` 离线并发甘特图分析。
  - **Tauri v2 + React 19 桌面工作台**（[desktop/README.md](desktop/README.md)）：长期保活多工作区 Host（切换工作区不中断后台运行与手机连接）、图形化模型配置中心（支持拉取上游 `/models`）、四房间 IM 协同界面（可折叠思考/工具卡片、引用回复、多收件人胶囊、`Ctrl+F` 搜索）、右侧产物抽屉（`预览 / 变更 / 追溯`）、`.clawrun.json` 归档导入导出与免 Key 交互演示。
  - **Capacitor 7 + React 19 局域网移动端**（[mobile/README.md](mobile/README.md)）：提供已签名 Android Release APK 与桌面端托管的**扫码即用移动网页**，通过 Bearer 配对鉴权与 SSE 断线回放远程查看会话、上传图片并控制团队成员。

```mermaid
flowchart TB
    User["👤 用户（终端 CLI/TUI · 桌面工作台 · 局域网移动端）"]
    Root["🧠 领队（orchestrator）\n理解目标 · 组建团队 · 动态委派能力"]

    subgraph Org["动态多智能体运行时（按需并发 · 空闲休眠 · 邮箱驱动）"]
        Lead["协调 / 子管理节点\n（可获授委派与用户联系权）"]
        Workers["一线执行节点\n（并发执行，按成员限定文件写入范围）"]
    end

    User <-->|"目标 · 图片附件 · 澄清答复"| Root
    Root -->|"动态创建 · 授权 · 移交任务"| Org
    Lead <-->|"邮箱消息 / waitFor 依赖"| Workers
    User <-->|"与已连接成员直接通信"| Org
```

---

## 快速开始

### 环境要求

- **Node.js >= 22**（使用 npm 安装或源码运行时需要；桌面端、Android APK 与独立 CLI 发行包已内置或打包所需运行环境）

### 方式 A：下载预构建发行包（桌面端 · Android · 独立 CLI）

可直接从 [GitHub Releases](https://github.com/Dipsy233/ClawMinions/releases) 下载：
- **桌面工作台**：绿色便携版（`clawminions-desktop-v*-windows-x64.zip`）或 Windows 安装包（`ClawMinions_*_x64-setup.exe`）
- **Android 移动端**：已签名正式版 APK（`clawminions-v*-android-release.apk`）
- **独立 CLI 发行包**：`clawminions-v*-<platform>-<arch>.zip/.tar.gz`，支持通过 `clawminions update` 自动检测并更新

### 方式 B：通过 npm 安装 CLI

```powershell
# 从 npm 全局安装
npm install -g clawminions

# 或无需全局安装直接运行
npx clawminions

# 或从本地源码目录构建并安装
npm run build
npm install -g .
```

### 方式 C：源码运行与开发

```powershell
npm install
npm run build    # 构建 dist/ 与单文件 bundle
npm run check    # 运行类型检查与单元测试
npm test -- tests/debug    # 离线黑盒回归：真实后端 + 本地模型协议服务
npm run demo     # 运行无需 API Key 的离线机制演示（产物写入 .clawminions/experiments/）
```

[后端调试](docs/reference/TESTING.md#debug)：`npm run -s debug -- --workspace ./scratch "你的目标"`，或在进程内调用 `openDebugSession`。两者均使用已配置的模型与真实工具，不启动终端界面。

### 方式 D：统一打包入口（`npm run pack`）

```powershell
npm run pack -- --target=cli       # CLI 库与单文件 bundle（dist/）
npm run pack -- --target=release   # 免安装 CLI 压缩包（release/）
npm run pack -- --target=desktop   # Tauri 桌面端便携包（可追加 --installer 生成安装包）
npm run pack -- --target=android   # Capacitor Android APK（mobile/artifacts/ 与 release/）
npm run pack -- --target=all       # 全量构建 release + desktop + android（支持 --skip-android / --force）
```

---

## 配置与扩展目录

未传入 `--config` 时，ClawMinions 自动初始化并读取全局目录 `~/.clawminions/`（可通过 `CLAWMINIONS_DIR` 覆盖）与当前项目 `<workspace>/.clawminions/`（项目级配置覆盖全局同名项）；配置文件均支持 **JSONC**（`//`、`/* */` 注释与尾逗号）：

```text
~/.clawminions/ 或 <workspace>/.clawminions/
├── .env              # 可选环境变量（不覆盖系统已存在环境变量）
├── AGENTS.md         # 可选多层项目指令（依次合并 ~/.clawminions、.clawminions 与工作区根目录）
├── models/*.json(c)  # 模型组配置（支持顶层全局默认 + 单模型局部覆盖、多协议混搭、自定义 headers，/model 一键切换）
├── compact.json      # 自动上下文压缩（默认 90% 窗口，按请求次数触发默认关闭）
├── limits.json       # 可选预算/轮次/步数上限（默认 0 不限制）及并发、超时与快照策略配置
├── settings.json     # 记录当前激活模型组与分作用域插件 / MCP / Skill 启停状态
├── plugins/          # 自定义插件（*.mjs/*.js 或子目录，支持工具、斜杠命令与钩子）
├── mcp/              # MCP 服务配置（单服务 *.json(c) 或 mcp.json，支持 ${ENV} 变量插值）
└── skills/           # 技能目录（skills/<name>/SKILL.md，按需由 skill 或 /skill:<name> 加载）
```

> 若存在旧版 `claw.config.local.json` 或 `.claw/` 目录，首次启动会自动无损迁移至 `.clawminions/`。自动化脚本或确定性运行也可显式传入 `--config <path>`（参考 [claw.config.example.json](claw.config.example.json)），跳过目录自动扫描。

---

## 常用命令与交互方式

```powershell
# 进入交互式待命终端（支持 /attach /paste /model /budget /plugins /mcp /skills /resume /trace /update）
clawminions

# 指定模型组并直接下发任务（支持可重复 --attach 传入图片）
clawminions --model default --attach mockup.png "按设计稿实现页面"

# 使用显式单文件配置运行（适合脚本化或隔离环境）
clawminions --config claw.config.local.json --workspace . "你的任务目标"

# 跨进程断点续跑（支持澄清答复、中止恢复、已交付团队多轮追问）
clawminions resume latest "补充要求或新一轮目标"

# 旁路观察运行进度，或免 API Key 体验内置 TUI 演示
clawminions watch latest
clawminions watch mock              # 默认 inline 对话流视图
clawminions watch mock --dashboard  # 全屏四面板看板

# 导出运行并发泳道与 KV 缓存诊断报告
clawminions trace latest --html report.html

# 检查或更新 GitHub Releases 最新版本
clawminions update --check
```

### 常用参数速览

| 参数 | 说明 |
| :--- | :--- |
| `--model <profile>` | 指定 `models/<profile>.json(c)` 模型组 |
| `--config <path>` | 显式单文件配置模式（跳过 `~/.clawminions/` 扫描） |
| `--workspace <path>` | 指定工作区根目录（默认为当前目录） |
| `--attach <path>` | 为初始任务或 `resume` 续跑附带图片（`PNG`/`JPEG`/`GIF`/`WebP`，可重复） |
| `--snapshot noop\|git-shadow` | 快照模式（默认 `noop`；需回退能力时启用 `git-shadow`） |
| `--max-tokens <N>` | 覆盖本轮 Token 加权预算上限（`0` = 不限制） |
| `--dashboard` / `--plain` / `--verbose` | 切换全屏四面板看板、静默纯文本输出或实时事件流镜像 |
| `--skin <theme\|path>` / `--avatar <preset>` | 指定 TUI 配色主题（`reef` / `pink` / `yellow` / `green` 或 JSON 路径）与头像预设 |

交互界面内输入 `/` 可呼出命令选择器，包括 `/attach`、`/paste`、`/model`、`/budget`、`/stop`、`/new`、`/resume`、`/plugins`、`/mcp`、`/skills`、`/reload`、`/trace`、`/update`、`/style`（`ship` / `plain`）、`/language`（`zh` / `en`）、`/theme` 等。

每次运行会在工作区 `.clawminions/runs/<runId>/` 下记录结构化事件（`events.jsonl`）、可读日志（`run.log`）、轻量元信息（`meta.json`）、断点状态（`state.json`）与汇总统计（`summary.json`），并支持 `.clawrun.json` 归档导出与导入。

---

## 当前边界与限制

- **本地优先的多端协作架构**：提供 CLI / TUI、TypeScript SDK、独立 **Tauri v2 桌面工作台**（[desktop/README.md](desktop/README.md)）与**局域网移动端**（[mobile/README.md](mobile/README.md)，通过桌面端本机 Bearer 鉴权 HTTP/SSE 网关通信，并支持 `trace --html` 离线泳道报告）；不内置公网多租户云端调度服务。
- **编排软边界而非 OS 沙箱**：能力授权与 `writablePaths` 用于降低上下文噪音和避免并发写冲突，不替代操作系统或容器级权限隔离；`shell` 与外部网络副作用无法通过文件快照撤销。
- **原生四大模型协议 + 插件扩展**：内置 `OpenAIAdapter` 原生支持 `openai-chat`（默认）、`openai-responses`、`anthropic-messages` 与 `google-gemini` 四种 HTTP/SSE 协议；其余私有协议、请求拦截或外部 CLI 执行器可通过 `ClawPlugin` 注册自定义 `ModelAdapter`、`Runner` 或 `setModelFetch` 钩子。

---

## 相关文档

- [文档导航](docs/README.md)：完整的文档目录与阅读顺序。
- [开发指南](docs/DEVELOPER_GUIDE.md)：源码文件地图、配置默认值、事件/账本结构与扩展开发方式。
- [插件与个性化模块化开发指南](docs/reference/PLUGINS_EXTENSIONS.md)：`ClawPluginAPI` 全接口契约、模块化实战模板与插件测试方法。
- [模块参考](docs/reference/CORE.md)：[Core 运行时](docs/reference/CORE.md) · [共享视图层](docs/reference/SHARED.md) · [模型与工具循环](docs/reference/MODELS.md) · [工作区与快照](docs/reference/WORKSPACE_SNAPSHOTS.md) · [终端界面](docs/reference/TUI.md) · [桌面端架构](docs/reference/DESKTOP.md)。
- [当前实现契约](docs/IMPLEMENTATION_CONTRACT.md)：跨模块接口约定与验收命令。
- [离线机制演示](experiments/README.md)：确定性离线机制验证（`npm run demo`）。
- [桌面端说明（Tauri v2）](desktop/README.md)：Tauri v2 + React 19 桌面端打包与使用指南。
- [移动端说明（Capacitor 7）](mobile/README.md)：Capacitor 7 + React 19 局域网移动端结构与 Android 构建说明。
- [变更日志](CHANGELOG.md)：各版本迭代记录。
- [开源协议](LICENSE)：MIT License。
