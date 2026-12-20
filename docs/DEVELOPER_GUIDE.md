# ClawMinions 开发指南

当前版本 `v0.3.0`（Node.js >= 22，TypeScript ESM / NodeNext，零第三方运行时依赖）。**源码与测试是唯一事实来源**；各模块细节拆分在 `docs/reference/`，开发时按需直达对应文档即可。

---

## 1. 源码地图

核心代码共 **156 个 `.ts` 文件 + 1 个提示词资产**（`src/tui/` 占 29 个、`src/shared/` 占 21 个；逐文件索引见 [TUI 参考](reference/TUI.md) 与 [共享层参考](reference/SHARED.md)）：

| 文件 | 核心导出 | 职责 |
| :--- | :--- | :--- |
| [`src/index.ts`](../src/index.ts) | 根 SDK barrel | 聚合导出类型、Runtime、Runner、Adapter、能力、宿主与 TUI API |
| [`src/core/types/index.ts`](../src/core/types/index.ts) | 纯边界类型与端口 | 共享类型与 `RuntimePort`/`Runner`/`ModelAdapter`/`Telemetry`/`SnapshotAdapter` |
| [`src/core/capability/index.ts`](../src/core/capability/index.ts) | `CapabilityRegistry` | 注册、别名归一、`bundle:<name>` 展开、延迟激活与授权校验 |
| [`src/core/mailbox/index.ts`](../src/core/mailbox/index.ts) | `Mailboxes` | 双向联系拓扑、FIFO 队列、批量消费与清理 |
| [`src/core/runtime/index.ts`](../src/core/runtime/index.ts) | `Runtime` | 纯调度主循环与公共 Facade；内部拆为 17 个零外部依赖子模块：`context`/`actor`/`team-ops`/`executor`/`wait-coordinator`/`member-controls`/`failure-routing`/`budget-routing`/`limits`/`gates`/`spec`/`waiting`/`hydrate`/`snapshot`/`wait-graph`/`team-summary`/`notices` |
| [`src/runners/llm-loop/index.ts`](../src/runners/llm-loop/index.ts) | `LlmRunner`, `buildSystemPrompt` | 对外 barrel；实现分为 `runner.ts`（循环）/`tool-batch.ts`（并发批执行与错误分类）/`prompt.ts`（提示词）/`wire.ts`（参数修复与历史折叠）/`compact.ts`（压缩）/`stream.ts`（流式节流） |
| [`src/runners/llm-loop/compact.ts`](../src/runners/llm-loop/compact.ts) | 成员级压缩规划与摘要 | 窗口/次数触发检查、完整工具组切分、增量摘要与 SHA-256 校验 |
| [`src/adapters/llm/index.ts`](../src/adapters/llm/index.ts) | `OpenAIAdapter` (`MultiProtocolAdapter`) | `fetch` 传输、指数退避重试、SSE 空闲超时、凭据掩码与 `preflight`；SSE 读取与响应工具在 `transport.ts` |
| [`src/adapters/llm/protocols/`](../src/adapters/llm/protocols/index.ts) | 四协议编解码器 | `index.ts` 统一分发 + `shared.ts` 公共编解码辅助 + `openai-chat`/`responses`/`anthropic`/`gemini` 四协议子模块 |
| [`src/adapters/snapshot/index.ts`](../src/adapters/snapshot/index.ts) | `createSnapshotAdapter` | 对外入口；`local.ts` 快照/恢复/GC、`git.ts` 私有 index 与 blob 读写、`files.ts` 遍历/哈希/排除、`types.ts` 清单类型 |
| [`src/adapters/telemetry/index.ts`](../src/adapters/telemetry/index.ts) | `FileTelemetry`, `LedgerSummary` | JSONL 事件（过滤 `ephemeral`）、原子状态落盘、费用与缓存汇总 |
| [`src/capabilities/org/index.ts`](../src/capabilities/org/index.ts) | `createOrgCapabilities` 等 | 对外 barrel；`schemas.ts` 参数 Schema、`seed.ts` 授权/seedFiles 归一、`tools.ts` 组织/快照/发现/通知工具 |
| [`src/capabilities/workspace/index.ts`](../src/capabilities/workspace/index.ts) | `createWorkspaceCapabilities`, `WorkspaceTracker` | 对外 barrel；`tools.ts` 工具装配、`text.ts` 有界输出、`fs.ts` 路径/原子写/队列、`snapshot.ts` Git 统计、`read.ts` 切片读取、`edit.ts` 编辑算法、`shell.ts` 执行、`tracker.ts` CAS、`path-scope.ts` 写域 |
| [`src/capabilities/mcp/index.ts`](../src/capabilities/mcp/index.ts) | `connectMcpCapabilities` | 能力包装与错误隔离；`transport.ts` 承载 `stdio` / Streamable HTTP 客户端，`types.ts` 配置与状态类型（默认 `deferred`） |
| [`src/capabilities/skills/index.ts`](../src/capabilities/skills/index.ts) | `discoverSkills`, `createSkillCapability` | `SKILL.md` 扫描、按需 `skill` 工具与 `/skill:<name>` 展开 |
| [`src/host/index.ts`](../src/host/index.ts) | `PluginRegistry`, `CliRuntimeBridge`, `CliTuiHost`, `createPluginScaffold` 等 | 扩展宿主 barrel；拆分 `host/plugin-types.ts`（插件契约）、`host/types.ts`（宿主接口）、`host/plugins.ts`（归属追踪/事务回滚/UI 槽位/隔离派发）、`host/plugin-config.ts`（双层 Schema 校验与持久化）、`host/plugin-scaffold.ts`（脚手架生成） |
| [`src/config/`](../src/config/index.ts) | `loadConfig`, `loadClawEnvironment`, `listRecentRuns`, `exportRunArchive`, `importRunArchive` 等 | 配置域模块：`types`/`schema` 校验、`paths`、`limits`、`profiles`、`scaffold`、`settings`、`agents-md`、`extensions`（插件/MCP 发现）、`environment`、`runs-index`、`run-archive`、`workspace-state` |
| [`src/cli/trace.ts`](../src/cli/trace.ts) | `analyzeRun`, `renderTraceText`, `renderTraceHtml` | `analyzeRun` 指标分析；`trace-types.ts` 报告类型、`trace-render.ts` 文本/HTML 渲染 |
| [`src/cli/index.ts`](../src/cli/index.ts) | `main`, `DEFAULT_PRIME_PROMPT` | 极薄 CLI 入口与组合根（`run`/`resume`/`watch`/`trace`/`update`/待命）；内聚子模块：`resource-coordinator.ts`（插件/MCP/技能/配置与热重载）、`runtime-bridge.ts`（交互式 `CliRuntimeBridge`）、`headless-runner.ts`（`--plain`/`--verbose` 非交互执行）、`session-manager.ts`/`session-factory.ts`/`session-observer.ts`/`session-types.ts`（多会话生命周期）、`args.ts`/`prompt.ts`/`help.ts`/`event-log.ts`/`summary.ts`/`profiles-view.ts`/`resource-status.ts`/`resume.ts`/`update.ts` |
| [`src/prompts/prime.txt`](../src/prompts/prime.txt) | 初始编排提示词 | 极简领域中性的 `orchestrator` 启动指引 |
| [`src/shared/`](../src/shared/view/index.ts)（21 文件） | `parseJsonc`, `workspace*Dir`, `resolveLatestRunDir`, `APP_VERSION`, `RunView`, `reduce`, `Store` | 跨模块零副作用工具（`jsonc`/`workspace-paths`/`run-locator`/`plugin-entry`/`update`/`fs-safe`/`image-ext`）+ **前端无关视图数据层** `shared/view/`；终端、桌面端与移动端共用，详见 [SHARED.md](reference/SHARED.md) |
| [`src/tui/`](../src/tui/index.ts)（29 文件） | `launchCliTui`, `watchRunTui`, `createTuiPlugin` | `inline` / `dashboard` 终端前端、皮肤、多语言文案包与数据源 |

