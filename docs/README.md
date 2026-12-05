# 开发文档导航

本目录区分**当前源码事实**和**最初设计意图**。查默认值、调用链、错误与限制时，先看开发指南和模块参考；讨论后续方向时，再看设计稿。

## 推荐阅读顺序

1. [项目介绍与快速开始](../README.md)：理念、安装、离线演示和真实模型启动。
2. [开发指南](DEVELOPER_GUIDE.md)：统一入口，包含完整文件地图、装配流程、CLI/config、组织能力、账本、测试与扩展步骤。
3. 按修改范围查阅模块参考：
   - [核心运行时](reference/CORE.md)：类型、授权、邮箱、调度、预算、历史和错误恢复。
   - [模型与工具循环](reference/MODELS.md)：模型别名、OpenAI 兼容 HTTP、工具往返与中断协议。
   - [工作区与快照](reference/WORKSPACE_SNAPSHOTS.md)：文件/Shell、输出边界、Git 私有树与目录恢复。
   - [终端界面与交互（TUI）](reference/TUI.md)：默认 `inline` 对话流、`/` 命令与选项菜单、`--dashboard` 全屏四面板、主题皮肤、多语言文案包与 `watch` 模式。
4. [当前实现契约](IMPLEMENTATION_CONTRACT.md)：跨模块不可破坏的约定和验收入口。
5. [实验说明](../experiments/README.md)：确定性离线机制检查、输出文件和未执行的真实模型任务卡。
6. [原始 MVP 设计稿](MVP_DESIGN.md)：Stage 0–4 的设计动机与演进路线，**不是当前功能清单**。

## 当前范围

仓库已有 TypeScript / Node.js 22+（当前基线 `v0.1.0`）的务实实现：薄内核、动态递归分权与自治团队编排（`org.spawn_team` / `waitFor` / `waitMode` / `standby` / `manager` / `org.retire(recursive)` / `sendFromUser`）、零拷贝 `writablePaths` 写边界与客观 `AcceptanceGate` 验收门禁、事件驱动邮箱、OpenAI 兼容默认 SSE 流式工具循环（含 `tool.start` 实时信号、只读并发、多模态 `contentParts`、KV 前缀缓存保活与固定步长折叠、JSON 参数修复、凭据掩码、`ModelErrorKind` 诊断分类与截断自愈）、双层资源目录自动发现（`~/.clawminions` + 项目 `.clawminions` 下的 `models/`、`limits.json`、`settings.json`、`plugins/`、`mcp/`、`skills/`）、按需延迟激活的零依赖 MCP 桥接、按需只读加载的 `SKILL.md` 技能体系（`skill.load` / `/skill:<name>`）、统一插件与前端宿主桥接（`ClawPlugin` / `CliRuntimeBridge`，含 `addCommand` 与 `onModelSwitch` 联动钩子）、零依赖交互式终端界面（支持零参数待命进入、默认 `inline` 对话流 + 全套控制 `/` 命令与选择器、多行粘贴折叠/`@文件`补全/`!命令`/Markdown 排版、`--dashboard` 全屏看板、`zh`/`en` × `ship`/`plain` 纯展示文案包、`reef`/`pink`/`yellow`/`green` 主题皮肤及 `watch` 旁路/离线演示）、CLI（支持 `--model`、`--config`、`resume`、`watch`、`trace`）、独立可执行发行包（`clawminions.exe`）与标准 npm 包、根与子包导出（`.`/`./cli`/`./tui`）、共享工作区原子写、零重复拷贝 Git 快照和透明文件账本。没有预设业务角色。

内置 Web UI 尚未实现；也没有操作系统级沙箱、多租户或远程调度。具体限制以[开发指南的边界](DEVELOPER_GUIDE.md#10-已知限制与证据边界)为准。

文档中的源码链接指向仓库当前版本；函数签名和行为变更时，请执行[维护清单](DEVELOPER_GUIDE.md#11-文档维护清单)，不要把计划中的能力写成已实现。
