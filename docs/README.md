# 开发文档导航

按“当前修改涉及哪个模块，只读对应文档”组织。跨模块硬约束统一见 [实现契约](IMPLEMENTATION_CONTRACT.md)，源码文件地图见 [开发指南](DEVELOPER_GUIDE.md)。

| 场景 / 模块 | 文档 | 覆盖内容 |
| :--- | :--- | :--- |
| 全局架构、文件地图与调用链 | [DEVELOPER_GUIDE.md](DEVELOPER_GUIDE.md) | 源码结构、端到端调用链、系统边界 |
| 跨模块不变量与依赖红线 | [IMPLEMENTATION_CONTRACT.md](IMPLEMENTATION_CONTRACT.md) | 端口边界、授权/预算/恢复不变量 |
| 跨端展示层 | [reference/PRESENTATION.md](reference/PRESENTATION.md) | 纯视图投影、展示词包、Web 原语与 `@claw-view` / `@claw-web` 边界 |
| 核心调度、邮箱与等待拓扑 | [reference/CORE.md](reference/CORE.md) | `Runtime`、`CapabilityRegistry`、`Mailboxes` |
| 成员交流机制与设计取舍 | [交流逻辑.md](交流逻辑.md) | 显式投递、草稿、休眠与等待 |
| 组织、用户联系与快照工具 | [reference/ORG_CAPABILITIES.md](reference/ORG_CAPABILITIES.md) | 扁平组织工具、`activate_tools`、`notify_user` |
| 模型适配与工具循环 | [reference/MODELS.md](reference/MODELS.md) | 4 协议 `OpenAIAdapter`、`LlmRunner` 与 KV 缓存 |
| 工作区工具、CAS 与快照 | [reference/WORKSPACE_SNAPSHOTS.md](reference/WORKSPACE_SNAPSHOTS.md) | `read/write/edit/ls/search/shell`、`writablePaths`、`git-shadow` |
| 上下文压缩（Compact） | [design/COMPACT.md](design/COMPACT.md) | 成员级窗口/次数触发、增量摘要与恢复 |
| 终端界面（TUI） | [reference/TUI.md](reference/TUI.md) | `inline` / `dashboard`、`/` 命令、配色与头像、`watch` |
| 桌面端（Tauri v2）代码结构 | [reference/DESKTOP.md](reference/DESKTOP.md) | 三进程链路、NDJSON 协议、前端分层与别名边界 |
| CLI、配置、后端组合与构建分发 | [reference/CLI_CONFIG.md](reference/CLI_CONFIG.md) | 子命令、退出码、配置边界、后端资源聚合、发布与更新 |
| 运行档案、账本与轨迹诊断 | [reference/TELEMETRY_TRACE.md](reference/TELEMETRY_TRACE.md) | `runs/` 的发现/索引/归档、telemetry 写入与离线 `trace/` |
| 插件、MCP 与 Skill 扩展 | [reference/PLUGINS_EXTENSIONS.md](reference/PLUGINS_EXTENSIONS.md) | `ClawPluginAPI`、MCP 桥接、`SKILL.md` |
| 测试归属与验证命令 | [reference/TESTING.md](reference/TESTING.md) | 按职责定位测试、Node 与浏览器入口、执行汇总与证据边界 |
| 桌面端使用与打包 | [../desktop/README.md](../desktop/README.md) | React 19 前端、NDJSON 桥接与打包命令 |
| 桌面与移动端 LAN 通信 | [LAN 传输契约](../desktop/bridge/lan/README.md) | 设备配对与撤销、HTTP RPC、会话路由与 SSE 回放 |
| 移动端结构与构建 | [../mobile/README.md](../mobile/README.md) | Capacitor 7 + React 19 局域网移动端与 Android 构建 |
