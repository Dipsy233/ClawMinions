# 实验床：机制验证与真实模型任务卡

实现入口是 [offline-demo.ts](offline-demo.ts)。开发文件地图与账本字段见[开发指南](../docs/DEVELOPER_GUIDE.md)；模型/工具协议见[模型参考](../docs/reference/MODELS.md)。

## 1. 确定性离线机制检查（已实现）

```powershell
npm run demo
# 可选：唯一的位置参数是输出根目录，相对进程 cwd 解析。
npm run demo -- E:\disposable\claw-experiment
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

## 4. 真实黑盒回归测试床（独立仓库 `clawminionstest`）

日常真实模型端到端验证在独立于本仓库的配套黑盒测试项目（通常位于同级目录 `../clawminionstest`）中进行，不与本仓库源码耦合：

- **声明式 YAML 驱动**：每个测试用例通过 YAML（如 `configs/cases/001-doc-repair.yaml`）声明 `case` 编号、`run` 轮次（支持 `auto` 递增）、`sandbox` 模拟环境与 `prompt` 提示词引用，并可继承 `configs/default.yaml`。
- **外部黑盒拉起与自动复原**：测试脚本以子进程方式调用编译后的 `ClawMinions` CLI，在独立 Git 基线的 `sandbox/` 中运行真实模型；结束后自动收集 `.claw` 原生账本、生成 `diff.patch`、存档修改后的完整工作区至 `cases/<case>/results/<run-id>/workspace/`，并将原 `sandbox/` 字节级复原至基线。
- **版本化复盘与横向对比**：每次运行自动读取被测 `ClawMinions` 的 `package.json` 版本号与 Git 分支/Commit/Tag，写入 `process.md`、`stats.json` 与 `run.yaml`，支持按版本对比耗时、成员数、模型请求数与 Token 消耗。

```powershell
# 在独立黑盒测试仓库中运行单个用例
cd ..\clawminionstest
pwsh ./scripts/run.ps1 configs/cases/001-doc-repair.yaml

# 临时指向某 worktree 或分支做 A/B 回归对比（无需修改 YAML）
pwsh ./scripts/run.ps1 configs/cases/001-doc-repair.yaml -Project E:/0down/ClawMinions/tmp/<branch>

# 按版本汇总对比所有历史测试轮次
node ./scripts/project/list-runs.mjs
```