配套工程目录：
- `tests/`：按 `src/` 分层组织（`core/`、`capabilities/`、`runtime/`、`frontend/`、`cli/`），共 **256** 项测试：覆盖清单见 [TESTING.md](reference/TESTING.md)。
- `scripts/`：按用途分组 —— `build/`（`copy-assets.mjs`、`build-bundle.mjs`）、`package/`（`pack.mjs` 统一入口、`dist.mjs`、`build-release.mjs`、`set-version.mjs`、`build.ps1`）、`install/`（`install.ps1`/`install.sh`）、`dev/`（`bench-scale.mjs`）。统一入口：`npm run pack -- --target=cli|release|desktop|all`。
- `desktop/`：独立 **Tauri v2 + React 19** 桌面端（通过 [`desktop/bridge/server.mjs`](../desktop/bridge/server.mjs) NDJSON 桥接 `CliTuiHost`）；代码结构见 [DESKTOP.md](reference/DESKTOP.md)，使用与打包见 [desktop/README.md](../desktop/README.md)。
- `mobile/`：独立 **Capacitor 7 + React 19** 局域网移动端（对接桌面端 LAN 网关）；结构与构建见 [mobile/README.md](../mobile/README.md)。
- `experiments/`：离线确定性机制验证 [`offline-demo.ts`](../experiments/offline-demo.ts)（`npm run demo`）。

