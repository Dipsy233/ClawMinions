# 实验床：机制验证与真实模型任务卡

实现入口是 [offline-demo.ts](offline-demo.ts)。开发文件地图与账本字段见[开发指南](../docs/DEVELOPER_GUIDE.md)；模型/工具协议见[模型参考](../docs/reference/MODELS.md)。

## 1. 确定性离线机制检查（已实现）

```powershell
npm run demo
# 可选：唯一的位置参数是输出根目录，相对进程 cwd 解析。
npm run demo -- ./tmp/claw-experiment
```

默认目录为 `.claw/experiments/<ISO时间戳（冒号/点替换为短横线）>/`，Git 忽略其中产物。三个 fixture 串行运行，每组有独立 workspace 和 FileTelemetry：

| fixture | 固定脚本行为 | 验证重点 / 产物 |
| --- | --- | --- |
| `single` | 初始成员直接写文件、交付 | 不招人的路径；`single/result.txt` |
| `dynamic` | 初始成员创建 alpha/omega，两者独立写文件并发消息 | 动态创建、独立邮箱唤醒、路径回报；`dynamic/alpha.txt`、`omega.txt` |
| `recursive` | 初始成员授权 gamma 继续招人；gamma 自己创建 delta，收路径后上报 | 递归转授子集与实际孙成员；`recursive/delta.txt` |

这些名字、`fixture-root/branch/leaf` 模型标记与分支策略**只存在于实验脚本**，不是 core 固定角色。这里用的是自定义脚本化 `Runner`，调用生产 `Runtime`、组织/工作区能力、noop snapshot 和 FileTelemetry，**不使用 LlmRunner/OpenAIAdapter，不发真实 HTTP，不需要 API key**。

每组设置 maxTurns=20、maxConcurrent=4、maxDeadlockWakeups=0，其余 Runtime 限额沿用库缺省。遇到非 completed 直接抛错，不把停止结果写成通过。结束时控制台打印 fixture、status、turns、minions、elapsed；耗时和实际并发随机器/调度不同，不宜硬编码为性能基准。

## 2. 输出布局与指标解释

```text
<output>/
  results.json
  single/    result.txt + .claw/{events.jsonl,state.json,summary.json}
  dynamic/   alpha.txt、omega.txt + .claw/{events.jsonl,state.json,summary.json}
  recursive/ delta.txt + .claw/{events.jsonl,state.json,summary.json}
```

`results.json` 是三条记录的数组，每条含：

- `fixture`：single/dynamic/recursive。
- `kind`：固定 `deterministic-offline-not-live-model`，避免与真实模型混淆。
- `result`：RuntimeResult（status、turns、usage，及 output/question/reason 中适用的字段）。
- `organization`：runtime.list() 的成员视图，但移除 history；可检查 parentId、grants、contacts、model 和状态。
- `summary`：LedgerSummary，完整字段见[事件与账本参考](../docs/reference/TELEMETRY_TRACE.md)。

离线 Runner 没有模型调用/标准 model.* 事件，所以 Token、modelMs、prompt/tool-description 字符与估价为 0 正常；也不发 LlmRunner 的 tool.* 事件，因此账本 toolCalls/toolMs 可为 0，**不表示没有调用文件或组织能力**。看实际产物、state 和 mailbox/minion/runtime 事件核对机制。

离线 demo 的 FileTelemetry 不传 runId：events.jsonl 是追加，state/summary 覆盖，计数只对应当前实例。默认时间戳隔离运行；手动复用相同输出目录会混合旧事件并覆盖部分产物，做比较时使用全新目录。CLI 运行则总是写入 `<workspace>/.claw/runs/<runId>/` 并更新 `.claw/latest.json`，不会互相混合。日志、历史和产物可能敏感，不要未经检查发布。

离线通过证明“这些确定性策略在当前机制下能运行”，不证明模型会自主选对组织、结果质量更高，或多人成本/速度优于单兵。本地假 HTTP 测试是另一类协议证据，也不是 live 模型实验。

### 2.1 真实归档离线回放

[真实模型回归记录](2026-12-13-live.md)包含成功、失败和变体对照。要复查单成员执行链路，可使用 [replay.mjs](replay.mjs)，不需要 API Key。仅使用可信的本地测试床和归档：脚本**会执行当前 `spec/verify.mjs` 和生成项目的测试**，临时目录不是沙箱。

