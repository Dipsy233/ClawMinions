# ClawMinions

[![npm version](https://img.shields.io/npm/v/clawminions.svg)](https://www.npmjs.com/package/clawminions)
[![CI](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml/badge.svg)](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | 简体中文

**ClawMinions（虾兵蟹将）** 是一个基于 **TypeScript / Node.js 22+** 的轻量级动态多智能体（Multi-Agent）编排运行时与交互式命令行工具（当前版本 `v0.2.0`，**零第三方运行时依赖**）。

你只需向初始节点给出任务目标，它会自动判断是否需要组建团队，并在运行时动态创建执行成员、分配不同模型档位、划定文件写边界与客观验收标准，以事件驱动的方式并发完成任务并交付结果。

---

## 核心特性

- **船队协同编排与递归委派**：不写死岗位模板或单兵二传手外包；支持 `spawn_team` 原子建队（用 `brief` 共享目标、`seedFiles` 预载共用资料、`sharedCapabilities` 批量授予共用工具，再按成员追加能力；同批船员与 `waitFor` 上下游默认双向互通）、多级委派（`delegable`）、待命休眠（`standby`）、依赖聚合等待（`waitFor` / `waitMode: "all" | "any"`）、下游点对点返工闭环（`send` + `wait`）与 `stepBack` 休眠。入口无需中转结果：持有 `"user"` 联系权的成员可通过 `send({ to: "user", content })` 直接向用户回复，全员空闲即自然收敛完成。
- **事件驱动与低开销调度**：成员仅在收到信箱消息时唤醒，空闲保持 0 Token 消耗；本地通过系统提示词前缀静态保活与固定步长历史折叠提升云端前缀命中率，**缓存命中率与计费完全依据云端 API 返回指标计算**，预算消耗支持按云端缓存命中折算（`cachedInputTokens × 0.2`）。
- **零拷贝协作与轻量兜底**：支持成员级 `writablePaths` 虚拟写边界与 `WorkspaceTracker` 乐观并发冲突检测（CAS）；提供同目录临时文件原子写与模糊匹配编辑回退、可选 `git-shadow` 零重复拷贝快照回退，以及程序级 `AcceptanceGate` 客观验收门禁。
- **多协议模型混编与模块化插件**：内置零依赖多协议 SSE 流式适配器（支持在同一 `models` 配置中按别名混搭 `openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini` 四种原生协议，支持实时思考/文本分片流、可选按需单价配置、云端 KV 缓存计费、思考参数封装与凭据脱敏）、零依赖 `stdio` / HTTP MCP 桥接（默认延迟激活）、`SKILL.md` 技能按需加载，以及统一模块化插件宿主 `ClawPlugin`（支持能力、`/` 命令、模型切换联动、`ModelAdapter`、`Runner` 中间件、快照后端、事件/状态监听与自定义 TUI 宿主，支持 `/reload` 热重载）。
- **开箱即用的终端、桌面端与诊断工具**：提供零依赖交互式 TUI（默认滚动对话流 + 全套 `/` 命令，支持 `--dashboard` 全屏四面板、`@文件` 补全、`!命令` 快捷方式、多行粘贴折叠、中英文及多套配色主题）、基于 **Tauri v2 + React 19** 的独立桌面端前端（[desktop/README.md](desktop/README.md)，支持图形化模型配置中心、后台多会话并发与历史会话切换、四房间 IM 协同聊天与可折叠思考/工具卡片、`/` 斜杠命令、产物预览/Diff/追溯抽屉与免 Key 交互演示），并支持跨进程 `resume` 断点续跑与 `trace --html` 离线并发甘特图分析。

```mermaid
flowchart TB
    User["👤 用户（提出目标 · 回答澄清 · 验收交付）"]
    Root["🧠 初始协调节点（Root Minion）\n分析目标 · 决定单兵或建队 · 动态委派能力 · 兜底收口"]

    subgraph Org["动态多智能体运行时（按需并发 · 空闲休眠 · 邮箱驱动）"]
        Lead["协调 / 子管理节点\n（可获授委派与验收权）"]
        Workers["一线执行节点\n（按任务拆分并发执行，受 writablePaths 与门禁约束）"]
    end

    User <-->|"目标与澄清"| Root
    Root -->|"动态创建 · 授权 · 移交交付"| Org
    Lead <-->|"邮箱消息 / waitFor 聚合"| Workers
```

---

## 快速开始

### 环境要求

- **Node.js >= 22**（仅开发源码或使用 npm 安装时需要；独立发行包内置运行时）

### 方式 A：通过 npm 安装（推荐）

```powershell
# 从 npm 全局安装
npm install -g clawminions

# 或无需全局安装直接运行
npx clawminions

# 或从本地源码目录构建并安装
npm run build
npm install -g .
```

### 方式 B：源码运行与开发

```powershell
npm install
npm run check    # 运行类型检查与 234 项单元测试
npm run build    # 构建 dist/ 与单文件 bundle
npm run demo     # 运行无需 API Key 的离线机制演示（产物写入 .clawminions/experiments/）
```

### 方式 C：构建免安装独立发行包（含 Windows `clawminions.exe`）

```powershell
# 一键全量构建：类型检查 + 单测 + 编译打包 + 独立发行包 + 冒烟测试 + SHA256SUMS
npm run dist
# 或构建并同步安装到 ~/.clawminions/bin（Windows 亦可用 pwsh ./scripts/package/build.ps1 -Install）：
npm run dist:install
```

---

## 配置与扩展目录

未传入 `--config` 时，ClawMinions 自动初始化并读取全局目录 `~/.clawminions/`（可通过 `CLAWMINIONS_DIR` 覆盖）与当前项目 `<workspace>/.clawminions/`（项目级配置覆盖全局同名项）；配置文件均支持 **JSONC**（`//`、`/* */` 注释与尾逗号）：

```text
~/.clawminions/ 或 <workspace>/.clawminions/
├── .env              # 可选环境变量（不覆盖系统已存在环境变量）
├── models/*.json(c)  # 模型组配置（支持顶层全局默认 + 单模型局部覆盖、多协议混搭、自定义 headers，/model 一键切换）
├── compact.json      # 自动上下文压缩（默认 90% 窗口，按请求次数触发默认关闭）
├── limits.json       # 可选预算/轮次/步数上限（默认 0 不限制）及并发、超时与快照策略配置
├── settings.json     # 记录当前激活模型组与插件 / MCP / Skill 启停状态
├── plugins/          # 自定义插件（*.mjs/*.js 或子目录，支持工具、斜杠命令与钩子）
├── mcp/              # MCP 服务配置（单服务 *.json(c) 或 mcp.json，支持 ${ENV} 变量插值）
└── skills/           # 技能目录（skills/<name>/SKILL.md，按需由 skill 或 /skill:<name> 加载）
```

> 若存在旧版单文件 `claw.config.local.json`，首次启动会自动迁移至 `models/default.json` 与 `limits.json`。自动化脚本或确定性运行也可显式传入 `--config <path>`（参考 [claw.config.example.json](claw.config.example.json)），跳过目录自动扫描。

---

## 常用命令与交互方式

```powershell
# 进入交互式待命终端（支持 /model /budget /plugins /mcp /skills /resume /trace、@文件、!命令）
clawminions

# 指定模型组并直接下发任务
clawminions --model default "你的任务目标"

# 使用显式单文件配置运行（适合脚本化或隔离环境）
clawminions --config claw.config.local.json --workspace . "你的任务目标"

# 跨进程断点续跑（支持澄清答复、超预算提额续跑、已交付团队多轮追问）
clawminions resume latest "补充要求或新一轮目标"

# 旁路观察运行进度，或免 API Key 体验内置 TUI 演示
clawminions watch latest
clawminions watch mock              # 默认 inline 对话流视图
clawminions watch mock --dashboard  # 全屏四面板看板

# 导出运行并发泳道与 KV 缓存诊断报告
clawminions trace latest --html report.html
```

### 常用参数速览

| 参数 | 说明 |
| :--- | :--- |
| `--model <profile>` | 指定 `models/<profile>.json` 模型组 |
| `--config <path>` | 显式单文件配置模式（跳过 `~/.clawminions/` 扫描） |
| `--workspace <path>` | 指定工作区根目录（默认为当前目录） |
| `--snapshot noop\|git-shadow` | 快照模式（默认 `noop`；需回退能力时启用 `git-shadow`） |
| `--max-tokens <N>` | 覆盖本轮 Token 加权预算上限 |
| `--dashboard` / `--plain` / `--verbose` | 切换全屏四面板看板、静默纯文本输出或实时事件流镜像 |
| `--skin <theme\|path>` / `--avatar <preset>` | 指定 TUI 配色主题（`reef` / `pink` / `yellow` / `green`）与头像预设 |

交互界面内输入 `/` 可呼出命令选择器，包括 `/model`、`/budget`、`/stop`、`/new`、`/resume`、`/plugins`、`/mcp`、`/skills`、`/reload`、`/trace`、`/style`（`ship` / `plain`）、`/language`（`zh` / `en`）、`/theme` 等。

每次运行会在工作区 `.clawminions/runs/<runId>/` 下记录结构化事件（`events.jsonl`）、可读日志（`run.log`）、断点状态（`state.json`）与汇总统计（`summary.json`）。

---

## 当前边界与限制

- **提供 CLI / TUI、桌面端前端与 TypeScript SDK**：核心包提供 CLI / TUI 与 TypeScript SDK，并配套 [`desktop/`](desktop/README.md) 独立 **Tauri v2 桌面端应用**（通过 NDJSON 桥接 `CliTuiHost`；仍不内置托管浏览器 Web UI 服务或远程多租户调度，提供离线 HTML 泳道报告 `trace --html`）。
- **编排软边界而非 OS 沙箱**：能力授权与 `writablePaths` 用于降低上下文噪音和避免并发写冲突，不替代操作系统或容器级权限隔离；`shell` 与外部网络副作用无法通过文件快照撤销。
- **原生四大模型协议 + 插件扩展**：内置 `OpenAIAdapter` 原生支持 `openai-chat`（默认）、`openai-responses`、`anthropic-messages` 与 `google-gemini` 四种 HTTP/SSE 协议；其余私有协议或外部 CLI 执行器可通过 `ClawPlugin` 注册自定义 `ModelAdapter` 或 `Runner`。

---

## 相关文档

- [文档导航](docs/README.md)：完整的文档目录与阅读顺序。
- [开发指南](docs/DEVELOPER_GUIDE.md)：源码文件地图、配置默认值、事件/账本结构与扩展开发方式。
- [插件与个性化模块化开发指南](docs/reference/PLUGINS_EXTENSIONS.md)：`ClawPluginAPI` 全接口契约、模块化实战模板与插件测试方法。
- [模块参考](docs/reference/CORE.md)：[Core 运行时](docs/reference/CORE.md) · [模型与工具循环](docs/reference/MODELS.md) · [工作区与快照](docs/reference/WORKSPACE_SNAPSHOTS.md) · [终端界面](docs/reference/TUI.md)。
- [当前实现契约](docs/IMPLEMENTATION_CONTRACT.md)：跨模块接口约定与验收命令。
- [离线机制演示](experiments/README.md)：确定性离线机制验证（`npm run demo`）。
- [桌面端说明（Tauri v2）](desktop/README.md)：Tauri v2 + React 19 桌面端打包与使用指南。
- [移动端说明（Capacitor 7）](mobile/README.md)：Capacitor 7 + React 19 局域网移动端结构与 Android 构建说明。
- [变更日志](CHANGELOG.md)：各版本迭代记录。
