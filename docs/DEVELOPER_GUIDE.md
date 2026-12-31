# ClawMinions 开发指南

当前版本 `v0.4.0`（Node.js >= 22，TypeScript ESM / NodeNext，零第三方运行时依赖）。**源码与测试是唯一事实来源**；各模块细节拆分在 `docs/reference/`，开发时按需直达对应文档即可。

---

## 1. 源码地图

按职责和公开入口定位模块；接口细则与内部文件索引留在对应单点参考，不在此重复。

| 模块 / 公开入口 | 职责 | 单点参考 |
| :--- | :--- | :--- |
| [`src/index.ts`](../src/index.ts) | 根 SDK 聚合出口；实现归属以下各模块 | — |
| [`src/core/types/index.ts`](../src/core/types/index.ts) | 共享边界类型、默认值与可替换端口 | [CORE.md](reference/CORE.md) |
| [`src/core/runtime/index.ts`](../src/core/runtime/index.ts)、[`capability/index.ts`](../src/core/capability/index.ts)、[`mailbox/index.ts`](../src/core/mailbox/index.ts) | 纯调度、成员与等待拓扑、预算恢复、能力鉴权和异步邮箱 | [CORE.md](reference/CORE.md) |
| [`src/runners/llm-loop/index.ts`](../src/runners/llm-loop/index.ts) | `LlmRunner`、提示词组装、工具批执行、历史折叠与成员级压缩 | [MODELS.md](reference/MODELS.md)、[COMPACT.md](design/COMPACT.md) |
| [`src/adapters/llm/index.ts`](../src/adapters/llm/index.ts) | 模型传输、四协议编解码、SSE、重试与请求并发 | [MODELS.md](reference/MODELS.md) |
| [`src/adapters/attachments/index.ts`](../src/adapters/attachments/index.ts)、[`snapshot/index.ts`](../src/adapters/snapshot/index.ts) | 附件存取与惰性图片引用、工作区快照与恢复 | [WORKSPACE_SNAPSHOTS.md](reference/WORKSPACE_SNAPSHOTS.md) |
| [`src/adapters/telemetry/index.ts`](../src/adapters/telemetry/index.ts) | `FileTelemetry` 事件与状态落盘、费用和缓存账本；不负责档案发现 | [TELEMETRY_TRACE.md](reference/TELEMETRY_TRACE.md) |
| [`src/capabilities/org/index.ts`](../src/capabilities/org/index.ts) | 组织、显式通信、发现、通知与快照工具 | [ORG_CAPABILITIES.md](reference/ORG_CAPABILITIES.md) |
| [`src/capabilities/workspace/index.ts`](../src/capabilities/workspace/index.ts) | 文件与 Shell 工具装配、CAS 和写域检查 | [WORKSPACE_SNAPSHOTS.md](reference/WORKSPACE_SNAPSHOTS.md) |
| [`src/capabilities/mcp/index.ts`](../src/capabilities/mcp/index.ts)、[`skills/index.ts`](../src/capabilities/skills/index.ts) | MCP 传输与能力包装、技能发现与按需加载 | [PLUGINS_EXTENSIONS.md](reference/PLUGINS_EXTENSIONS.md) |
| [`src/plugins/index.ts`](../src/plugins/index.ts)、[`plugins/manifest.ts`](../src/plugins/manifest.ts) | 插件清单与发现、加载注册、生命周期、插件配置和脚手架 | [PLUGINS_EXTENSIONS.md](reference/PLUGINS_EXTENSIONS.md) |
| [`src/config/index.ts`](../src/config/index.ts) | 配置读取、校验与持久化，模型组、预算、偏好、信任与 dotenv；不做应用资源聚合 | [CLI_CONFIG.md](reference/CLI_CONFIG.md) |
| [`src/backend/index.ts`](../src/backend/index.ts)、[`backend/contracts.ts`](../src/backend/contracts.ts) | 生产组合根 `openBackend`；`resources/` 聚合环境与资源生命周期，`sessions/` 创建/保活/恢复会话，`bridge/` 提供多会话控制；`contracts.ts` 是纯类型控制端口。内置领队指令在 `orchestrator-instructions.ts` | [CLI_CONFIG.md](reference/CLI_CONFIG.md)、[实现契约](IMPLEMENTATION_CONTRACT.md) |
| [`src/runs/index.ts`](../src/runs/index.ts) | 持久运行档案的历史发现、索引、归档交换与清理；不负责 Runtime 调度或 telemetry 写入 | [TELEMETRY_TRACE.md](reference/TELEMETRY_TRACE.md) |
| [`src/workspace/index.ts`](../src/workspace/index.ts) | 工作区目录布局、旧目录迁移、保留路径与文件错误处理策略 | [CLI_CONFIG.md](reference/CLI_CONFIG.md)、[WORKSPACE_SNAPSHOTS.md](reference/WORKSPACE_SNAPSHOTS.md) |
| [`src/trace/index.ts`](../src/trace/index.ts) | 离线读取运行记录、分析与文本/HTML 报告；不启动后端会话 | [TELEMETRY_TRACE.md](reference/TELEMETRY_TRACE.md) |
| [`src/platform/index.ts`](../src/platform/index.ts) | 业务无关的 Node 文件原子写入、JSON 读取、进程树终止与图片路径判定 | [实现契约](IMPLEMENTATION_CONTRACT.md) |
| [`src/shared/`](../src/shared/) | 无业务副作用的纯工具公开叶：`abort`、`attachment`、`guards`、`jsonc`、`image-ext`、`model-protocol`；没有聚合 barrel | [实现契约](IMPLEMENTATION_CONTRACT.md) |
| [`src/updates/index.ts`](../src/updates/index.ts) | 版本常量、SemVer、发布更新检测与平台资产匹配 | [CLI_CONFIG.md](reference/CLI_CONFIG.md#4-发布链与更新渠道) |
| [`src/presentation/view/index.ts`](../src/presentation/view/index.ts)、[`copy/index.ts`](../src/presentation/copy/index.ts)、[`web/`](../src/presentation/web/) | 跨端纯视图投影、展示词包和 Web 原语；逻辑入口为 `@claw-view` 与 `@claw-web` 公开子路径 | [PRESENTATION.md](reference/PRESENTATION.md) |
| [`src/cli/index.ts`](../src/cli/index.ts) | CLI 参数与命令、终端交互与非交互展示 | [CLI_CONFIG.md](reference/CLI_CONFIG.md) |
| [`src/debug/index.ts`](../src/debug/index.ts) | 进程内后端黑盒调试，跳过 CLI 与展示层 | [TESTING.md](reference/TESTING.md#debug) |
| [`src/tui/index.ts`](../src/tui/index.ts) | `inline` / `dashboard` 终端前端、配色、头像与数据源 | [TUI.md](reference/TUI.md) |

配套工程目录：
- `tests/`：按主要被测职责归类；跨模块用例放 `integration/`，边界规则放 `architecture/`，入口和覆盖摘要见 [TESTING.md](reference/TESTING.md)。
- `scripts/`：`build/` 构建，`package/` 打包与版本链，`install/` 安装，`dev/` 测试、调试与基准。用 `npm run pack -- --list` 查看可用打包目标。
- `desktop/`：独立 **Tauri v2 + React 19** 桌面端；[`desktop/bridge/server.mjs`](../desktop/bridge/server.mjs) 通过 NDJSON 与桌面宿主通信，通过 HTTP/SSE 提供 LAN 网关，前端按功能组织。结构与边界见 [DESKTOP.md](reference/DESKTOP.md)，使用与打包见 [desktop/README.md](../desktop/README.md)。
- `mobile/`：独立 **Capacitor 7 + React 19** LAN 客户端，负责移动交互与本地草稿/偏好，不持有运行内核；见 [mobile/README.md](../mobile/README.md)。

---

## 2. 端到端运行链路

1. **入口与共享后端**：CLI 解析参数后在 `run`/`resume` 调用 `openBackend`；Debug 直接调用它，跳过 CLI、TTY 与展示层；桌面单工作区 Worker 从公开 SDK 调用它，复用相同组合逻辑，再向长期 Host 转发 NDJSON 帧。后端先将旧 `<workspace>/.claw` 运行数据尽力迁移至 `.clawminions/`（冲突项转存 `.clawminions/.legacy/`，运行档案仍可从旧目录读取）。工作区和当前目录的 `.env` 仅在对应目录获信任后加载。未传 `--config` 时还加载全局 `.env`，由 `loadClawEnvironment` 合并全局 `~/.clawminions/` 与项目 `.clawminions/` 配置；资源协调器加载插件后通知 `onModelSwitch`。传 `--config` 时走单文件模式。
2. **适配器预检与目录创建**：默认使用 `OpenAIAdapter`（自定义模型适配器跳过内置预检）。CLI 带目标启动时先对当前模型配置执行静态 `preflight()`，通过后才创建 `.clawminions/runs/<runId>/` 与 `FileTelemetry`（无目标交互待命时先挂载 TUI，提交首条目标再建运行目录）。
3. **宿主挂载与启动**：共享后端构建 `BackendBridge` 控制端口（保留 `CliRuntimeBridge` 兼容类型名）。CLI 在 TTY 且无 `--plain`/`--verbose` 时挂载 `launchCliTui`（支持 `/new`、`/resume`、`/model`、`/budget` 等多会话保活与热切换）。无论从哪个入口提交，后端均以 `name: 'orchestrator'`、全部可转授能力及连通 `"user"` 联系端点调用 `Runtime.start()`（`resume` 走 `Runtime.hydrate` 并复用原运行目录追加事件/日志/累计账本）。
4. **邮箱调度与工具循环**（`Runtime` + `LlmRunner`）：同一成员绝不重入，工具批次结束后、下一模型请求前收取新消息。普通文本留在成员自身历史；`sleep` 正常结束本轮，`send` 设为 `sleep: true` 时可在投递成功后请求 `sleep`。`LlmRunner` 保持 `messages[0]` 静态前缀保活云端 KV 缓存，尾部按需注入增量状态，流式发出 `ephemeral` `model.start`/`model.delta`，连续的只读工具可在并发上限内并行执行，非只读工具按顺序执行。
5. **协作与自然收敛**：成员通过 `hire({ members })` 动态组队、`writablePaths` 隔离写域、`WorkspaceTracker` CAS 防踩踏、`wait`/`waitFor` 等待目标正常结束本轮。用 `send` 显式向成员或 `"user"` 发送内容，发送不代表完成。调度器独立判断运行是否[自然收敛](reference/CORE.md)，不从最后一条消息推断交付人。后续追问由 `continueRun` 默认投递给根成员，也可指定 `targetId` 或 `targetIds`。

---

## 3. 已知系统边界

- **本机与局域网**：终端 TUI 和桌面端在本机运行；桌面端可通过[局域网网关](../desktop/bridge/lan/README.md)供移动端应用与浏览器访问。`trace --html` 生成离线报告，不提供远程多租户调度。
- **编排软边界而非 OS 沙箱**：`writablePaths` 与 CAS 只防进程内并发踩踏；`shell` 直接在宿主机执行，外部副作用不可由快照撤销。
- **单次运行账本与单写者约束**：同一 `.clawminions/runs/<runId>/` 运行目录遵循**单写者约束**（禁止多进程并发写入或同时 `resume` 同一 `runId`；只读观察请使用 `watch` / `trace`）。`git-shadow` 在 Git 仓库根目录使用临时 index 向对象库写 blob/tree（不创建 commit、切分支或修改用户 index），在子目录或非 Git 目录改用本地备份；`.clawminions/` 运行数据为明文可读，费用估算不替代服务商账单。
- **验证分级**：仓内 [自动化测试](reference/TESTING.md)验证的是代码机制与本地假 HTTP 协议；真实模型质量需用真实端点单独评估。
