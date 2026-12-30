# 开发文档导航

按“当前修改涉及哪个模块，只读对应文档”组织。跨模块硬约束统一见 [实现契约](IMPLEMENTATION_CONTRACT.md)，源码文件地图见 [开发指南](DEVELOPER_GUIDE.md)。

| 场景 / 模块 | 文档 | 覆盖内容 |
| :--- | :--- | :--- |
| 全局架构、文件地图与调用链 | [DEVELOPER_GUIDE.md](DEVELOPER_GUIDE.md) | 源码结构、端到端调用链、系统边界 |
| 跨模块不变量与依赖红线 | [IMPLEMENTATION_CONTRACT.md](IMPLEMENTATION_CONTRACT.md) | 端口边界、授权/预算/恢复不变量 |
| 共享工具与视图数据层 | [reference/SHARED.md](reference/SHARED.md) | `src/shared/` 目录职责、`@claw-view` 边界与校验命令 |
| 核心调度、邮箱与等待拓扑 | [reference/CORE.md](reference/CORE.md) | `Runtime`、`CapabilityRegistry`、`Mailboxes` |
| 成员交流机制与设计取舍 | [交流逻辑.md](交流逻辑.md) | 显式投递、草稿、休眠与等待 |
| 组织、用户联系与快照工具 | [reference/ORG_CAPABILITIES.md](reference/ORG_CAPABILITIES.md) | 扁平组织工具、`activate_tools`、`notify_user` |
| 模型适配与工具循环 | [reference/MODELS.md](reference/MODELS.md) | 4 协议 `OpenAIAdapter`、`LlmRunner` 与 KV 缓存 |
| 工作区工具、CAS 与快照 | [reference/WORKSPACE_SNAPSHOTS.md](reference/WORKSPACE_SNAPSHOTS.md) | `read/write/edit/ls/search/shell`、`writablePaths`、`git-shadow` |
| 上下文压缩（Compact） | [design/COMPACT.md](design/COMPACT.md) | 成员级窗口/次数触发、增量摘要与恢复 |
| 终端界面（TUI） | [reference/TUI.md](reference/TUI.md) | `inline` / `dashboard`、`/` 命令、配色与头像、`watch` |
| 桌面端（Tauri v2）代码结构 | [reference/DESKTOP.md](reference/DESKTOP.md) | 三进程链路、NDJSON 协议、前端分层与别名边界 |
| CLI、配置与构建分发 | [reference/CLI_CONFIG.md](reference/CLI_CONFIG.md) | 子命令、退出码、双层配置目录与单文件 `--config` |
| 事件流、账本与轨迹诊断 | [reference/TELEMETRY_TRACE.md](reference/TELEMETRY_TRACE.md) | `.clawminions/runs/`、`RuntimeEvent`、`LedgerSummary`、`trace` |
| 插件、MCP 与 Skill 扩展 | [reference/PLUGINS_EXTENSIONS.md](reference/PLUGINS_EXTENSIONS.md) | `ClawPluginAPI`、MCP 桥接、`SKILL.md` |
| 测试覆盖与验证命令 | [reference/TESTING.md](reference/TESTING.md) | 核心、桌面桥接、移动端单测、桌面 E2E 与校验脚本 |
| 离线机制演示 | [../experiments/README.md](../experiments/README.md) | `npm run demo` 确定性离线夹具 |
| 桌面端使用与打包 | [../desktop/README.md](../desktop/README.md) | React 19 前端、NDJSON 桥接与打包命令 |
| 移动端结构与构建 | [../mobile/README.md](../mobile/README.md) | Capacitor 7 + React 19 局域网移动端与 Android 构建 |
