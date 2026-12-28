# AGENTS.md

给在本仓库做开发的 AI Agent 和贡献者。**动手前先读第 1、2 节。**

- **项目想成为什么**：以本文件第 1、2 节为准。
- **代码现在是什么**：以源码和测试为准。
- 两者冲突时，代码可能已经跑偏。指出冲突并询问作者，不要改本文件去迎合代码。
- 第 1、2 节代表作者本人的意图，**未经作者明确同意不得修改、删减或“润色”**。

---

## 1. 这是什么项目

**ClawMinions（虾兵蟹将）是一个多智能体协作 Harness。**

用户只对一个领队讲需求，领队组建团队来完成。招几个人、各自负责什么、用什么模型、有什么权限、能联系谁，都由模型当场决定。做事过程中人手不够或分工不对，团队可以继续调整。想更严谨时招两三个测试，也由它自己决定。

**团队是本项目的特色和核心。** 我们不和单 agent 工具比谁做小事更省；简单任务因组队而成本上升是已知并接受的代价。

例：用户要一个软件，领队可能组出项目经理、客户经理、前端和后端，也可能再招一个“人事”来管招人。这些**都只是运行时的例子，不是要写进代码或提示词的角色**。

**不是这些东西：**

- 不是“主代理把任务路由给子代理、收回结果”的系统。成员长期存在、可以直接互相交流，领队不必当传话人。
- 不是固定团队模板或固定流水线。

### 目标

做出比同类更强的团队协作 Harness，并且**快、准、省**：速度快，结果精准，token 成本低。这是对 Harness 设计的要求，靠工具和运行时实现，**不要写进模型提示词**。

任何新增的机制、提示词、工具参数，都要能说清它改善了哪一项、代价是什么。

---

## 2. 设计原则

### 模型优先

**模型很聪明，而且会越来越聪明。Harness 只提供基本工具，让模型自己发挥。**

- 提示词只告诉入口成员它是领队、要组建团队，以及工具客观上能做什么。
- 不指明、不暗示团队该怎么设计、什么时候招人、招多少。
- 尽量减少输入噪声：提示词、工具描述、运行时提醒和返回结果，能不加就不加。
- 模型表现不好时，先检查工具是否清楚、信息是否缺失，不要靠增加行为指导来纠正。
- 不替模型写死它自己能做出的判断。权限、鉴权这类硬边界除外。

### 其他原则

1. **动态组织**：角色、人数、分工、联系人由模型在运行时决定。代码只提供原语。
2. **领队全权，成员按需**：领队拥有全部工具和权限。成员的权限和联系对象由领队分配，只能向下转授自己可转授的能力。
3. **用户是一个联系对象**：`user` 和队友一样通过 `send` 联系，联系权单独授予。
4. **交流必须显式**：只有 `send` 能把话送出去。自然回复只有成员自己看得到。细节见 [交流逻辑](docs/交流逻辑.md)。
5. **高内聚、低耦合**：坏了能单独换，扩展时不改核心。

### 海贼船主题

用户是船长，领队是大副，成员是大副从海里钓上来、捞上来的小家伙。图标是海贼船。

它让产品有趣：一大群小东西热热闹闹地帮你干活。它**只用于界面、图标和宣传文字**，不进入模型提示词和运行账本，也不影响任何调度行为。开发时不要据此设计功能。

---

## 3. 名词

| 名词 | 含义 |
| :--- | :--- |
| 领队 / `orchestrator` | 接收用户目标的入口成员 |
| 成员 / minion | 被组建出来的任意成员 |
| wake | 成员被唤醒到再次停下的一轮工作 |
| `sleep` | 结束自己这一轮，不结束整个任务 |

核心原语：

1. **统一成员模型**：所有节点使用同一种 `Minion` 数据结构和调度器。
2. **能力即可转授**：执行与组织工具都经 `CapabilityRegistry` 鉴权。
3. **默认休眠、异步邮箱**：空闲和等待不耗 token；同一成员不重入，不同成员可并发。
4. **共享工作区**：成员直接读写文件，消息里传路径和行号，不复抄大段内容。

---

## 4. 工程红线

1. **模块边界**：模块间只走公开接口（`src/core/types/index.ts`、`src/host/index.ts`、各模块 `index.ts`），不穿透内部文件，不共享可变状态，不在核心调度里堆特例。
2. **内核极薄**：`src/core/` 只做调度、鉴权和邮箱，不导入模型 SDK、文件系统、子进程或 Git。
3. **统一鉴权**：工具调用经 `context.invoke()`，不开旁路。
4. **提示词极简零偏置**：遵守第 2 节“模型优先”，不写岗位模板、业务举例或针对测试题的技巧。
5. **主题隔离**：“大副/船长/虾兵蟹将”只存在于 `src/shared/ui-copy/`、`src/tui/`、`desktop/`、`mobile/`。
6. **不过度防御**：只在用户输入、文件、外部协议、CLI 参数处校验。

---

## 5. 按任务按需阅读（不要全量通读）

每个模块只有一份单一事实文档；**改哪块只读对应那一份**，不要跨文档重复抄写类型定义：

| 你的改动涉及 | 只读这一份 |
| :--- | :--- |
| 成员怎么交流（改 `send`/`sleep`/`wait`/提醒前必读） | [docs/交流逻辑.md](docs/交流逻辑.md) |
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

## 6. 开发工作流与验证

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
