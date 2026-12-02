# ClawMinions 开发指南

本手册是**当前源码的统一阅读入口**：先说明文件与调用关系，再给出启动、配置、能力、观测、测试和扩展方法。原始理念见[项目 README](../README.md)，设计路线见[原始 MVP 设计稿](MVP_DESIGN.md)；后者包含未实现方向，不应当作现有 API 文档。

## 1. 当前实现与阅读路线

当前是 TypeScript / Node.js >=22、零第三方运行时依赖的 Stage 0–3 务实 MVP。它提供统一 Minion 实体、动态递归转授、事件驱动调度、OpenAI 兼容 Chat Completions 工具循环、CLI、共享工作区、可选快照和透明文件账本。业务角色与组织策略不写在 core 内。

建议先按第 2 节打开文件，再跟第 3 节追踪一次调用。修改调度查[核心参考](reference/CORE.md)，修改 HTTP/工具协议查[模型参考](reference/MODELS.md)，修改文件/Shell/恢复查[工作区与快照参考](reference/WORKSPACE_SNAPSHOTS.md)。跨模块不变量见[实现契约](IMPLEMENTATION_CONTRACT.md)。

## 2. 完整文件地图

### 2.1 生产源码：13 个 TypeScript 文件和 1 个提示词

| 文件 | 导出 / 入口 | 职责与直接关系 |
| --- | --- | --- |
| [src/core/types/index.ts](../src/core/types/index.ts) | 类型与接口，见下表 | 全部模块共享的纯类型边界；不做 IO |
| [src/core/capability/index.ts](../src/core/capability/index.ts) | `CapabilityRegistry` | Runtime 使用；唯一注册、授权校验、bundle 展开与延迟投影 |
| [src/core/mailbox/index.ts](../src/core/mailbox/index.ts) | `Mailboxes` | Runtime 使用；双向连通、消息队列、联系人替换与清理 |
| [src/core/runtime/index.ts](../src/core/runtime/index.ts) | `Runtime implements RuntimePort` | 组合 registry/mailbox，调用 Runner，持有组织/历史/预算，支持 `hydrate`/`continueRun`，转发遥测/持久化 |
| [src/runners/llm-loop/index.ts](../src/runners/llm-loop/index.ts) | `LlmRunner implements Runner` | 调 ModelAdapter，只读批量并发+写屏障调用 context.invoke，wire 尾态注入与语义报错停滞保护 |
| [src/adapters/llm/index.ts](../src/adapters/llm/index.ts) | `OpenAIAdapter implements ModelAdapter` | 别名配置→原生 fetch；消息/工具名称映射、响应与 usage（含缓存/推理 Token）校验 |
| [src/capabilities/org/index.ts](../src/capabilities/org/index.ts) | `createOrgCapabilities(snapshot?, opts?)`、`createDiscoveryCapability`、`compactMember` | 将 RuntimePort 包装为 9 个普通能力（可选 +3 快照能力、+`cap.activate`）；支持 `seedFiles` 与紧凑成员视图 |
| [src/capabilities/workspace/index.ts](../src/capabilities/workspace/index.ts) | `createWorkspaceCapabilities(options?)`、`WorkspaceTracker`、`readWorkspaceSlice`、`BoundedText`、`shellEnvironmentSummary` | 6 个文件/搜索/Shell 能力、乐观 CAS 冲突检测、改动文件追踪与有界文本收集器 |
| [src/adapters/snapshot/index.ts](../src/adapters/snapshot/index.ts) | `createSnapshotAdapter(workspace, mode)` | noop 与 git-shadow 的 capture/diff/restore；交给 org 工具 |
| [src/adapters/telemetry/index.ts](../src/adapters/telemetry/index.ts) | `FileTelemetry`、`LedgerSummary` | JSONL 事件、state 原子替换、汇总计数（含缓存/推理 Token）与估算价格 |
| [src/cli/config.ts](../src/cli/config.ts) | `ClawConfig`、`loadConfig(path)` | 读取 JSON，做有限的显式字段校验，不负责全部类型的运行时 schema 验证 |
| [src/cli/trace.ts](../src/cli/trace.ts) | `analyzeRun`、`renderTraceText`、`renderTraceHtml`、`resolveRunDirectory` | 零依赖 `events.jsonl` 并发泳道、瓶颈步、KV 缓存骤降分析与离线 HTML 甘特报告 |
| [src/cli/index.ts](../src/cli/index.ts) | `main(args?): Promise<number>`、`buildModelHints` | 唯一 CLI 装配入口（支持主运行、`resume` 断点续跑与 `trace` 诊断） |
| [src/prompts/prime.txt](../src/prompts/prime.txt) | 英文初始指令资产 | 极简初始总包身份定位；按能力动态拼装协议位于 `LlmRunner.buildSystemPrompt` |

共享类型按用途分组，所有名称都导出：

