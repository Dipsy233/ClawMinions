# 开发文档导航

本文档索引区分**用户使用说明**与**当前源码技术参考**。查阅接口签名、默认值、运行契约与排障时，请优先阅读开发指南与各模块参考。

## 推荐阅读顺序

1. [产品说明与快速开始（中文）](../README.zh-CN.md) · [English README](../README.md)：产品特性、安装方式、配置目录结构与常用 CLI / TUI 命令。
2. [开发指南](DEVELOPER_GUIDE.md)：架构总览、完整文件地图、端到端调用链、已知边界与文档维护规范。
3. 按模块或功能查阅专题参考：
   - [核心运行时](reference/CORE.md)：类型边界、授权校验、邮箱与等待拓扑、预算与恢复协议。
   - [组织与快照编排能力](reference/ORG_CAPABILITIES.md)：扁平组织工具、`activate_tools` 与快照恢复作用域边界。
   - [模型与工具循环](reference/MODELS.md)：模型别名、多协议原生 HTTP/SSE（`openai-chat` / `openai-responses` / `anthropic-messages` / `google-gemini`）、工具往返、KV 缓存保活与中断协议。
   - [工作区与快照](reference/WORKSPACE_SNAPSHOTS.md)：文件/Shell 工具、`writablePaths`、CAS 冲突检测与 `git-shadow` 快照。
   - [终端界面与交互（TUI）](reference/TUI.md)：默认 `inline` 对话流、`/` 命令、全屏 `dashboard`、主题皮肤、文案包与 `watch` 模式。
   - [CLI、构建与配置](reference/CLI_CONFIG.md)：构建脚本、子命令与参数、退出码、`~/.clawminions` + `.clawminions` 配置默认值。
   - [事件、账本与轨迹诊断](reference/TELEMETRY_TRACE.md)：`.claw/runs/` 产物、`RuntimeEvent` 全目录、`LedgerSummary` 口径与 `trace` 分析。
   - [插件、MCP 与扩展开发](reference/PLUGINS_EXTENSIONS.md)：添加能力、替换 Runner/适配器、`ClawPlugin`、MCP 与 `SKILL.md`。
   - [测试与验收边界](reference/TESTING.md)：12 个测试文件（150 项测试）覆盖地图、本地验证命令与证据分级。
4. [当前实现契约](IMPLEMENTATION_CONTRACT.md)：跨模块不变约定与验收入口。
5. [实验与黑盒测试说明](../experiments/README.md)：确定性离线机制实验、真实模型任务卡与外部黑盒回归占位指引。
6. [桌面端使用与打包指南](../desktop/README.md)：基于 Tauri v2 + React 19 的独立桌面端前端。

7. [Compact 上下文压缩](design/COMPACT.md)，按成员压缩历史、保留协作信息与跨唤醒恢复。

## 当前范围（`v0.1.0`）

仓库当前提供 TypeScript / Node.js 22+ 零第三方运行时依赖的完整发行版：包含薄内核、动态递归委派与自治团队编排（`spawn_team` / `waitFor` / `waitMode` / `standby` / `manager` / `retire(recursive)` / `"user"` 联系端点与 `sendFromUser`）、零拷贝 `writablePaths` 写边界与 `AcceptanceGate` 客观验收门禁、事件驱动邮箱、OpenAI 兼容默认 SSE 流式工具循环（含 `model.start`/`model.delta` `ephemeral` 实时流、`tool.start` 预发信号、只读并发、多模态 `contentParts`、KV 前缀缓存保活与固定步长折叠、JSON 参数修复、凭据掩码、`ModelErrorKind` 诊断分类与截断自愈）、双层资源目录自动发现（`~/.clawminions` + `<workspace>/.clawminions`）、延迟激活 MCP 桥接、按需只读 `SKILL.md` 技能体系、统一插件与多会话前端宿主桥接（`ClawPlugin` / `CliRuntimeBridge`）、零依赖交互式终端界面（`inline` 与 `dashboard`）、Tauri v2 桌面端前端（`desktop/`，通过 NDJSON 桥接 `CliTuiHost`）、CLI（`--model` / `--config` / `resume` / `watch` / `trace`）、独立可执行发行包与 npm 包、根与子包导出（`.` / `./cli` / `./tui`）、共享工作区原子写、零重复拷贝 Git 快照与透明文件账本。

核心包不内置独立浏览器 Web UI / HTTP 服务（仅提供上述独立 Tauri 桌面端与 `trace --html` 离线报告），也不提供操作系统级沙箱、多租户或远程调度。具体限制以[开发指南的已知边界](DEVELOPER_GUIDE.md#4-已知限制与证据边界)为准。

> [!NOTE]
> 文档中的源码链接均指向仓库当前实现；变更函数签名、配置默认值或公开契约时，请按[文档维护清单](DEVELOPER_GUIDE.md#5-文档维护清单)同步更新。
