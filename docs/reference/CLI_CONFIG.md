# CLI、构建分发与配置参考

本文以当前源码（`v0.1.0`）为准，说明安装构建脚本、CLI 子命令/参数/退出码，以及 `~/.clawminions` + `.clawminions` 双层配置中心和单文件 `--config` 模式。实现入口：[`src/cli/index.ts`](../../src/cli/index.ts)、[`src/cli/config.ts`](../../src/cli/config.ts)、[`src/cli/home.ts`](../../src/cli/home.ts)。

---

## 1. 安装、构建与 npm Scripts

```powershell
npm ci
npm run check
npm run build
npm run demo
node dist/cli/index.js --help

Copy-Item claw.config.example.json claw.config.local.json
# 修改真实模型名、端点并在顶层 apiKey 填入密钥（CI 场景可改用 apiKeyEnv 读取环境变量）。
npm start -- --config claw.config.local.json --workspace . "你的目标"
```

| script | 精确行为 |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json`；检查 `src/`，不包含 `tests/` 与 `experiments/` |
| `npm test` | `tsx --test tests/*.test.ts`；测试由 `tsx` 执行，不经项目 `tsc` include |
| `npm run check` | `typecheck` 成功后运行 `test` |
| `npm run build` | 清空 `dist/` 后由 `tsc` 生成 JS/声明/map，复制 `src/prompts`，并由 `esbuild` 生成单文件 `dist/bundle/clawminions.mjs` |
| `npm run build:release` | 执行 `build` 并打包免安装发行目录与压缩包 `release/clawminions-v<ver>-<platform>-<arch>.zip/.tar.gz` |
| `npm run dist` | 一键自动编译流水线（`scripts/dist.mjs` / Windows `scripts/build.ps1`）：顺序执行检查、编译打包、独立发行目录与压缩包、CLI 冒烟验证并生成 `SHA256SUMS.txt`；支持 `--skip-check` / `--skip-smoke` / `--no-archive` / `--compiler=bun\|node` / `--out=<dir>` / `--install` |
| `npm run dist:install` | 执行 `npm run dist -- --install`，编译验证后同步安装至 `~/.clawminions/bin` |
| `npm start -- ...` | `tsx` 执行 `src/cli/index.ts`，开发模式无需先 `build` |
| `npm run demo -- [path]` | `tsx` 执行离线实验；可传一个输出目录位置参数 |

编译后入口为 `node dist/cli/index.js ...` 或单文件 `node dist/bundle/clawminions.mjs ...`；可通过 `pwsh ./scripts/install.ps1`（或 `./scripts/install.sh` / `npm install -g .`）全局安装 `clawminions` 命令。

---

## 2. CLI 子命令、参数与退出码

支持四种子命令模式：

- **主运行**（交互式 TTY 下省略 `"goal"` 即进入待命会话）：`clawminions [options] [--] ["goal"]`
- **断点续跑**：`clawminions resume [runDir|state.json|latest] [options] [--] ["answer or follow-up"]`
- **终端观察 / 演示**：`clawminions watch [runDir|latest|mock] [--workspace path] [--skin reef|pink|yellow|green|path] [--avatar preset] [--dashboard] [--ascii|--unicode] [--no-bell] [--speed N] [--dump view]`
- **轨迹诊断**：`clawminions trace [runDir|latest] [--workspace path] [--html report.html]`

| 参数 | 默认 / 语义 |
| --- | --- |
| `--help` / `-h` | 出现在 `--` 前任何位置即打印帮助并返回 0，不读取配置、不访问模型 |
| `--version` / `-v` | 出现在 `--` 前任何位置即打印版本号并返回 0 |
| `--model profile` | 指定使用 `~/.clawminions/models` 或 `<workspace>/.clawminions/models` 下的 `<profile>.json` 模型组 |
| `--config path` | 显式指定单个 JSON 配置文件（相对**进程 cwd**）；传入时跳过 `~/.clawminions` 目录自动扫描，保持确定性单文件行为 |
| `--workspace path` | 进程 cwd；相对路径用 `resolve` 变绝对路径，作为共享文件目录 |
| `--snapshot noop\|git-shadow\|<plugin-mode>` | 覆盖 `limits.json` / `config.snapshot`；缺省 `noop`（支持插件注册的自定义快照模式） |
| `--max-tokens N` | 覆盖 `limits.maxTokens`（`0` 表示不限制；`> 0` 时按 80% 重算 `warnTokens`；`resume` 模式下也会传递为续跑预算上限） |
| `--skin theme\|path` | 覆盖 TUI 主题（`reef` \| `pink` \| `yellow` \| `green` 或主题别名）或加载自定义皮肤 JSON 文件（`resolveSkin` 默认 `reef`） |
| `--avatar preset` | 覆盖 TUI 头像预设（`kaomoji` \| `claw` \| `minimal` \| `none`，默认 `kaomoji`） |
| `--dashboard` | 使用全屏四面板看板（`layout: 'dashboard'`）替代默认的 `inline` 对话流 |
| `--ascii` / `--unicode` | 强制指定 TUI 字符集（缺省自动检测：Windows 无 `WT_SESSION`/`TERM_PROGRAM`/`VSCODE_PID` 时用 `ascii`，否则 `unicode`） |
| `--no-bell` | 禁用进入 `waiting` 澄清态时的终端响铃（`\x07`） |
| `--speed N` | 仅 `watch mock` 模式：回放倍速（`Math.max(0.1, Number(value) || 1)`） |
| `--dump inline\|chat\|tree\|stats\|diff\|receipt` | 仅 `watch` 模式：跑完数据流后向 stdout 打印单次静态渲染并退出 0 |
| `--plugin path` | 可重复指定；动态加载扩展插件模块（在自动扫描插件与 `config.plugins` 之后按顺序执行） |
| `--log path` | 额外将带时间戳的可读事件日志写入指定路径（默认始终写入 `.claw/runs/<runId>/run.log`） |
| `--html path` | 仅 `trace` 模式：输出离线单文件 HTML 并发泳道与甘特报告 |
| `--plain` | 即使处于交互式 TTY 且已注册 TUI 宿主，也强制禁用 TUI，保持纯文本静默输出（亦支持 `--plain=true\|false\|1\|0`） |
| `--verbose` | 显式将实时事件流镜像输出到 stderr 并禁用 TUI（亦支持 `--verbose=true\|false\|1\|0`） |
| 其他非选项参数 | 主运行用空格连接为 goal；`resume` 首项为 `<runDir\|state.json\|latest>`，其余连接为答复或新一轮目标；`watch`/`trace` 首项为可选目标 |

支持 `--opt value` 与 `--opt=value` 两种写法，以及 `--` 结束选项解析（`--` 之后的 `--help` / `--verbose` 等均原样进入目标文本）；选项缺值报错，未知 `--*` 报错。非交互或 `--plain`/`--verbose` 下主运行无目标时打印帮助并返回 1；交互式 TTY 下无目标进入待命 TUI（未启动运行直接退出返回 0）。

| 退出码 | 实际路径 |
| --- | --- |
| `0` | help、`trace` 完成、`watch` 完成，或 Runtime 返回 `completed` |
| `1` | 无目标、`resume` 缺目标、非法选项，或顶层抛错（配置/JSON/启动等）；可执行入口向 stderr 打印 `ClawMinions: ...` |
| `2` | Runtime `stopped`（预算、死锁、失败、中断或未完成时提前退出 TUI），或非 TTY 下 `waiting` |

`SIGINT` 与 `SIGTERM` 均调 `runtime.stop('Interrupted by user')`，属于合作式停止而非强杀。非交互澄清会提示续跑命令（`clawminions resume "<stateDirectory>" "<answer>"`）并退出 2；跨进程可通过 `clawminions resume` 恢复 `waiting` 澄清、`stopped` 提预算续跑或 `completed` 多轮续写。

---

## 3. 配置体系：双层目录中心、单文件模式与真实默认值

支持两种配置入口（类型与解析见 [`src/cli/config.ts`](../../src/cli/config.ts)、[`src/cli/home.ts`](../../src/cli/home.ts)、[`ModelConfig`](../../src/core/types/index.ts)）：

1. **默认双层目录模式（未传 `--config`）**：自动扫描全局 `~/.clawminions/`（可用 `CLAWMINIONS_DIR` 覆盖）与项目 `<workspace>/.clawminions/`（同名项项目覆盖全局）；所有用户配置文件（`models/*.json(c)`、`limits.json`、`compact.json`、`settings.json`、`mcp/*.json(c)`、`ui.json` 与 `--config` 单文件）均支持 **JSONC**（`//` 单行注释、`/* */` 块注释与尾逗号）：
   - `models/*.json` / `models/*.jsonc`：每份文件代表一套模型组，支持**文件全局默认 + 模型局部覆盖**（顶层可声明 `model`/`protocol`/`baseUrl`/`apiKey`/`apiKeyEnv`/`headers`/`contextWindowTokens`/`maxTokens`/`stream`/`thinkingLevel`/`thinkingField`/`requestOptions` 与单价字段，下方 `models.<alias>` 未写则自动继承全局、局部声明则优先覆盖，`headers` 与 `requestOptions` 按 key 合并；单别名时 `defaultModel` 可省略；首次初始化生成的 `example.json` 自带逐项中文注释与多提供商混搭示例）；
   - `limits.json`：独立共享的预算与运行上限（`limits`、`maxSteps`、超时/重试、`snapshot` 等，亦支持顶层扁平书写 `maxTokens` 等字段）；
   - `compact.json`：全局自动生成，项目逐字段覆盖。默认 `{"enabled":true,"thresholdPercent":90,"maxRequests":0}`。窗口和请求次数任一达到阈值即可尝试压缩，0 关闭次数触发。目录模式下执行 `/reload` 或通过 `CliRuntimeBridge.updateCompactConfig`（桌面端底栏「压缩」/ `/compact`）写入后，会同步调用 `LlmRunner.setCompactConfig` 热更新，从成员下一次唤醒起生效；显式 `--config` 仅读取顶层 `compact` 对象。详见 [Compact](../design/COMPACT.md)。
   - `settings.json`：持久化 `activeModelProfile`、`disabledPlugins`、`disabledMcp`、`disabledSkills`、`promptFile`；
   - `plugins/`：扫描单文件 `*.{mjs,js,cjs,ts}` 或含 `package.json`/`index.*`/`plugin.*` 的一级子目录；
   - `mcp/`：扫描 `mcp.json` 与 `mcp/*.json`（兼容单服务对象或 `{ mcpServers }`，支持 `${ENV}` 插值）；
   - `skills/`：扫描 `skills/<name>/SKILL.md`（或 `<name>.md`），提取 YAML frontmatter 的 `name` 与必填 `description`（通过 `skill` 能力按需加载）。
   - 首次运行若 `models/` 为空且存在旧版 `claw.config.local.json`，自动无损迁移至 `models/default.json` 与 `limits.json`。
2. **显式单文件模式（传入 `--config <path>`）**：仅读取指定 JSON 文件（见 [claw.config.example.json](../../claw.config.example.json)），不扫描 `~/.clawminions/`，用于独立黑盒回归与脚本化确定性运行。

### 字段校验与默认值

| 字段 | 缺省行为 / 校验 |
| --- | --- |
| `defaultModel` | 必填非空字符串；`models` 中必须有对应的真值条目；这是别名，不是供应商模型 ID |
| `models` | 必填非数组对象；每条 `.model` 必须非空字符串；未知模型字段被 `loadConfig` 拒绝 |
| `models[alias].model` | 实际发送的模型名称；`alias` 是任意配置键（如 `planner`/`manager`/`worker`），成员仅持有 alias |
| `.protocol` | 可选字符串，默认 `'openai-chat'`；支持 `'openai-chat'`（`openaichat`/`openai-completions`）、`'openai-responses'`（`openairesponses`/`responses`）、`'anthropic-messages'`（`anthropicmessages`/`anthropic`）、`'google-gemini'`（`googlegemini`/`google-generative-ai`/`gemini`），同一 `models` 对象内可按别名混搭不同协议；未知协议名报错 |
| `.description` | 可选字符串；由 CLI `buildModelHints` 结合价格倍率格式化为路由提示，仅展示给持有委派权的成员 |
| `.baseUrl` | 省略时按 `.protocol` 取默认官方基址（OpenAI `https://api.openai.com/v1`、Anthropic `https://api.anthropic.com/v1`、Gemini `https://generativelanguage.googleapis.com/v1beta`）；显式提供时经 URL + HTTP(S) 检查并按协议自动补全端点路径（`/chat/completions`、`/responses`、`/v1/messages`、`/models/<id>:streamGenerateContent?alt=sse`） |
| `.apiKey` / `.apiKeyEnv` | 支持在 profile/配置顶层声明共享凭据（与 `.baseUrl`/`.protocol`/`.headers` 一同继承给各别名），单别名显式声明任一凭据字段即覆盖父级；adapter 优先非空 `apiKey`（本地明文 Key 不进入 `process.env`），为空或省略时回退读取 `apiKeyEnv` 环境变量（适合 CI 与共享仓库）；配置了变量但缺值会报错；均可不配置以接本地端点 |
| `.headers` | 自定义字符串键值头（支持顶层全局声明 + 单模型局部按 key 合并覆盖）；adapter 仅在未自定义时补齐 `content-type`、`accept` 与默认鉴权头（`Bearer`、`x-api-key` + `anthropic-version`、`x-goog-api-key`），用户显式指定的同名头始终优先 |
| `.stream` | 可选布尔，默认 `true`（SSE 流式请求）；传 `false` 走非流式 JSON |
| `.maxTokens` | 可选正安全整数；映射为各协议单次最大输出上限（`max_tokens` / `max_output_tokens` / `generationConfig.maxOutputTokens`；`anthropic-messages` 省略时默认 `8192`） |
| `.thinkingLevel` / `.thinkingField` | 可选非空字符串；底层思考等级统一绑定在模型别名配置中（Agent 侧不感知或选择 `thinkingLevel`）。非空且不为 `"none"` 时按协议默认结构（`reasoning_effort`、`reasoning.effort`、`thinking`、`thinkingConfig`）或显式 `thinkingField` 发送 |
| `.requestOptions` | 可选 JSON 对象；provider 专有请求字段原样透传合并到对应协议请求体 |
| `.inputCostPerMillion` / `.cachedInputCostPerMillion` / `.cacheWriteCostPerMillion` / `.outputCostPerMillion` | 可选、有限非负数；**默认模板均不预设价格**，由用户在 `models` 配置文件中按需填写。同时配置 `inputCostPerMillion` 与 `outputCostPerMillion` 后启用费用估算；配置 `cachedInputCostPerMillion` 后按云端返回的 `cachedInputTokens` 计算缓存命中折扣与节省额（可选 `cacheWriteCostPerMillion` 用于云端缓存创建计价，省略回退 `inputCostPerMillion`）。未设置时账本 `estimatedCost` 为 `null`，紧凑栏显示 `-`，TUI 统计面板显示 `未设置` |
| `limits` | 值须安全整数，`maxConcurrent >= 1`，其余 `maxMinions`/`maxTurns`/`maxTokens`/`warnTokens`/`maxDeadlockWakeups` 均可为 `0`（不限制 / 关闭）；未知键会被 `loadConfig` 拒绝 |
| `maxSteps` | 单次 wake 最多模型步骤；非负安全整数，默认 `0`（不限制；设为正整数时在末两步自动附收尾提示） |
| `maxStalledSteps` | 连续多少步只重复本次 wake 中已出现过的相同调用且结果不变（或语义连续全报错步数达上限）时暂停 wake；非负安全整数，默认 `3`（`0` 关闭） |
| `requestTimeoutMs` / `streamIdleTimeoutMs` | 单次模型 HTTP 尝试总超时（默认 `300000`）与 SSE 分片空闲假死超时（默认 `90000`）；均为正安全整数，超时可重试 |
| `maxRetries` | 瞬时失败的重试次数；非负整数，默认 `2`，`0` 关闭 |
| `retryBaseDelayMs` | 指数退避基数（`1×`、`2×`、`4×`…，减去最多 25% 抖动）；正安全整数，默认 `1000` |
| `maxRetryDelayMs` | 可接受的最长等待（含服务端 `Retry-After`）；更长则直接失败；正安全整数，默认 `30000` |
| `maxOutputChars` | 工作区文本输出保留字符基数；正安全整数，默认 `16000`；截断提示另计 |
| `commandTimeoutMs` | shell 与验收门禁命令缺省超时；正安全整数，默认 `120000` |
| `snapshot` / `snapshotMaxCount` / `snapshotExclude` | `snapshot` 默认 `noop`（可选 `git-shadow`，CLI 参数优先）；`snapshotMaxCount` 控制保留快照目录数（默认 `20`，`0` 关闭自动 GC）；`snapshotExclude` 追加排除路径段名 |
| `promptFile` | 可选自定义初始指令文件（非空字符串）；相对**进程 cwd**，不是配置所在目录或 workspace；默认按模块位置读 `src/dist/prompts/prime.txt` |
| `mcpServers` | 可选对象；按服务键配置 `stdio`（`command`/`args?`/`env?`/`cwd?`）或 HTTP（`url`/`headers?`）MCP 服务端，默认作为 `deferred: true` 能力包挂载 |
| `plugins` | 可选非空字符串数组；在单文件配置模式下按顺序显式加载自定义 `ClawPlugin` 模块（相对/绝对路径或包名；默认双层目录模式则自动扫描 `plugins/`） |
| `ui` | 可选非数组 JSON 对象；`loadConfig` 原样透传给 `bridge.uiConfig`，由内置 TUI 按 `UserSkinConfig` 解析（`resolveSkin` 默认 `theme:'reef'`、`language:'zh'`、`style:'ship'`、`layout:'inline'`、`avatar:'kaomoji'`；`claw.config.example.json` 示例显式为 `"theme":"pink"`） |

Runtime `limits` 与首次生成的 `~/.clawminions/limits.json` 缺省均为 `maxMinions: 0`、`maxConcurrent: 4`、`maxTurns: 0`、`maxTokens: 0`、`warnTokens: 0`、`maxDeadlockWakeups: 1`、`maxSteps: 0`（规模与成本上限默认不限制，显式设为正整数时启用配额与 80% `warnTokens` 预警）。`loadConfig` 会拒绝顶层、`models[alias]`、`limits` 与 `mcpServers[name]` 中的未知配置键，防止拼写错误静默失效。

预算消耗将服务商命中的 KV 缓存（`cachedInputTokens`）按 `0.2x` 权重折算（未缓存输入与输出按 `1.0x` 计，账本 `usage.totalTokens` 保持原始精确统计）。`maxTokens` 在 `usage` 返回/事件后生效：不再启动新 wake、新模型请求或 spawn，正在执行的步骤做完后停止，超出量以在途请求为限。

每次运行会在工作区 `.claw/runs/<runId>/` 下保存状态；`listRecentRuns` 并发扫描近期运行列表并对超大 `state.json`（> 256 KiB）仅读取前 8 KiB 头部元数据，供 `/resume` 与桌面端多会话切换快速加载。直接调用库绕过 `loadConfig` 时，仍由各模块构造器校验所需边界。Adapter 的 URL、环境变量、响应上限和 wire 工具名细节见 [模型参考](MODELS.md)。