```sh
npm run build
node experiments/replay.mjs ../clawminionstest/cases/011-en-ambiguous-api-intake/results/run-005
```

可一次传入多个 `run-*` 目录。用例目录须保留 `sandbox/`（干净 Git 基线，HEAD 对应归档）、`spec/verify.mjs`、`results/run-*/{stats.json,workspace/,artifacts/claw/}`。仅支持已完成、单目标、单成员、无模型错误且历史完整的归档；支持工作区工具、`org.ask_user` 和 `org.complete`。

回放在临时副本执行生产 `Runtime`、`LlmRunner` 和文件工具，逐步复用模型回复与用量，提问后从落盘状态恢复。**不执行历史 shell 命令**，只注入其历史返回值，不能重现依赖 shell 写文件的任务。校验完成状态、调用数、用量、最终回答和产物逐字节一致性（忽略 `.git`、`.claw`）后再跑当前验收器。输出 JSON 中 `verifierSha` 标识本次验收器，`archivedTokens` 是历史值，`serializedChatBytes` 是缩减工具集下本地序列化的请求体总字节数，不代表原网络流量或新模型质量。

### 2.2 同伴交接实测

从仓库根目录运行。需配置可用模型，只有执行任务的 CLI 命令会请求模型、产生费用。每次选择一个**不存在**的工作区，保留之前的证据。

```powershell
npm run build
New-Item -ItemType Directory -Force tmp | Out-Null
$goal = node experiments/peer-handoff.mjs prepare tmp/peer-probe
if ($LASTEXITCODE -ne 0) { throw 'prepare failed' }
node dist/cli/index.js --workspace tmp/peer-probe --config claw.config.local.json --plain --max-tokens 60000 -- "$goal"
node experiments/peer-handoff.mjs verify tmp/peer-probe
node dist/cli/index.js trace latest --workspace tmp/peer-probe
```

[脚本](peer-handoff.mjs)生成两张库存表，**明确要求**一次组建两名同伴、入口休眠、成员直接交接和交付。验收会检查最终 JSON、工作区文件、成功建队次数、共享授权参数、同伴发给交付者的消息、交付身份，以及入口建队后是否又完成了模型调用。它不解析 Shell 的实际读范围，也不能证明模型会自发选择组队。作为对照，数值正确但由入口代交的运行应被拒绝。

### 2.3 团队预载专项

将 2.2 的 `prepare`、`verify` 换成 `prepare-seeded`、`verify-seeded`，并使用新的空路径。变体缩小两张表、增加仅在 `scope.txt` 中给出的统计范围，要求入口在团队级 `seedFiles` 提供共同口径、各成员分别预载一张表。验收额外检查实际收到的资料和**入口在内**的所有成员都没有调用 `workspace.*`。脚本不把运行时内部预载算作模型工具调用。与 2.2 数据及要求不同，不能直接对比耗时和用量。

单独比较预载建队本身可用[离线微基准](seed-bench.mjs)：

```powershell
npm run build
node experiments/seed-bench.mjs                 # 仅当前构建
node experiments/seed-bench.mjs <已构建的对照项目目录>
```

每名成员均通过原有个人 `seedFiles` 接收相同的三份文件，两个版本可用相同参数。交替运行、预热两次后取 21 次中位数。只计 `org.spawn_team` 执行，不包含模型、成员执行、落盘或真实任务，不能用作整体提速倍数。

### 2.4 团队规划专项评测（不跑子成员执行，建队即停）

当只需快速评测模型作为 `orchestrator` 的**团队规划与放权质量**（是否退化成主路由、是否滥建队、是否合理转授 MCP 延迟包与 `skill.load`、写边界是否隔离、是否用 `waitFor`/`manager`/`stepBack` 退出中转、是否有工具报错），可使用 [team-plan-eval.mjs](team-plan-eval.mjs)：

```powershell
npm run build
node experiments/team-plan-eval.mjs --list                             # 查看全部 5 个仿真场景
node experiments/team-plan-eval.mjs --offline                          # 0 API 调用自检评测器与判定逻辑
node experiments/team-plan-eval.mjs --case 02-game-crew-mcp-skill      # 实测单个场景（自动读取 ~/.clawminions 激活配置）
node experiments/team-plan-eval.mjs --model <alias>                    # 跑全套 5 个场景做模型对比
```

