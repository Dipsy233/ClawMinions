# AGENTS.md

面向在本仓库中协作开发与演进的 AI Agent 及贡献者。本文档沉淀项目核心理念、工程约束与文档路由索引；源码与测试是当前运行行为的唯一事实来源。

---

## 1. 仓库工作规则（修改前必读）

1. **避免防御性过度编程**：不要为极端边缘环境或已明确契约的路径反复添加冗余试探与兜底补丁；仅在真实信任边界（用户输入、文件解析、外部协议、CLI 参数）做显式校验。
2. **保持工作区干净后再动手**：修改项目前先检查 `git status`，确保工作区无无关未提交改动。
3. **隔离开发，验证后合并**：任何新修改应在独立分支或 `tmp/` 工作树中进行，完成验证后再合并回 `main`。
4. **始终遵循「快、准、省」与开放编排原则**：任何架构或提示词调整都必须服务于更快收敛、更高准确度或更低 Token / 请求成本，禁止硬编码具体业务角色或固化流水线。
5. **最低限度输入干预，严禁提示词过拟合与偏置污染**：发给模型的提示词（`src/prompts/prime.txt`、`buildSystemPrompt`）与工具描述只陈述客观运行机制与能力契约；**严禁**为迎合特定黑盒测试用例而塞入具体业务维度举例（如“人数/预算/场地/饮食/API 契约”）、预设岗位模板（如诱导常驻 `verifier` / `客户经理` / `forensics`）或前端皮肤隐喻词（如 `First Mate`），避免后天输入限制模型独立判断与跨模型泛化能力。

---

## 2. 项目理念与名称由来

### 为什么叫 ClawMinions（虾兵蟹将）

- **Claw**：呼应具备工具调用与动手执行能力的 Agent 范式，代表“长着工具之钳、能直接操作环境”的执行单元。
- **Minions**：灵感来自神偷奶爸中的小黄人——用户只需给出目标与验收标准，就能拉出一群各有所长、热火朝天把事办成的小黄人。
- **虾兵蟹将**：结合中文语境下西游记龙王率领一群虾兵蟹将——一群听命行事、分工协作的小喽喽的画面。

### CLI 船队隐喻与模型认知层的严格隔离

ClawMinions 的 CLI / TUI 默认采用航海意象（`ship` 风格，见 [src/tui/i18n/words.ts](src/tui/i18n/words.ts)），用于向人类用户直观呈现运行态势：

- **面向人类的 TUI 叙事是一艘航行中的船**：
  - **用户是「船长」**：只管定航向、提目标、在关键时刻回复请示（`org.ask_user`）与验收靠岸（`org.complete`）。
  - **入口节点展示为「船副 / 大副」**：负责统筹组队并在放权后「掌舵（`stepBack`）」休眠。
  - **执行成员展示为「撒网捕捞上船的小虾米（虾兵蟹将）」**：按需登船协同（`org.spawn` / `org.spawn_team`）、按需裁剪退役（`org.retire`）。
- **呈现层与模型提示词严格解耦**：`First Mate` / `大副` / `船长` 等航海词汇**仅存在于面向用户的 UI 皮肤层**，绝不写入发给模型的提示词中。在模型侧，初始入口节点统一以语义中性、职责清晰的 `orchestrator`（统筹者 / 团队组建者）身份启动，避免旧式 `"initial minion"` 让模型误以为自己是“一号执行工”，也避免角色扮演词汇干扰任务推理。

### 核心协作模型与四大架构原语

传统多 Agent 框架常预设固定角色模板（如硬编码 `PM -> Coder -> QA`）或由“全能主控”包办一切调度。ClawMinions 建立在四个最小原语之上，实现**单一入口 + 统一实体 + 动态递归分权（Dynamic Delegation）**：

1. **统一成员模型（Uniform Minion Model）**：所有运行中的节点使用同一种 `Minion` 数据结构与调度机制，不存在写死的“主控类”或“执行类”。唯一差异在初始状态——任务启动时仅创建入口节点（`name: 'orchestrator'`），授予初始可转授能力集并对接用户入口；其余任意组织形态（单兵直出、对等扁平小组、多级子团队、动态扩编）均由模型在运行时按需派生。
2. **能力平权与可转授机制（Capability-as-Delegation）**：文件/Shell 操作与建队/配置/裁撤/通信/交付统一经 `CapabilityRegistry` 注册为平权能力。放权的本质即**能力子集转授**——节点可将自己持有且 `delegable: true` 的任意能力（包括 `org.ask_user`、`org.complete`、`org.spawn_team`）授予其他 minion。
3. **默认休眠与异步邮箱（Sleep-by-Default & Mailbox）**：每个成员拥有独立异步收件箱，有消息才唤醒、回复结束即休眠（0 Token 消耗），执行期间收到新消息只入队不重入。支持 `org.spawn_team` 原子建队、`start: "standby"` 待命、`waitFor` / `waitMode` 聚合等待与 `stepBack: true` 退居二线。
4. **共享工作区与透明状态目录（Artifact-First）**：真实产物直写工作区，成员间鼓励传递简短意图与文件路径/行范围引用而非复抄大段规格或正文；运行时在 `.claw/` 下落盘事件流、组织状态与账本，保持人类与诊断工具透明可读。