---

## 2. 端到端运行链路

1. **CLI 解析与环境装配**（`src/cli/index.ts`）：解析 `run`/`resume`/`watch`/`trace`；先将旧 `<workspace>/.claw` 运行数据一次性无损迁移至 `.clawminions/`。加载 `.env`；未传 `--config` 时由 `loadClawEnvironment` 合并全局 `~/.clawminions/` 与项目 `.clawminions/`（触发 `onModelSwitch`），传 `--config` 时走确定性单文件模式。
2. **适配器预检与目录创建**：构建 `OpenAIAdapter`。有目标启动时先对激活模型组执行静态 `preflight()`，通过后才创建 `.clawminions/runs/<runId>/` 与 `FileTelemetry`（无目标交互待命时先挂载 TUI，提交首条目标再建运行目录）。
3. **宿主挂载与启动**：TTY 且无 `--plain`/`--verbose` 时构建 `CliRuntimeBridge` 并挂载 `launchCliTui`（支持 `/new`、`/resume`、`/model`、`/budget` 等多会话保活与热切换）；以 `name: 'orchestrator'`、全部可转授能力及连通 `"user"` 联系端点调用 `Runtime.start()`（`resume` 走 `Runtime.hydrate` 并复用原运行目录追加事件/日志/累计账本）。
4. **邮箱调度与工具循环**（`Runtime` + `LlmRunner`）：成员有消息才唤醒、回复即休眠（0 Token），同一成员绝不重入。`LlmRunner` 保持 `messages[0]` 静态前缀保活云端 KV 缓存，尾部按需注入增量状态，流式发出 `ephemeral` `model.start`/`model.delta`，连续只读工具并发执行，写/组织工具作为顺序屏障。
5. **协作与自然收敛**：成员通过 `spawn`/`spawn_team` 动态组队、`writablePaths` 隔离写域、`WorkspaceTracker` CAS 防踩踏、`wait`/`waitFor` 聚合结果、`"user"` 联系人直接向用户回复或提问。全员归于 `idle` 且存在 `"user"` 消息即 `completed`，后续追问通过 `continueRun` 路由回最近答复者或指定 `targetId`。

---

## 3. 已知系统边界

- **无内置浏览器 Web 控制面**：仅提供终端 TUI、独立 Tauri 桌面端与 `trace --html` 离线报告；不做远程多租户调度。
- **编排软边界而非 OS 沙箱**：`writablePaths` 与 CAS 只防进程内并发踩踏；`shell` 直接在宿主机执行，外部副作用不可由快照撤销。
- **单次运行账本**：`git-shadow` 向 Git 对象库写 blob/tree（不创建 commit/切分支/改 index，不自动 `git gc`）；`.clawminions/` 运行数据为明文可读，费用估算不替代服务商账单。
- **验证分级**：仓内 256 项单元测试（及 47 项桌面桥接、28 项移动端、27 项桌面 E2E）与 `npm run demo` 验证的是代码机制与本地假 HTTP 协议；真实模型质量需用真实端点单独评估。