| 用途 | 类型 |
| --- | --- |
| JSON / 授权 / 消息 | `JsonObject`、`CapabilityGrant`、`Message`、`ToolCall`、`ChatMessage`、`Usage` |
| 成员与工具 | `MinionSpec`、`Minion`、`CapabilityDefinition`、`Capability`、`CapabilityContext` |
| 运行 | `RunnerContext`、`RunnerResult`、`Runner`、`RuntimeLimits`、`RuntimeResult`、`RuntimeOptions`、`RuntimePort` |
| IO 端口 | `RuntimeEvent`、`Telemetry`、`SnapshotAdapter`、`ModelConfig`、`ModelRequest`、`ModelResponse`、`ModelAdapter` |

### 2.2 配套文件

| 文件 | 用途 / 修改时注意 |
| --- | --- |
| [package.json](../package.json) | private 包、Node >=22、ESM、CLI bin 和 6 个 npm scripts；只有开发依赖 |
| [package-lock.json](../package-lock.json) | 精确依赖解析；依赖变更用 npm 更新，不手编锁文件 |
| [tsconfig.json](../tsconfig.json) | ES2023 / NodeNext、strict/noUncheckedIndexedAccess、声明与 sourceMap；只 include `src/**/*.ts` |
| [.gitignore](../.gitignore) | 忽略 node_modules/dist、私钥/本地配置/.env、.claw/日志及可选 Python 缓存；不是秘密脱敏或权限隔离 |
| [claw.config.example.json](../claw.config.example.json) | 可复制的配置模板；模型是占位值，价格 0，不是有效凭据或实际报价 |
| [scripts/copy-assets.mjs](../scripts/copy-assets.mjs) | 编译后递归复制 src/prompts 到 dist/prompts；不复制配置 |
| [experiments/offline-demo.ts](../experiments/offline-demo.ts) | 三种确定性 Runner fixture；使用生产 Runtime/工具/账本，不调 LLM |
| [experiments/README.md](../experiments/README.md) | 实验运行、产物解释与尚未执行的真实模型任务卡 |
| [tests/runtime.test.ts](../tests/runtime.test.ts) | 13 个纯运行时/自定义 Runner 测试 |
| [tests/recovery.test.ts](../tests/recovery.test.ts) | 6 个失败挂起/交还/dead letter、裁撤返还、预算收尾、暂停续跑、死锁名单测试 |
| [tests/model.test.ts](../tests/model.test.ts) | 10 个适配器/runner 协议、重试分类、preflight、部分历史与停滞暂停测试 |
| [tests/workspace.test.ts](../tests/workspace.test.ts) | 4 个真实文件/Shell/Git/noop 测试 |
| [tests/composition.test.ts](../tests/composition.test.ts) | 5 个账本、紧凑组织结果、restore 前置校验、真实工具循环澄清协议测试 |
| [tests/cli.test.ts](../tests/cli.test.ts) | 2 个编译 CLI + 本地 HTTP 端到端（含两次运行隔离）与启动前凭据检查测试 |
| [README.md](../README.md)、[docs/README.md](README.md) | 项目入口和文档导航；本手册、实现契约、3 个 reference 与原始设计组成完整文档集 |

`dist/`、`node_modules/`、`.claw/` 是生成物，不是额外源码。仓库没有根 API barrel、插件自动发现器、服务端/Web 包或 MCP 入口。

## 3. 从命令行到交付的调用链

1. `main()` 解析参数，`loadConfig()` 从当前进程目录解析配置路径。
2. 创建 `OpenAIAdapter(config.models, 重试/超时选项)` 并对**全部**别名调用 `preflight()`；有问题则抛错退出（码 1），此时尚未建任何运行文件。
3. 生成 runId，创建 `<workspace>/.claw/runs/<runId>/` 的 `FileTelemetry`，写 `.claw/latest.json`；组合 6 个 workspace 能力和 9 个 org 能力，snapshot 模式（CLI → config → noop）不是 noop 时再加 3 个快照能力。然后 `LlmRunner(adapter, {maxSteps, maxStalledSteps})` → `Runtime({workspace, runner, capabilities, telemetry, limits, persistState})`。
4. 读取 prime.txt（或自定义 promptFile），附加可选模型别名清单。以 `name:'initial'`、defaultModel、全部已注册能力且 `delegable:true` 调 `start()`；goal 是初始消息。
5. Runtime 从邮箱取出一批消息，在全局并发与 turn 预算内唤醒 Runner。同一成员一次最多一个 turn；无消息时睡眠，不定时调用模型。
6. LlmRunner 将信箱消息转为 user 历史，每一步从 live context 重新生成 system/工具列表并选当前别名。Adapter 将请求送到兼容端点。
7. assistant 工具调用串行经过 `context.invoke()`，Runtime 再检查当前授权，交给能力执行；结果/错误以 toolCallId 配对写回历史。一个 turn 内可有多次模型请求。
8. 新成员/新消息唤醒调度器；org 操作改变组织，文件工具改变共享工作区。普通文本只结束 turn；必须 `org.complete` 才成为最终交付。
9. ask_user 进入 waiting 并合作式取消活动 turn；TTY 答复经同实例 `resume()` 送回提问成员。完成/停止后等活动任务与持久化结束，CLI 写 summary，打印结果与账本路径。