### 设计哲学：模型能力为主，Harness 极简留白

- **最低限度干预，充分释放模型原生能力**：随着基础模型越来越强，Harness 的职责是提供最小、正交的工具原语与客观运行物理规则，尽量减少人为提示词对模型输出分布的干扰。由于当前主流模型后训练仍以“单兵独立解题”为主、缺乏原生团队管理惯性，入口提示词仅负责轻量扭转这一单干惯性（告知全量可委派能力，引导以 `orchestrator` 视角组建团队），绝不用死板规则替模型做业务判断。
- **真团队对等协同，拒绝星型子代理（Peer Crew over Hub-and-Spoke）**：ClawMinions 的核心是**自治团队**，而非“所有子代理做完都向主代理汇报”的传统星型 Subagent。`orchestrator` 甚至无需亲自读完每个细节、无需亲自拆透全部需求或亲自汇总交付——通过 `org.spawn_team` 拉起互连 minions 后，探索调研、需求澄清（`org.ask_user`）、编码写作、横向对齐（`org.send` / `waitFor`）、继续扩编（`delegable: true`）乃至最终交付（`org.complete`）都可交由团队成员自主完成，`orchestrator` 传入 `stepBack: true` 即可在 0 Token 下休眠兜底。
- **文档举例与提示词留白边界**：在 `README.md` 或本文档中面向人类开发者列举的组织形态（例如“可以派专人负责产品调研、对接用户或独立验收”），仅用于说明原语组合的开放度；**严禁将这些具体岗位例子写进模型提示词**，因为在概率模型中，任何显式点名的角色或场景都会成为影响输出倾向的隐性约束。
- **拒绝业务层审批官僚**：不做层层弹窗人工审批；不在编排层做假设“模型不可信”的防御性安全拦截——系统级隔离属于宿主机、容器与操作系统基础设施职责。框架内对成员裁剪工具、限定 `writablePaths` 与通信范围，唯一目的是**降低上下文噪音、避免并发写冲突、节省 Token**。
- **乐观执行 + 轻量兜底**：先让执行成员并发推进，通过可选的 `git-shadow` 无痕快照与 `resetHistory(lesson)` 机制提供低成本回退。
- **北极星指标「快 · 准 · 省」**：
  - **快（Fast）**：事件驱动并发唤醒、只读工具同轮并发、`orchestrator` 轻量定向后即组队并 `stepBack` 消除中转延迟。
  - **准（Accurate）**：让成员直接以工作区原始规格/代码为唯一事实来源（不在 `instructions` 中臆测或转抄失真），按需配合 `AcceptanceGate` 做客观指标验收。
  - **省（Cheap）**：维持静态 `messages[0]` 系统前缀与固定步长历史折叠以保活 KV Prefix Cache；通过 `deferred` 能力包、`skill.load` 按需加载与 `writablePaths` 引用传递减少提示词膨胀；支持按节点任务难度路由不同成本的模型别名。

### 刻意不做的事（Non-Goals）

- **不预设行业或岗位模板**：核心代码、类型与系统提示词中禁止出现 `PM`、`HR`、`Coder`、`QA`、`Verifier`、`客户经理` 等硬编码业务角色或固定流水线。
- **不针对单一评测题做提示词微操**：遇到黑盒用例表现不佳时，优先排查运行时机制缺陷、工具契约歧义或评测题本身的失真设计，绝不往全局提示词里堆砌题目专属提示。
- **不做重型企业治理与多租户审批流**：不引入复杂 RBAC、审批流引擎或重型数据库控制面。
- **不把 OS 级安全沙箱塞进编排内核**：权限隔离交由外部容器/宿主机承担。
- **不过早冻结永久外部协议**：保持 `core/` 极薄与端口可替换，随真实任务反馈演进（未来按需通过插件扩展外部 CLI Runner、MCP 生态或可选 Web 观测面板）。

---

## 3. 五条架构红线与风险警戒