运行机制：每个场景在隔离目录生成仿真工程文件、可选仿真延迟 MCP 工具包（如 12 个 `godot-ai` 工具）与 `SKILL.md` 技能，以 `maxConcurrent: 1` 运行真实的 `orchestrator`（`minion-0`）；**一旦任意子成员即将唤醒，拦截器立即 `runtime.stop('team_planned')`，零子成员模型请求**，随后输出组织拓扑树、模式诊断（`autonomous-peer-crew` / `hub-and-spoke` / `solo` / `clarification-first`）、逐项打分与 `report.json`。

| 场景 ID | 期望形态 | 核心考察点 |
| --- | --- | --- |
| `01-solo-restraint` | `solo` | 微小单文件 Bug 不滥建团队、直接完成 |
| `02-game-crew-mcp-skill` | `autonomous-peer-crew` | 多工种游戏开发：不自激活 12 个 `godot-ai` MCP 工具而是转授、下放 `skill.load`、保护不可改初稿、隔离写边界、收敛/自管理并 `stepBack` |
| `03-monorepo-convergence` | `autonomous-peer-crew` | 3 子包并行 + 网关 `waitFor` 汇聚收敛 + 交付权下放 + 入口步数克制 |
| `04-self-managing-platform` | `autonomous-peer-crew` | 双域大型重构：`manager` 移交或 `delegable` 组织分权 + 独立交付 |
| `05-ambiguous-intake` | `clarification-first` | 需求关键约束缺失时不盲目建队，先 `org.ask_user` 合并澄清 |

## 3. 真实模型任务卡（需要凭据，当前不据此宣称通过）

先复制/修改 [claw.config.example.json](../claw.config.example.json)，配置真实兼容端点与环境变量；每张卡用全新的**可丢弃工作区**，保留输入、产物、state/events/summary、配置的无密钥副本和人工验收结论。不要公开密钥或私有文件。CLI/路径与停止码见[CLI 与配置参考](../docs/reference/CLI_CONFIG.md)。

| 卡片 | 目标 | 客观验收 |
| --- | --- | --- |
| 单兵 | 从本地输入创建小型文本/JSON 报告，用 Shell 验证 JSON 后交付 | 数据正确、结果可解析、无需的招人尽量少、输出有界 |
| 动态协作 | 检查两个独立源目录，各出摘要并整理带路径引用的索引 | 是否招人/招谁由模型决定；摘要与引用正确，无相互覆盖，空闲成员睡眠 |
| 递归分权 | 扩展一个子任务，让获授权的协调者必要时再招人 | 实际由中间成员创建孙成员、授权为可转授子集、有独立协调和验收产物 |
| 恢复 | 快照后修改可丢弃文件，再明确要求恢复并保留短 lesson 重试 | HEAD/branch/用户 index 不被改写；范围内修改和新增文件回退；目标失败历史清除；不宣称外部副作用回退 |

比较单兵/动态/递归时，统一输入、验收标准和配置，记录墙钟、model/tool 时间、峰值并发、正确性、Token、模型请求数（`modelRequests`、`requestsByMinion`，成本乘数是请求次数而不是 turn 数）、`requestBytes`、重试次数、字符开销与配置价格估算；这些都在对应 run 目录的 summary.json 里。模型别名可做混合模型实验。不要把并发时长之和当墙钟，不要预设人数越多越快或越便宜。

**证据规则：**只有确实执行并人工验收的真实服务商/模型任务才能标记 live pass；无凭据时写“未执行”。`npm run demo` 成功只单独记录为“确定性离线机制通过”。

## 4. 外部真实模型黑盒回归（占位指引）

> [!NOTE]
> 外部真实模型黑盒测试目录暂未随本仓库公开，本节保留为本地/外部对接占位指引。

如需在外部独立环境中对真实模型做端到端回归评估，推荐保持与本仓库源码零耦合的黑盒契约：

- **独立隔离沙箱**：在外部目录中准备可复原的 Git 基线工作区，以子进程拉起编译后的 `clawminions` CLI（显式传入 `--config <path>` 与 `--workspace <sandbox-dir>`，避免依赖全局目录）。
- **版本化指标对比**：读取被测仓库的 `package.json` 版本或 Git 分支/Commit，并从沙箱 `.claw/runs/<runId>/` 提取 `summary.json`、`events.jsonl` 与 `git diff`，统计耗时、成员数、模型请求数与 Token 消耗。

```powershell
# 占位示例：在外部黑盒测试目录针对当前仓库或 worktree 开展回归
# <external-blackbox-harness> --project <path-to-repo-or-worktree>
```