根成员 turn 失败会停止；子成员失败（重试耗尽）后保留历史、进入 `failed` 休眠，并通知最近的存活上级，直到收到新消息才再被调度。无活动任务且无人交付/提问时，有限次唤醒根处理死锁，之后停止。状态快照是可读观测，不是可恢复的持久任务数据库。详细状态与 revision 规则见[核心参考](reference/CORE.md)。

## 4. 安装、构建与 CLI

```powershell
npm ci
npm run check
npm run build
npm run demo
node dist/cli/index.js --help

Copy-Item claw.config.example.json claw.config.local.json
# 修改真实模型名与端点。密钥只放本地环境，不写入示例。
$env:OPENAI_API_KEY = "your-secret"
npm start -- --config claw.config.local.json --workspace . "你的目标"
```

| script | 精确行为 |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json`；检查 src，不包含 tests/experiments |
| `npm test` | `tsx --test tests/*.test.ts`；测试/实验由 tsx 执行，不等于经过本项目 tsc include |
| `npm run check` | typecheck 成功后运行 test |
| `npm run build` | tsc 生成 dist 的 JS/声明/map，然后 copy-assets 复制提示词 |
| `npm start -- ...` | tsx 执行 src/cli/index.ts，开发模式无需先 build |
| `npm run demo -- [path]` | tsx 执行离线实验；可传一个输出目录位置参数 |

编译后入口为 `node dist/cli/index.js ...`；package bin 名为 `clawminions`，包尚未发布，不应假设系统已全局安装该命令。

### 参数、路径与退出码

| 参数 | 默认 / 语义 |
| --- | --- |
| `--help` / `-h` | 出现在任何位置即打印帮助并返回 0，不读取配置、不访问模型 |
| `--config path` | `claw.config.local.json`；相对**进程 cwd**，不是 workspace |
| `--workspace path` | 进程 cwd；相对路径用 resolve 变绝对路径，作为共享文件目录 |
| `--snapshot noop\|git-shadow` | 覆盖 config.snapshot；否则配置，再否则 noop |
| `--max-tokens N` | 覆盖 `limits.maxTokens`（并按 80% 重算 `warnTokens`） |
| `--log path` | 额外将带时间戳的可读事件日志写入指定路径（默认始终写入 `.claw/runs/<runId>/run.log`） |
| `--verbose` | 显式将实时事件流镜像输出到 stderr（默认仅写日志文件，保持终端清爽） |
| 其他非选项参数 | 用空格连接为 goal，首尾 trim；建议将目标整体引用 |

选项缺值或下一项以 `--` 开头会报错；未知 `--*` 报错；没有 `--` 结束选项模式，也不支持 `--config=...`。除了 `-h`，单短横线文本并非统一短选项。无目标时打印帮助、返回 1。

| 退出码 | 实际路径 |
| --- | --- |
| `0` | help，或 Runtime 返回 completed |
| `1` | 无目标，或顶层抛错（配置/JSON/启动等）；可执行入口向 stderr 打印 `ClawMinions: ...` |
| `2` | Runtime stopped（预算、死锁、失败、中断等），或 waiting 时 stdin 非 TTY |

SIGINT 与 SIGTERM 均调 `runtime.stop('Interrupted by user')`，是合作式停止而非强杀。非交互澄清会明确说明“等待而非完成”并退出 2；**没有重启后加载 waiting state 的命令**。进入 start/run 的 try/finally 后会 finish 账本；在读配置、构造适配器或读 prompt 时提前失败，不保证产生完整 summary。

## 5. 配置：类型、优先级与真实默认值

定义见 [ClawConfig/loadConfig](../src/cli/config.ts)、[ModelConfig](../src/core/types/index.ts)，可复制[示例](../claw.config.example.json)。JSON 不是 YAML；CLI 不自动加载 .env。

| 字段 | 缺省行为 / 校验 |
| --- | --- |
| `defaultModel` | 必填非空字符串；models 中必须有对应的真值条目；这是别名，不是供应商模型 ID |
| `models` | 必填非数组对象；每条 `.model` 必须非空字符串 |
| `models[alias].model` | 实际发送的模型名称；alias 是任意配置键，成员持有 alias |
| `.baseUrl` | 未提供时 `https://api.openai.com/v1`；truthy 值经 URL + HTTP(S) 检查；adapter 追加 `/chat/completions`（若已以此结尾则不追加） |
| `.apiKey` / `.apiKeyEnv` | adapter 优先直接 apiKey，否则读取 apiKeyEnv 指定的环境变量；配置了变量但缺值会报错；可不配置认证以接本地端点 |
| `.headers` | 自定义头；adapter 再设置 content-type，有有效 key 时再设置 Bearer Authorization；不在 loadConfig 做完整头字段 schema 验证 |
| `.inputCostPerMillion` / `.outputCostPerMillion` | 可选、有限非负数；缺省按 0 估价，不是供应商实际账单 |
| `limits` | 值须安全整数，除 maxDeadlockWakeups 可为 0 外均 >=1；未知数值键未显式拒绝 |
| `maxSteps` | 单次 wake 最多模型步骤；正安全整数，默认 20 |
| `maxStalledSteps` | 连续多少步只重复本次 wake 中已出现过的相同调用且结果不变时暂停 wake；正安全整数，默认 3 |
| `requestTimeoutMs` | 单次模型 HTTP 尝试的超时（含读响应体）；正安全整数，默认 300000；超时可重试 |
| `maxRetries` | 瞬时失败的重试次数；非负整数，默认 2，0 关闭 |
| `retryBaseDelayMs` | 指数退避基数（1×、2×、4×…，减去最多 25% 抖动）；正安全整数，默认 1000 |
| `maxRetryDelayMs` | 可接受的最长等待（含服务端 Retry-After）；更长则直接失败；正安全整数，默认 30000 |
| `maxOutputChars` | 工作区文本输出保留字符基数；正安全整数，**库默认 16000，示例显式 12000**；截断提示另计 |
| `commandTimeoutMs` | shell 缺省超时；正安全整数，**库默认 120000，示例显式 30000** |
| `snapshot` | 未提供 noop；truthy 值只能 noop / git-shadow；CLI 参数优先 |
| `promptFile` | 可选自定义初始指令文件；相对**进程 cwd**，不是配置所在目录或 workspace；默认按模块位置读 src/dist/prompts/prime.txt |

Runtime limits 缺省是 `maxMinions:32`、`maxConcurrent:4`、`maxTurns:100`、`maxTokens:250000`、`warnTokens:floor(maxTokens*0.8)`、`maxDeadlockWakeups:1`；limits 中的未知键会被 loadConfig 拒绝。maxMinions 含根与已退役成员，额度不因 retire 回补。maxTurns 在启动 turn 前计数，最后一个允许 turn 可以运行完。warnTokens（0 关闭）首次达到时给初始成员发一次收尾提醒。maxTokens 在 usage 返回/事件后生效：不再启动新 wake、新模型请求或 spawn，正在执行的步骤做完后停止；它不是调用前的费用硬限额，在途请求可能超出。

loadConfig 不是完整 JSON-schema 验证器：除 limits 外不拒绝未知配置键，也不逐项验证 headers、key、promptFile 的类型。部分错误会延后到 adapter、文件读取或 Runtime。空字符串检测主要按源码 truthy/字符串长度，不应将它描述为全面 trim/严格 schema。直接调用库绕过 loadConfig 时，还需遵循各构造器的校验。Adapter 的 URL、环境变量、响应上限和 wire 工具名细节见[模型参考](reference/MODELS.md)。

## 6. 组织与快照能力

[createOrgCapabilities](../src/capabilities/org/index.ts) 返回 **10 个**组织能力；传入 SnapshotAdapter 时再加 `org.snapshot/diff/restore` 共 **13 个**（CLI 在 noop 模式下不传，避免为无效工具支付 schema 开销）。它们均是普通注册工具；schema 的 `additionalProperties:false` 是模型描述，**执行链没有通用 JSON-schema validator**。下面列出 schema 参数（`?` 为可选）；执行函数只做部分显式检查，实际组织约束由 Runtime 继续验证。

`MinionSpec` 的必需字段为 `name/instructions/model/capabilities`；grant 结构为 `{name:string, delegable?:boolean, deferred?:boolean}`（或简写能力名字符串，默认 `delegable:false`）。schema 中可选 `manager:string`、`contacts:string[]`、`start:'now'|'standby'`、`waitFor:string[]`、`initialMessage:string`（`org.spawn`/`org.spawn_team` 另支持 `seedFiles`）。TypeScript spec 另外支持 `metadata`，但 org.spawn/configure 暴露的 JSON schema 没列出它；不要宣称模型 schema 已支持任意 metadata。

| 工具 | 参数 | 结果 / 约束 |
| --- | --- | --- |
| `org.list` | `id?` | 无 id：紧凑名单（id/name/model/status/parentId、能力名、可转授能力名、contacts、截断的 note 与 lastError），不含 instructions/history；有 id：该成员完整 spec（去掉 history）。不做局部联系人可见性过滤 |
| `org.spawn` | `name, instructions, model, capabilities, manager?, contacts?, start?, waitFor?, initialMessage?, seedFiles?` | 紧凑成员视图（不回显 instructions）；预算耗尽后拒绝；操作方须持有 org.spawn，每项子授权须可转授，联系人须存活、受 lifetime 额度限制；默认连向 `manager`（缺省为操作方），支持 `start:"standby"` 0-Token 待命与 `waitFor` 0-Token 等待上游落定后自动唤醒 |
| `org.spawn_team` | `members[], stepBack?` | `{members, steppingBack?}`；单次原子批量建队，批内成员可在 `contacts`/`manager`/`waitFor` 中任意顺序前向互指；`stepBack:true` 建队后立即结束本次唤醒休眠并释放并发槽位 |
| `org.configure` | `targetId, patch`（上述 spec 字段子集） | 紧凑成员视图；自己/后代可管理；授权仍按**操作方**可转授子集校验，即使配置自己也不绕过；contacts 替换全部双向连接，initialMessage 改值不投递 |
| `org.retire` | `targetId` | `{retired:true, inProgress?, undelivered?}`：返回目标正在处理和仍在排队的消息（每条正文截到 2000 字符）以便转派，并记为 dead letter；自己/后代；中断目标、清邮箱/联系人，不递归退役后代；退役根会停止任务 |
| `org.connect` | `leftId, rightId` | `{connected:true}`；两端存活，操作方管理至少一个端点；添加双向关系 |
| `org.send` | `toId, content, yield?` | `{queued:true, recipientStatus, yielding?}`（`waking`/`running`/`queued`）；`yield:true` 立即结束本次唤醒休眠；目标存活且已连通，允许自发消息；不是广播 |
| `org.wait` | `minionIds?` | `{waiting, pending}`；等待指定成员（缺省为所有运行/排队中的直接子成员）全部汇报或结束后一次批量唤醒；失败或系统/用户消息立即唤醒 |
| `org.ask_user` | `question` | `{waitingForUser:true}`；任何持有者都可发起，不限根；记录提问者、暂停并中断活动 turn |
| `org.complete` | `output` | `{delivered:true}`；任何持有者可交付，不限根；结束整个任务并中断活动 turn |
| `org.snapshot` | `label?` | `{id}`；捕获共享工作区；无目标成员参数 |
| `org.diff` | `snapshotId` | `{diff}`；A/M/D 摘要，不是完整 patch |
| `org.restore` | `snapshotId, lesson, targetId?` | `{restored:true,historyReset:true}`；target 默认操作方；先校验非空 id/lesson 和自己/后代关系，再恢复共享文件，再清该目标历史/邮箱并排 lesson |

string 辅助检查要求非空/非空白，但保留原文本。spawn 要求 capabilities 数组；configure 要求 patch 为非数组对象。Runtime 再验证 spec、重复/未知授权、delegable 布尔、存活关系和管理链。普通调用仍须经过 `context.invoke()`，直接拿 RuntimePort 不是自带管理员权限。

**恢复作用域不要混淆：**snapshot 对同一共享工作区生效，targetId 只选择重置谁的会话历史；其他成员的文件不会因此隔离，其他活动写入也不会被恢复过程全局锁住。noop 的 restore 不改文件，但经 org.restore 仍会重置目标历史、发 lesson 和 `snapshot.restored`。git-shadow 的排除项、备份持久化、Git 根判定、非原子边界见[工作区与快照参考](reference/WORKSPACE_SNAPSHOTS.md)。

## 7. 事件、状态与账本

实现见 [FileTelemetry](../src/adapters/telemetry/index.ts)。CLI 构造 `new FileTelemetry(<workspace>/.claw, config.models, observer?)`，并把其 persistState 作为 Runtime 回调。

| 文件 | 写入方式 / 内容 |
| --- | --- |
| `.claw/runs/<runId>/events.jsonl` | 每条 emit 同步 append 一行，带 runId，缺 timestamp 时补 ISO 时间 |
| `.claw/runs/<runId>/state.json` | JSON 先写 state.json.tmp，再 rename 替换；Runtime 串行排持久化；组织、历史、状态、`queuedMessages`（前 100 条预览）、`deadLetters`、`budget` 可读 |
| `.claw/runs/<runId>/summary.json` | `finish()` 写入当前 FileTelemetry 实例的汇总；`summary()` 只返回结构化克隆和当前 elapsedMs |
| `.claw/latest.json` | `{runId, directory}`，指向最近一次 CLI 运行 |

runId 形如 `2026-12-01T12-00-00-000Z-a1b2c3`。每个实例内存计数从零开始，不从旧事件重算计数。CLI 每次运行用新目录，所以不同运行的事件不会混在一起；直接构造 FileTelemetry 并复用同一目录时，仍是追加 events、覆盖 state/summary。

### 当前生产路径发出的事件

| 来源 | type / 关键 data |
| --- | --- |
| Runtime 生命周期 | `runtime.start`；`runtime.complete` 的 output；`runtime.stop` 的 reason；`runtime.deadlock` 的 wakeup；`runtime.persistence_error` 的 error |
| Runtime 组织 | `minion.spawn` 的 parentId；`minion.configure` 的 actorId/fields；`minion.retire` 的 actorId/undelivered/inProgress；`budget.minions`；`budget.warning` 的 used/warnTokens/maxTokens；`budget.tokens` 的 used/maxTokens |
| Runtime 邮箱/用户 | `mailbox.connect` 的 leftId/rightId；`mailbox.send` 的 to/messageId/content/metadata；`user.question` 的 question；`user.resume`；`history.reset` 的 actorId/lesson；`mailbox.dead_letter` 的 messageId/from/reason |
| Runtime turn | `minion.wake` 的 messages/concurrent；`minion.turn` 的 durationMs、Runner 返回 usage；`minion.error` 的 error/handedBack；`minion.sleep` 的 durationMs |
| LlmRunner | `model.complete` 的 durationMs/usage，data.step/toolCount/promptCharacters/toolDescriptionCharacters/requestBytes/attempts；`model.retry` 的 attempt/maxRetries/delayMs/error/status；`model.error` 的 error/aborted；`tool.complete` / `tool.error` 的 name/toolCallId（错误另有 error/aborted）；`tool.skipped` 的 name/toolCallId/arguments（前 1000 字符）；`runner.yield` 的 reason（model_done/aborted/max_steps/stalled/maxTokens）/steps |
| org.restore | `snapshot.restored` 的 snapshotId/targetId；capture/diff 不自动发 snapshot 事件 |

RuntimeEvent 还允许 timestamp/minionId/model 等通用字段；不是每种事件都有每个字段。Runner 的 model.complete 使用**请求时捕获的别名**，避免进行中 configure 把既有 usage 记到新模型。tool.* 是 LlmRunner 的观测；自定义 Runner 直接 invoke 不会自动得到同样工具时长统计。

### LedgerSummary 全字段

| 字段 | 计算规则 / 解读 |
| --- | --- |
| `elapsedMs` | 当前 telemetry 实例开始至读 summary 的墙钟毫秒 |
| `modelMs` / `toolMs` | 匹配的 model / tool 完成或错误事件 durationMs 之和；并发会重叠，不应与墙钟直接相加 |
| `maxConcurrent` | 当前生产路径按 minion.wake 加活跃集合、minion.sleep 移除后的峰值；不是 HTTP 并发数 |
| `turns` | minion.wake 次数；亦兼容 `turn.start/started` 命名，扩展时别双发造成双计 |
| `modelRequests` / `failedModelRequests` | model.complete + model.error 次数（含被中断的请求）/ 其中 model.error 次数。一次 wake 可以有多次请求，成本乘数是请求次数而不是 turn 数 |
| `modelRetries` | model.retry 次数；HTTP 尝试数约等于 modelRequests + modelRetries |
| `requestsByMinion` / `requestsByModel` | 上述请求按成员/模型别名拆分 |
| `requestBytes` | 成功请求的请求体 UTF-8 字节数之和（adapter 实测，含工具 schema） |
| `toolCalls` | 匹配 tool 完成/错误事件次数，含失败尝试，不仅成功动作 |
| `toolsSkipped` | 因 wake 被中断而未执行的工具调用数（tool.skipped） |
| `errors` | type 包含 error 或 failed 就加一；同一失败可被不同层记录，不是去重根因数 |
| `restores` | snapshot.restored 事件次数（原 `retries` 字段改名，HTTP 重试见 modelRetries） |
| `runId` | 构造时传入的 runId（CLI 总会传） |
| `completed` | 收到 runtime.complete（亦兼容 runtime.completed/task.completed）后为 true |
| `usage` | 只累加带 usage 的 `model.*` 事件；字段 inputTokens/outputTokens/totalTokens |
| `byMinion` / `byModel` | 按事件成员/模型别名拆分上述 usage；缺相应键时不会生成对应分组 |
| `promptCharacters` | 累加 event.data.promptCharacters；生产 runner 是每次成功响应对应请求中 message.content 长度之和 |
| `toolDescriptionCharacters` | 累加 data.toolDescriptionCharacters；生产 runner 为每次成功响应对应 capability 定义 JSON.stringify 长度 |
| `estimatedCost` | 每个带模型别名的 usage：`(inputTokens*输入单价 + outputTokens*输出单价)/1000000`；未配置价格按 0 |

model/tool 时长兼容 end/ended/complete/completed/response（tool 为 result）及 error 等后缀；实际生产用 complete/error。完整正则以源码为准。字符指标不含所有 HTTP 编码/工具调用结构，不是分词器结果；价格单位由配置约定，也不含供应商额外计费。

Runtime 自己的总预算与 FileTelemetry 不应混淆：Runtime 先从 model usage 事件计；若本 wake 没发带 usage 的 model 事件，才从 RunnerResult.usage 回退，所以失败前已经成功的模型调用仍占预算且不双算。**自定义 Runner 只返回 usage 会影响 Runtime，但 telemetry Token 仍为 0**，需按约定发 model 事件。Telemetry 回调异常被 Runtime 隔离；persistState 失败则记录 persistence_error、停止并中断，不承诺文件系统故障时账本完整。

事件、history、state 可能包含用户目标、消息、工具结果、文件内容等秘密；忽略 Git 不等于脱敏、加密、访问控制或防篡改。不要上传未经检查的 `.claw`。

## 8. 测试与验收地图

当前 6 个测试文件共 **62 个测试**；测试名是检索精确行为的入口，不代表穷举了所有输入或实际供应商兼容性。

| 文件 / 数量 | 目标与主要边界 |
| --- | --- |
| [runtime.test.ts](../tests/runtime.test.ts) / 13 | 任意名称/别名递归团队；spawn/configure 拒绝未持有/不可转授放大；未连通发送与无关管理拒绝；活动期邮件留待下 turn 且跨成员并发；空闲不轮询/有限死锁；澄清续跑；成员/turn/token 预算；未授权 invoke 与透明状态；历史重置抵挡过期返回；live 配置与失败前 usage；event/aggregate 不双计；contacts 替换和 lifetime 退役额度；请求时别名记账 |
| [recovery.test.ts](../tests/recovery.test.ts) / 6 | 子成员失败保留历史、挂起到新消息、只通知直接上级；抛错 Runner 的消息按序交还、3 次后 dead letter、retire 返还剩余；预算提醒与到限收尾（在途 send 入队、无新 wake/spawn）；ask_user 恢复后提醒被打断成员；retire 运行中成员返还处理中消息；死锁通知附成员名单 |
| [model.test.ts](../tests/model.test.ts) / 10 | 本地假 HTTP 的真实 OpenAIAdapter 往返、tool ID/安全 wire 名和别名路由；坏 JSON/未知工具变反馈；未知 alias 和 HTTP 错误诊断；524 与单次超时重试后成功；401/额度类 429/400/过长 Retry-After 不重试；退避期间中断；preflight；失败返回部分历史；重复调用停滞暂停；yieldRequested 时不发请求 |
| [workspace.test.ts](../tests/workspace.test.ts) / 4 | 真实临时文件精确编辑/区间读取/头尾截断；shell 输出/超时/abort；脏 tracked/staged/untracked 快照保持 HEAD/branch/index；unborn Git、非 Git fallback、noop |
| [composition.test.ts](../tests/composition.test.ts) / 5 | 账本 usage 单计、并发/耗时/价格/字符与文件；紧凑 org 结果与 8/11 个工具；runId 与请求/重试/字节/跳过计数；restore 管理校验在文件变更之前；真实 LlmRunner 澄清取消后 tool 协议完整并续跑 |
| [cli.test.ts](../tests/cli.test.ts) / 2 | before hook 编译 dist 并复制提示词；子进程执行编译 CLI 两次，经本地假 HTTP 调文件工具、最终交付，核对两个独立 run 目录、latest.json、state/events/summary 与 13 个工具；缺凭据变量时退出 1 且不建 .claw |

建议改动后运行 `npm run check && npm run build`，再跑 `npm run demo`；改 CLI 还查 `node dist/cli/index.js --help`。测试会建临时文件/运行 shell/Git，但不需要真实密钥。CLI 测试本身也运行 tsc，不改变“项目 typecheck 只 include src”的事实。

离线实验的 single/dynamic/recursive 使用脚本化 Runner，不使用 LlmRunner 或 OpenAIAdapter。它验证实际调度、授权、文件与组织机制，usage/modelMs/prompt 字符为 0 是正常的。真实模型卡需要用户配置端点/凭据和人工质量验收；当前不能把离线或本地 HTTP 成功写成 live model 通过。详见[实验说明](../experiments/README.md)。

## 9. 按现有边界扩展

### 9.1 添加一个能力

1. 在 `src/capabilities/<name>/index.ts` 返回 `Capability`（或数组），只导入共享类型；用 `execute(args, context)` 访问 workspace/signal/runtime/emit。
2. 为模型写清 JSON schema，也在 execute 中显式校验实际输入。不要假设 schema 自动执行；IO 要有输出/超时/取消边界。
3. 在 CLI 的 capabilities 数组显式装配；目前没有插件自动发现。CLI 会给根全部注册能力，若希望更少授权需改装配策略并测试。
4. 为子成员安排 `{name,delegable}`；只有上游可转授时才能赋予下游，注册不代表全员可用。
5. 在对应 tests 添加成功/坏参数/未授权/取消用例；若发新事件，同时核对账本是否识别。

```typescript
import type { Capability } from '../../core/types/index.js';

export const echoCapability: Capability = {
  name: 'example.echo',
  description: 'Return a short supplied string.',
  parameters: {
    type: 'object', properties: { text: { type: 'string' } },
    required: ['text'], additionalProperties: false,
  },
  async execute(args, context) {
    if (context.signal.aborted) throw new Error('Aborted');
    if (typeof args.text !== 'string' || args.text.length > 1000) {
      throw new Error('text must be a string of at most 1000 characters');
    }
    return { text: args.text };
  },
};
```

示例路径是假定新模块所在位置，不是仓库现有文件。不要在能力内导入 concrete Runtime，也不要绕开 invoke 偷调用未授权动作。

### 9.2 替换 Runner

实现 `Runner.run(context):Promise<RunnerResult>`，构造 Runtime 时替换 runner。context 提供一次唤醒的 messages、history，和 live minion/capabilities、workspace、signal、invoke、emit；Runner 自己不拥有持久组织状态。

- 处理 signal 并将其传给外部调用；不要假设 Runtime 能强制终止不合作的 promise。
- 不直接修改 context.history；复制、扩展并返回新的 history。resetHistory 的 revision 能丢弃旧结果，不代替自定义 Runner 正确清理副作用。
- 自己维持 assistant/tool IDs 完整协议，尤其是问用户/交付后 signal 已中断而同一响应仍有未处理 calls 时。
- 每次真实模型响应发带 usage 的 model.complete，用请求时捕获 alias；返回 aggregate 可保留，但 Runtime 不会重复计。若要复用账本工具时间，按约定发 tool.complete/error。
- 普通返回 text 不交付；通过 `context.invoke('org.complete', {output})` 且持有授权才完成任务。

离线实验是最小自定义 Runner 例子，但没有生产 LLM 的历史/协议/usage 逻辑，不能直接当完整模型 Runner 模板。生产行为参考 [LlmRunner](../src/runners/llm-loop/index.ts) 与[模型参考](reference/MODELS.md)。

### 9.3 添加模型供应商 / 快照 / 遥测

- **模型：**实现 `ModelAdapter.complete(ModelRequest):Promise<ModelResponse>`，输入是内部别名、ChatMessage、CapabilityDefinition、可选 signal；输出必须是 assistant 消息和完整 Usage。供应商格式/工具名转换留在 adapter，signal/响应大小/错误诊断也由实现负责。把新 adapter 传给 LlmRunner；不要为多模型引入固定角色档位。
- **快照：**实现 `SnapshotAdapter.capture/diff/restore` 后传给 createOrgCapabilities。该接口本身不负责 history，org.restore 完成文件恢复后才调用 Runtime.resetHistory。说明真实恢复范围、排除项、持久化与外部副作用边界，并测试恢复前的权限校验。
- **遥测：**实现 `Telemetry.emit(event)` 可换日志接收器；`persistState` 是 RuntimeOptions 的独立可选回调，不是 Telemetry 接口方法。不要把异步持久化失败误认为普通遥测可忽略错误。

## 10. 已知限制与证据边界

- Stage 4 外部 Agent CLI / MCP / Web UI 未实现；没有远程调度、持久化任务重载、多租户或完整插件系统。
- 当前只提供非流式 Chat Completions 兼容适配器，没有流式输出、上下文压缩/精确 Token 预估；重试只覆盖单次请求边界，没有跨别名自动故障转移（换模型由上级成员通过 org.configure 决定）；取消依赖 AbortSignal。兼容性以端点实际行为为准。
- 失败挂起、dead letter、排队消息都只在内存与 state.json 中可见，没有持久 outbox，也不能从 state 重启恢复。
- 所有成员共享一个目录，没有事务/单文件写锁/OS 沙箱；prime 提示的单写者是一种协作约定。Shell 可触及宿主机，网络/进程/外部副作用不被快照撤销。
- 退役不递归清理后代，运行状态不支持重启恢复；不响应中断的 Runner/工具可能让等待结束变慢或挂起。
- git-shadow 依赖可读写权限，恢复非原子、无全局暂停、排除项不按任意 .gitignore 解释；可能写入 Git object 库但不普通 commit，备份不自动 GC，重要工作区先做独立备份。
- 输出截断保留数与最终含提示文本长度不同；文件编辑上限 16 MiB，大文件要用范围/外部工具。diff 是摘要而非 patch。
- 账本无秘密脱敏/加密/防篡改；计数不等价供应商账单。自定义组件若不发标准事件，部分指标为空或低估。
- 已有自动测试与离线/本地假 HTTP 证据；没有凭据支撑的真实模型质量、组织自发性、速度或成本优势结论。更大团队不保证更快更省。

## 11. 文档维护清单

每次功能变更，按实际 diff 同步，不重写原始设计历史：

- [ ] 新增/删除源码、配置、脚本、提示词、实验或测试文件：更新本手册文件地图与测试计数。
- [ ] 改类型/导出/依赖关系：同步对应 reference 与实现契约；示例能按当前模块路径导入。
- [ ] 改默认值：同时检查库缺省、CLI fallback、配置模板的**显式值**，不要把三者混成一个默认。
- [ ] 改参数或校验：更新 CLI/config/org 表，明确 schema 描述与实际运行时校验的差异。
- [ ] 改事件/usage：检查 Runtime 预算与 FileTelemetry 两套计数，更新字段、错误/中断与成本语义。
- [ ] 改文件/Shell/快照：更新范围/排除/非原子/取消限制，不把 best-effort 写成强保证。
- [ ] 运行 check/build；相关场景运行 demo 或模块测试。记录“真服务商/本地 HTTP/脚本化”证据类别，不补写未执行通过。
- [ ] 检查仓库相对链接和锚点，保持 README → docs/README → 本手册 → 参考的阅读路径可达。

[返回文档导航](README.md) · [核心参考](reference/CORE.md) · [模型参考](reference/MODELS.md) · [工作区与快照](reference/WORKSPACE_SNAPSHOTS.md)
