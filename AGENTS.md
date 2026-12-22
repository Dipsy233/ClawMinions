# AGENTS.md

面向在本仓库协作开发的 AI Agent 与贡献者。**源码与测试是唯一事实来源**；开发态与运行态同样遵循**「快 · 准 · 省」**——不读多余文档、不留冗余杂物、不写过拟合补丁。

---

## 1. 核心理念与架构原语

ClawMinions 是一个**动态多智能体协作 Harness**：不预设 `PM / Coder / QA` 固定流水线，也不做“凡事回传主代理”的星型子代理（Hub-and-Spoke）。任务从单一入口 `orchestrator` 启动，由模型根据任务复杂度自主决策——简单任务直出，复杂任务通过 `spawn` / `spawn_team` 动态拉起自治团队并可用 `stepBack: true` 在建队后让出执行（不结算 `sleep`），成员之间点对点协同并通过 `"user"` 联系端点直接向用户回复交付。

四大最小原语：
1. **统一成员模型**：所有节点使用同一种 `Minion` 数据结构与调度器，无内置特权类。
2. **能力平权与可转授（Capability-as-Delegation）**：执行工具与组织工具同经 `CapabilityRegistry` 鉴权；节点只能向下转授自己持有且 `delegable: true` 的能力（包括 `spawn_team` 与 `deferred` 能力包）。`"user"` 联系权单独授权，只有已连通者才能转授。
3. **默认休眠与异步邮箱（Sleep-by-Default）**：空闲与等待不耗 Token；普通来信不解除等待，显式重试可无信唤醒。`send` 只投递，显式 `sleep()` 才正常结束当前 wake；普通模型回复既非通信也非完成，同成员绝不重入，不同成员可并发，`maxConcurrent` 按配置限制 wake 或模型请求数。
4. **共享工作区与透明账本（Artifact-First）**：成员直读/直写共享工作区（配合 `writablePaths` 写边界与 `WorkspaceTracker` CAS 防踩踏），成员间传路径/行号引用而非复抄大段文本；运行时在 `.clawminions/runs/<runId>/` 落盘事件与账本（`resume`/追问复用同一运行目录）。

---

## 2. 工程红线（修改前必守）

1. **适度黑盒与高内聚低耦合（坏了可换、扩展不改核）**：每个模块保持职责内聚、粒度适中（既不揉成巨石、也不过度碎片化），隐藏内部状态与实现细节，模块间只通过窄而稳定的公开接口（`src/core/types/index.ts`、`src/host/index.ts` 与各模块 `index.ts`）通信；**严禁**跨模块穿透内部私有文件、共享可变内部状态或在核心调度/总控层堆砌特例分支。让开发者只需阅读**对应模块文档 + 该模块自身源码**即可定位排障、独立单测并可插拔替换，无需通读全仓。
2. **内核极薄 & 依赖倒置**：`src/core/` 只做纯调度、授权校验与邮箱，**严禁**导入模型 SDK、文件系统、子进程或 Git；外部效应统一经 `src/core/types/index.ts` 端口注入。
3. **平权鉴权**：所有工具调用经 `context.invoke()` 鉴权，禁止绕过 `CapabilityRegistry` 的隐式旁路。
4. **UI 与模型提示词严格隔离**：`ship` 航海皮肤（`大副`/`船长`/`虾兵蟹将`）仅存在于前端展示（`src/shared/ui-copy/`、`src/tui/`、`desktop/`、`mobile/`），**严禁**写入模型提示词或运行账本。
5. **提示词极简零偏置**：`src/prompts/prime.txt` 与 `buildSystemPrompt` 只陈述客观机制与能力契约；**严禁**写死具体行业岗位模板、业务维度举例或针对黑盒题目的提示词微操。
6. **避免防御性过度编程**：只做真实信任边界（用户输入、文件解析、外部协议、CLI 参数）校验，不堆砌冗余兜底分支。

---

## 3. 按任务按需阅读（不要全量通读）