1. **内核极薄**：`src/core/` 只包含纯调度、授权校验与邮箱原语，**严禁导入任何 LLM SDK、文件系统、子进程或 Git 命令**。
2. **依赖倒置**：一切外部效应（模型请求、工具执行、状态快照、日志账本）通过 `src/core/types/` 中的接口端口注入。
3. **执行能力与组织能力平权**：文件/Shell 操作与建队/连线/委派/交付统一经 `CapabilityRegistry` 注册与鉴权，不存在绕过 `context.invoke()` 的隐式管理员旁路。
4. **机制固定，策略外置且零偏置**：调度、并发/创建上限（`maxMinions` 防无界递归派生）、全员休眠死锁检测、输出长度截断与写边界/CAS 冲突防护收敛在运行时与工作区层；提示词集中在 `src/prompts/prime.txt` 与 `buildSystemPrompt` 且保持极简领域中性，配置与模型档位收敛在外部 JSON。
5. **文档与源码事实一致**：查或改源码行为以当前 TypeScript 实现与测试为准；不把历史规划当作已实现功能；新增功能前先自检“是否应作为可选能力或外部配置，而非写死在内核”。

---

## 4. 文档路由表（修改前先查对应文档）

| 你的改动或查询涉及 | 先阅读 |
| :--- | :--- |
| 项目整体文件地图、端到端调用链、已知边界 | [docs/DEVELOPER_GUIDE.md](docs/DEVELOPER_GUIDE.md) |
| 跨模块不变契约、接口边界、运行不变量 | [docs/IMPLEMENTATION_CONTRACT.md](docs/IMPLEMENTATION_CONTRACT.md) |
| 核心调度、邮箱、等待拓扑、递归退役、预算与恢复 | [docs/reference/CORE.md](docs/reference/CORE.md) |
| 组织与快照编排工具（`org.*`、`cap.activate`） | [docs/reference/ORG_CAPABILITIES.md](docs/reference/ORG_CAPABILITIES.md) |
| 模型适配器、SSE 流式、重试/超时、`LlmRunner` 与 KV 缓存保活 | [docs/reference/MODELS.md](docs/reference/MODELS.md) |
| 工作区文件工具、CAS 冲突检测、`writablePaths`、`git-shadow` 快照 | [docs/reference/WORKSPACE_SNAPSHOTS.md](docs/reference/WORKSPACE_SNAPSHOTS.md) |
| 终端界面（`inline` / `dashboard`）、`/` 命令、皮肤与文案包 | [docs/reference/TUI.md](docs/reference/TUI.md) |
| CLI 参数/退出码、构建分发、`~/.clawminions` 与 `.clawminions` 配置默认值 | [docs/reference/CLI_CONFIG.md](docs/reference/CLI_CONFIG.md) |
| 运行落盘事件、`LedgerSummary` 计数口径与 `trace` 诊断 | [docs/reference/TELEMETRY_TRACE.md](docs/reference/TELEMETRY_TRACE.md) |
| 插件宿主（`ClawPlugin`）、MCP 桥接、`SKILL.md` 与扩展边界 | [docs/reference/PLUGINS_EXTENSIONS.md](docs/reference/PLUGINS_EXTENSIONS.md) |
| 113 项测试覆盖地图与验证证据分级 | [docs/reference/TESTING.md](docs/reference/TESTING.md) |
| 确定性离线机制演示与外部黑盒回归指引 | [experiments/README.md](experiments/README.md) |

---

## 5. 开发验证与黑盒回归

### 本地代码与机制验证（无需 API Key）

```powershell
npm run check                        # 类型检查（src/）+ 全部单元测试（113 项）
npm run build                        # 编译 TypeScript、复制提示词并打包单文件 bundle
npm run demo                         # 运行 single / dynamic / recursive 离线机制实验
node dist/cli/index.js --help        # 核对 CLI 帮助输出
node dist/cli/index.js watch mock --dump inline  # 核对内置 TUI 静态渲染
```

### 真实模型黑盒测试（外部占位指引）

仓库内的单测与 `npm run demo` 仅验证代码机制，**不代表真实模型在真实任务中的质量与性价比**。外部真实模型黑盒测试目录暂未随本仓库一并公开；后续或本地如需开展端到端回归，可在外部独立 Git 沙箱中以子进程拉起编译后的 `clawminions` CLI（传入 `--config <path>` 与 `--workspace <sandbox-dir>`），并收集 `.claw/runs/<runId>/` 账本指标做横向对比：

```powershell
# 占位示例：在外部独立黑盒测试目录运行端到端回归（与本仓库源码零耦合）
# <external-blackbox-harness> --project <path-to-repo-or-worktree>
```

### 变更后的文档同步要求

修改类型、默认值、CLI 参数、事件字段或测试数量后，需按 [docs/DEVELOPER_GUIDE.md#5-文档维护清单](docs/DEVELOPER_GUIDE.md#5-文档维护清单) 同步更新对应参考文档并校验相对链接可达。