每个模块只有一份单一事实文档；**改哪块只读对应那一份**，不要跨文档重复抄写类型定义：

| 你的改动涉及 | 只读这一份 |
| :--- | :--- |
| 初次上手：源码地图、调用链、系统边界 | [docs/DEVELOPER_GUIDE.md](docs/DEVELOPER_GUIDE.md) |
| 跨模块硬边界、授权/预算/取消不变量 | [docs/IMPLEMENTATION_CONTRACT.md](docs/IMPLEMENTATION_CONTRACT.md) |
| 共享工具与视图数据层 | [docs/reference/SHARED.md](docs/reference/SHARED.md) |
| 核心调度、邮箱、等待拓扑、预算与 `hydrate` | [docs/reference/CORE.md](docs/reference/CORE.md) |
| 组织工具（`spawn`/`spawn_team`/`configure`/`send`/`wait`/`sleep`） | [docs/reference/ORG_CAPABILITIES.md](docs/reference/ORG_CAPABILITIES.md) |
| 模型适配器（4 协议 SSE）、`LlmRunner`、KV 缓存保活 | [docs/reference/MODELS.md](docs/reference/MODELS.md) |
| 工作区文件工具、CAS、`writablePaths`、`git-shadow` | [docs/reference/WORKSPACE_SNAPSHOTS.md](docs/reference/WORKSPACE_SNAPSHOTS.md) |
| 成员级上下文压缩（Compact） | [docs/design/COMPACT.md](docs/design/COMPACT.md) |
| 终端界面（`inline`/`dashboard`）、`/` 命令、皮肤 | [docs/reference/TUI.md](docs/reference/TUI.md) |
| 桌面端（Tauri v2）代码结构、NDJSON 协议、前端分层 | [docs/reference/DESKTOP.md](docs/reference/DESKTOP.md) |
| CLI 参数/退出码、双层配置与构建脚本 | [docs/reference/CLI_CONFIG.md](docs/reference/CLI_CONFIG.md) |
| `.clawminions/runs/` 事件目录、`LedgerSummary`、`trace` | [docs/reference/TELEMETRY_TRACE.md](docs/reference/TELEMETRY_TRACE.md) |
| `ClawPluginAPI`、MCP 桥接、`SKILL.md` 扩展 | [docs/reference/PLUGINS_EXTENSIONS.md](docs/reference/PLUGINS_EXTENSIONS.md) |
| 测试覆盖清单（按类别与验证命令见测试参考） | [docs/reference/TESTING.md](docs/reference/TESTING.md) |
| Tauri v2 + React 19 桌面端使用与打包 | [desktop/README.md](desktop/README.md) |
| Capacitor 7 + React 19 局域网移动端结构与构建 | [mobile/README.md](mobile/README.md) |

---

## 4. 开发工作流与验证

1. **保持工作区干净**：动手前检查 `git status`。较大改动在独立分支或 `tmp/` worktree 开发，**合入 `main` 后立即删除临时分支、worktree 与测试日志**，禁止残留。
2. **变更同步单点文档**：修改签名、默认值、CLI 参数、事件或测试数时，仅同步对应的单一参考文档并确保相对链接可达。
3. **验证命令**（修改后必跑）：团队指定一名验证者串行运行各套件，禁止多个成员同时跑全量测试或同时构建 `dist/`；以退出码和完整汇总为准，超时须确认子进程已回收。

```powershell
npm run check                                           # tsc 类型检查（src/）+ 单元测试
npm run build                                           # 编译 dist/、复制提示词、打单文件 bundle
npm run pack -- --target=cli                            # 统一打包入口（cli / release / desktop / all）
npm run demo                                            # 离线确定性机制演示（single / dynamic / recursive）
node --import tsx scripts/dev/test.mjs desktop/bridge    # 桌面桥接与组件回归（改 desktop/ 或 runtime 时必跑）
npm --prefix mobile test                                # 移动端单测回归（改 mobile/ 或 LAN 桥接时必跑）
```
