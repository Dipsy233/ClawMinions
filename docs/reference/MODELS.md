# 模型适配与 LLM 执行器开发参考

本文以当前实现为准，不把设计目标视为已经实现的行为。模型调用、工具执行与调度分层：适配器只处理一次模型请求；执行器处理一次被唤醒后的工具循环；Runtime 管理组织、信箱、历史提交、预算和休眠。

## 1. 源码与公开边界

| 文件 | 职责与导出 |
| --- | --- |
| [src/adapters/llm/index.ts](../../src/adapters/llm/index.ts) | `OpenAIAdapter`（别名 `MultiProtocolAdapter`）`implements ModelAdapter`、`ModelRequestError`、`SUPPORTED_MODEL_PROTOCOLS`、`normalizeModelProtocol`、`resolveProtocolEndpoint`、`redactSecrets`；原生 `fetch` 传输、指数退避重试、分片空闲超时与凭据掩码，按模型别名 `protocol` 分发协议 |
| [src/adapters/llm/protocols.ts](../../src/adapters/llm/protocols.ts) | 零第三方依赖四大原生协议编解码与 SSE 流式解析：`openai-chat`（默认）、`openai-responses`、`anthropic-messages`、`google-gemini`（含云端 KV 缓存计费指标归一化、跨步签名/加密推理重放、多模态 `contentParts` 与截断 `length` 自愈分类） |
| [src/runners/llm-loop/index.ts](../../src/runners/llm-loop/index.ts) | `LlmRunner implements Runner`；单次 wake 的有界工具循环 |
| [src/core/types/index.ts](../../src/core/types/index.ts) | 模型、协议（`ModelProtocol`）、消息、用量、执行器边界类型；无 provider SDK 依赖 |
| [src/core/runtime/index.ts](../../src/core/runtime/index.ts) | 提供动态上下文、实际能力调用、usage 预算、取消与历史 revision 提交 |
| [src/adapters/telemetry/index.ts](../../src/adapters/telemetry/index.ts) | 消费模型/工具事件并生成账本；模型价目用于费用估算 |
| [src/cli/config.ts](../../src/cli/config.ts) | CLI 配置读取与模型协议/参数校验，不属于 adapter 构造函数 |

精确签名：

```ts
new OpenAIAdapter(models: Record<string, ModelConfig>, options?: OpenAIAdapterOptions)
// MultiProtocolAdapter === OpenAIAdapter
normalizeModelProtocol(raw?: string): ModelProtocol
resolveProtocolEndpoint(protocol: ModelProtocol, baseUrl?: string, model?: string, useStream?: boolean): URL
adapter.complete(request: ModelRequest): Promise<ModelResponse>
adapter.preflight(aliases?: string[]): string[]
adapter.setModels(models: Record<string, ModelConfig>, options?: OpenAIAdapterOptions): void
new LlmRunner(adapter: ModelAdapter, options?: LlmRunnerOptions)
runner.run(context: RunnerContext): Promise<RunnerResult>
runner.setCompactConfig(config: CompactConfig): void
```

关键类型（完整声明以类型文件为准）：

```ts
type ModelProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-gemini';

interface ModelConfig {
  model: string;
  protocol?: string;             // 默认 'openai-chat'；兼容紧凑与连字符写法（见 2.2）
  description?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  inputCostPerMillion?: number;
  cachedInputCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
  headers?: Record<string, string>;
  stream?: boolean;
  contextWindowTokens?: number;  // 模型最大输入上下文窗口（用于自适应历史折叠参考）
  maxTokens?: number;            // 单次请求最大输出 Token（anthropic-messages 省略时默认 8192）
  thinkingLevel?: string;
  thinkingField?: string;
  requestOptions?: Record<string, unknown>;
}
interface OpenAIAdapterOptions {
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
}
interface ModelStreamDelta {
  kind: 'thinking' | 'text';
  text: string;
}
interface ModelRequest {
  model: string;                 // 用户配置的模型别名，不是 provider 的模型 ID
  messages: ChatMessage[];
  capabilities: CapabilityDefinition[];
  signal?: AbortSignal;
  onRetry?(info: ModelRetryInfo): void;
  onDelta?(delta: ModelStreamDelta): void;
}
interface ModelResponse { message: ChatMessage; usage: Usage; attempts?: number; requestBytes?: number; ttftMs?: number }
interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
}
interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  thoughtSignature?: string;     // Gemini thinking 工具调用跨步重放签名
}
type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };
interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  contentParts?: ChatContentPart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  reasoningContent?: string;
  providerData?: Record<string, unknown>; // 按协议标记的本轮跨步元数据（Anthropic thinking signature / Responses reasoning item / Gemini thoughtParts）
}
interface LlmRunnerOptions { compact?: CompactConfig; maxSteps?: number; maxStalledSteps?: number; maxConsecutiveErrorSteps?: number; maxReadConcurrency?: number }
interface RunnerResult { compact?: CompactState | null; text?: string; history?: ChatMessage[]; usage?: Usage; error?: string; yieldReason?: string }
```

`RunnerContext` 提供 `minion`、本次 `messages`、既有 `history`、当前 `capabilities`、`workspace`、必需的 `signal`、`invoke(name,args)`、`emit(event)`，以及可选的 `yieldRequested`、`drainMessages`、`checkpoint`、`teamSummary`、`awaitedBy`、`capacityStatus`、`budgetStatus`、`availableModels`、`modelHints`、`deferredBundles`、`availableSkills`、`acceptanceGate`、`initialAcceptanceGate`、`workspaceOverview`。工具定义为 `{name, description, parameters, readOnly?, bundle?}`。`parameters` 是传给 provider 的 schema，并非执行器通用 schema 验证器。

## 2. OpenAIAdapter 配置解析

### 2.1 别名、复制与凭据

- 别名可以任意命名，不预设 strong/cheap 或角色档位。`request.model` 必须是配置表的**自有属性**；否则抛出 `Unknown model alias`。
- 构造时复制配置表、各模型配置及 `headers`，修改调用方原对象不会更新这个 adapter；环境变量则每次请求重新读取。
- `config.model` 在调用时须为非空白字符串，作为请求体 `model` 原样发送（不做 trim 后替换）。
- key 解析是 `config.apiKey || (config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined)`（未配置环境变量名时不读环境变量）。若设置了 `apiKeyEnv` 而解析结果为假值，抛出 `Missing model credential environment variable: <name>`；已有非空显式 `apiKey` 可满足此检查，显式空字符串 `""` 会回退到 `apiKeyEnv`（与 `preflight` 行为一致）。
- 未设置 `apiKeyEnv` 且没有 key 时可以无认证请求本地/兼容网关服务；不会默认读取 `OPENAI_API_KEY`，必须配置环境变量名或直接填写 `apiKey`。
- 先创建 `Headers(config.headers)`，再仅在未自定义时按别名 `protocol` 补齐 `content-type: application/json`、`accept` 与默认鉴权头（用户在 `config.headers` 中显式指定的同名头始终优先）：
  - `openai-chat` / `openai-responses`：`authorization: Bearer <key>`；
  - `anthropic-messages`：`anthropic-version: 2023-06-01`，普通密钥发 `x-api-key: <key>`（`sk-ant-oat*` OAuth 令牌自动发 `authorization: Bearer <key>`）；
  - `google-gemini`：`x-goog-api-key: <key>`。
- `inputCostPerMillion` / `cachedInputCostPerMillion` / `cacheWriteCostPerMillion` / `outputCostPerMillion` 不影响 HTTP 请求或路由，默认不预设任何价格；仅当用户在 `models` 配置中设置后，才由 telemetry 与 TUI 计算费用（未设置时在状态栏/行尾显示 `-`，在统计面板显示 `未设置`）。adapter 自身不校验价目；CLI loader 会检查有限且非负。
- `preflight(aliases?)` 对给定（缺省为全部）别名做静态检查，返回问题字符串数组：provider model 为空、`protocol` 不受支持、`baseUrl` 非法、配置了 `apiKeyEnv` 但既无显式 `apiKey` 又无该环境变量。**不发网络请求**，所以不能证明密钥有效。CLI 在建运行目录前调用它，有问题即退出。请求时的凭据检查仍保留，供直接使用库的调用方。

### 2.2 多协议路由（`protocol`）与 URL 规则

同一套 `models/*.json`（或 `--config` JSON）中的不同别名可各自指定不同的 `protocol`，支持跨协议混编团队（例如 `planner` 走 `anthropicmessages`、`manager` 走 `openairesponses`、`worker` 走 `openaichat` 或 `gemini`）。协议名忽略大小写、连字符与下划线，省略时默认 `openai-chat`：

| 规范协议名 | 兼容写法（`protocol`） | 默认 `baseUrl` | URL 补全规则 |
| --- | --- | --- | --- |
| `openai-chat` | `openaichat`、`openai-chat`、`openai-completions`、`chat-completions` | `https://api.openai.com/v1` | 去末尾 `/` 后，若不以 `/chat/completions` 结尾则追加 `/chat/completions`（`api.openai.com` 根路径自动补 `/v1/chat/completions`） |
| `openai-responses` | `openairesponses`、`openai-responses`、`responses` | `https://api.openai.com/v1` | 去末尾 `/` 后，若不以 `/responses` 结尾则追加 `/responses`（`api.openai.com` 根路径自动补 `/v1/responses`） |
| `anthropic-messages` | `anthropicmessages`、`anthropic-messages`、`anthropic` | `https://api.anthropic.com/v1` | 去末尾 `/` 后，已以 `/messages` 结尾则保留；以 `/v1` 结尾则追加 `/messages`；否则追加 `/v1/messages`（兼容 `https://api.anthropic.com` 与 `/api/anthropic` 代理网关，避免双 `/v1`） |
| `google-gemini` | `googlegemini`、`google-gemini`、`google-generative-ai`、`gemini`、`google` | `https://generativelanguage.googleapis.com/v1beta` | 自动剥离 `model` 前导 `models/`；追加 `/models/<model>:streamGenerateContent?alt=sse`（`stream: false` 时为 `:generateContent`） |

多协议混编配置示例（`~/.clawminions/models/mixed.json`）：

```json
{
  "name": "Multi-Protocol Team",
  "defaultModel": "planner",
  "models": {
    "planner": {
      "model": "claude-sonnet-4-5",
      "protocol": "anthropicmessages",
      "baseUrl": "https://api.anthropic.com",
      "apiKeyEnv": "ANTHROPIC_API_KEY",
      "thinkingLevel": "medium",
      "maxTokens": 8192,
      "inputCostPerMillion": 3,
      "cachedInputCostPerMillion": 0.3,
      "cacheWriteCostPerMillion": 3.75,
      "outputCostPerMillion": 15
    },
    "manager": {
      "model": "gpt-5-mini",
      "protocol": "openairesponses",
      "baseUrl": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "thinkingLevel": "medium",
      "maxTokens": 4096
    },
    "scout": {
      "model": "gemini-2.5-flash",
      "protocol": "gemini",
      "apiKeyEnv": "GEMINI_API_KEY",
      "thinkingLevel": "low"
    },
    "worker": {
      "model": "deepseek-chat",
      "protocol": "openaichat",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKeyEnv": "DEEPSEEK_API_KEY"
    }
  }
}
```

### 2.3 各协议请求体、思考参数与 wire 工具名

发送 `POST`，默认启用 SSE 流式（`stream` 默认为 `true`；传 `stream: false` 走非流式 JSON，若响应仍为 `text/event-stream` 或以 `event:`/`data:` 开头亦可自动重组 SSE），四种协议均在收到文本与推理分片时触发可选 `request.onDelta({ kind, text })`。`requestOptions` 中的 provider 专有字段会原样合并到请求体：

- **`openai-chat`**：发送 `{model, messages, stream}`（流式附 `stream_options: { include_usage: true }`，配置 `maxTokens` 且未指定 `max_tokens`/`max_completion_tokens` 时设 `max_tokens`）；工具格式为 `[{type:'function', function:{name, description, parameters}}]` + `tool_choice:'auto'`；`thinkingLevel` 默认写入 `thinkingField ?? 'reasoning_effort'`；本轮 assistant `reasoningContent` 以 `reasoning_content` 回传。
- **`openai-responses`**：发送 `{model, input, stream, store: false}`（可通过 `requestOptions.store` 覆盖；`maxTokens` 映射为 `max_output_tokens`）；工具采用扁平声明 `[{type:'function', name, description, parameters, strict: false}]`（显式设 `strict: false` 以避免 Responses 端点默认启用严格模式强制填充全部可选字段）；工具调用/结果映射为 `function_call` 与 `function_call_output`；`thinkingLevel` 默认映射为 `reasoning: { effort: thinkingLevel, summary: 'auto' }`（配置 `thinkingField` 时按指定字段名写入），并在同一轮工具步内重放带 `encrypted_content`/`summary` 的 `reasoning` 项。
- **`anthropic-messages`**：发送 `{model, max_tokens, system?, messages, tools?, stream}`（`max_tokens` 默认 `maxTokens ?? 8192`）；前导 `system` 提取为顶层 `system` 数组，连续多条 `role: 'tool'` 结果自动合并进单条 `role: 'user'` 的 `tool_result` 数组以满足 Anthropic 严格交替角色要求；默认在 `system`、末个 `tool` 与末尾 `user`/`tool_result` 块自动挂载 `cache_control: { type: 'ephemeral' }` 激活云端前缀缓存（可通过 `requestOptions.cacheControl: false` 关闭）；`thinkingLevel` 支持 `adaptive`、档位名（`minimal`/`light`/`low`/`medium`/`high`/`xhigh`）或正整数预算（映射为 `thinking: { type: 'enabled', budget_tokens }`，当 `max_tokens <= budget_tokens` 时自动抬升 `max_tokens`）；本轮内带 `signature` 的 `thinking`/`redacted_thinking` 块跨工具步原样重放。
- **`google-gemini`**：发送 `{systemInstruction?, contents, tools?, generationConfig?}`；前导 `system` 提取为 `systemInstruction`，工具映射为 `tools: [{ functionDeclarations }]`（自动剥离 Gemini v1beta 不接受的 `$schema`/`additionalProperties`），连续 `tool` 返回自动合并为单条 `user` 的 `functionResponse` parts；`maxTokens` 映射为 `generationConfig.maxOutputTokens`；`thinkingLevel` 在 Gemini 3+ 映射为 `thinkingConfig: { includeThoughts: true, thinkingLevel }`，在 Gemini 2.5 映射为 `thinkingConfig: { includeThoughts: true, thinkingBudget }`；本轮内完整保留并重放 `thought: true` 与 `functionCall` 上的 `thoughtSignature`。

领域能力名可以含 `.`，全部四种协议共享「可读短名优先、碰撞/超长回退哈希」的稳定转换：

1. 匹配 `/^[a-zA-Z0-9_-]{1,64}$/` 的名称原样发送。
2. 含 `.` 等字符的名称优先转为可读短名（`.` → `__`，其他非法字符 → `_`，如 `workspace.read` → `workspace__read`），要求长度 ≤ 64 且本次名称集合内无碰撞。
3. 若发生碰撞或超长，回退发送 `claw_` 加 `sha256(name)` 的十六进制摘要前 56 字符（共 61 字符）；极端情况下仍碰撞则抛出 `Capability wire-name collision`。
4. 每次请求为当前能力名与所有历史 `toolCalls` 名建逆映射；返回函数名命中映射时还原领域名，未知名称保持原样再由 runner 的当前授权检查拒绝。

### 2.4 重试、超时与错误分类

构造参数 `new OpenAIAdapter(models, {maxRetries=2, retryBaseDelayMs=1000, maxRetryDelayMs=30000, requestTimeoutMs=300000, streamIdleTimeoutMs=90000})`。

- 每次尝试使用 `AbortSignal.any([调用方 signal, AbortSignal.timeout(requestTimeoutMs), idle.signal])`：`requestTimeoutMs` 覆盖整次尝试总时长，`streamIdleTimeoutMs`（默认 `90000` ms，受 `requestTimeoutMs` 上界约束）是可重置的首包/分片空闲计时器，每收到一个响应 chunk 即重置；若 SSE 流在 HTTP 200 中途静默假死，到期自动中止本次尝试并触发重试。
- 可重试（抛 `ModelRequestError` 且 `retryable:true`）：HTTP 408/409/425/429/500–599（含 Cloudflare 524）；fetch 传输错误（连接拒绝/重置、DNS 等，消息带 cause code）；单次超时或 SSE 流空闲假死（`Model stream stalled`）；上游异常中断导致的空完成响应（既无文本也无工具调用，`code: 'empty_response'`）；HTTP 200 但 body/SSE 事件含 `error` 且其 code 属上述状态或文本像过载/限流/临时不可用。响应头 `x-should-retry: true/false` 优先。
- HTML 形态的网关错误页（如 Cloudflare 524 页面）会被提炼为简洁单行诊断文本，避免把整页 HTML/CSS 写入日志和上级通知。
- 不重试：调用方 signal 已中断；响应正文含 insufficient_quota/quota exceeded/billing/usage limit 等额度类文本（即使是 429）；其他 4xx（401/403/400/404…）；无效 JSON（含状态码、Content-Type 与摘要）、输出截断（`finish_reason=length` / `max_output_tokens` / `stop_reason=max_tokens` / `finishReason=MAX_TOKENS`）或安全过滤阻断；超过 4 MiB 的响应。
- 等待时间：有 `retry-after-ms` / `retry-after`（秒或 HTTP 日期）时按服务端要求，否则 `retryBaseDelayMs × 2^(n-1)` 减去最多 25% 抖动。等待超过 `maxRetryDelayMs` 时**直接失败**，不截短后继续。退避期间调用方中断会立即结束。
- 每次重试前调用 `request.onRetry({attempt, maxRetries, delayMs, error, status?, kind?})`；最终错误消息以 `[N attempts]` 结尾。成功时 `ModelResponse.attempts` 为尝试次数，`requestBytes` 为请求体 UTF-8 字节数（工具 schema 也在其中）。
- 每次重试都是一次新的计费请求；失败尝试通常没有 usage，因此不进入 Token 账本，只记在 `model.retry` 与 `modelRetries`。

## 3. HTTP 响应与各协议云端用量校验

按流读取响应字节并累计；超过 **4 × 1024 × 1024 字节**即取消 reader 并抛错。该限额同样用于错误响应；响应最终按 UTF-8 解码。SSE 读取器同时支持 `event:` + `data:` 双行事件流（Anthropic / OpenAI Responses）与纯 `data:` 帧流（OpenAI Chat / Google Gemini）。

检查顺序与行为：

1. 非 2xx：抛出含 HTTP status/statusText 与响应文本摘要（HTML 错误页自动精简，其余截前 **2000 字符**）的错误（是否重试见 2.4）。
2. 2xx：须是合法 SSE 或可解析的 JSON object；出现 `error`（或 `type:'error'` / `response.failed`）即报 provider error（错误对象序列化前 2000 字符；是否重试见 2.4）。
3. **输出长度截断统一自愈分类**：`openai-chat` 的 `finish_reason === 'length'`、`openai-responses` 的 `status === 'incomplete'`（`reason === 'max_output_tokens'`）、`anthropic-messages` 的 `stop_reason === 'max_tokens'`、`google-gemini` 的 `finishReason === 'MAX_TOKENS'` 均统一抛出 `ModelRequestError`（`retryable: false`，`code: 'length'`，`kind: 'length'`，并附带已解析出的 `usage` 与 `requestBytes`），供 `LlmRunner` 精确记账并触发单步分块重试自愈。
4. 内容与工具调用还原：将各协议返回的文本、推理摘要（`reasoning_content` / `summary_text` / `thinking` / `thought: true`）与工具调用（`tool_calls` / `function_call` / `tool_use` / `functionCall`）统一归一化为 `ChatMessage`（`role: 'assistant'`）。同一响应内工具调用 ID 不得重复；`content` 为 `null` 且无工具调用时报错。arguments 是否是合法 JSON object **留给 runner** 处理（先尝试 `repairJsonArguments` 确定性修复，再将无法修复的错误转为模型反馈）。
5. **各协议云端缓存与 Token 用量归一化**（**缓存命中与计费完全依据云端 API 返回值判定**，若云端未返回缓存字段则 `cachedInputTokens` 保持 `undefined`）：
   - `openai-chat`：`prompt_tokens` / `completion_tokens`（兼容 `prompt_tokens_details.cached_tokens`、`prompt_cache_hit_tokens`、`cache_read_input_tokens`、`cached_tokens` 及 `cache_write_tokens` / `cache_creation_input_tokens`；拆分上报未缓存输入时自动归并为完整 `inputTokens`）；
   - `openai-responses`：`input_tokens`（已包含缓存命中）、`output_tokens`、`input_tokens_details.cached_tokens`、`output_tokens_details.reasoning_tokens`；
   - `anthropic-messages`：原生 `input_tokens` 仅代表缓存断点之后的未缓存输入，因此归一化为 `inputTokens = input_tokens + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0)`，`cachedInputTokens = cache_read_input_tokens`，`cacheWriteInputTokens = cache_creation_input_tokens`，确保与 `FileTelemetry` 计价公式严格逐 Token 对齐；
   - `google-gemini`：`usageMetadata.promptTokenCount` → `inputTokens`，`cachedContentTokenCount` → `cachedInputTokens`，`thoughtsTokenCount` → `reasoningTokens`，`candidatesTokenCount + (thoughtsTokenCount ?? 0)` → `outputTokens`。

映射为 `Usage`。`finish_reason === 'length'` 虽不返回成功 `ModelResponse`，但已解析的 `usage` 会挂载在 `ModelRequestError.usage` 上，由 `LlmRunner` 在 `model.error` 事件中上报并计入预算与账本；其他结构错误响应无 `ModelResponse` 亦不记成功用量。

> [!NOTE]
> `OpenAIAdapter` 通过 `redactSecrets` 自动对 HTTP/provider 错误摘要中的当前 `apiKey`、`Bearer <token>`、常见 `sk-...` 前缀密钥及 URL/JSON 密钥字段进行 `[REDACTED]` 掩码；但仍不应依赖其作为任意格式秘密的完备 DLP。

## 4. LlmRunner 一次 wake 的协议

### 4.1 历史所有权与动态配置

runner **不持有跨 wake 或跨角色缓存**。入口复制 `context.history`（包含工具调用对象）；不会修改入参历史。初始 signal 已取消时，直接返回复制历史与零 usage，不追加 inbox。

未取消时，每条 wake message 追加一条 user 消息：

```text
[Message <id> from <from> at <timestamp>]
<content>
```

这里只使用 id/from/timestamp/content，不注入 metadata/to。每次模型请求通过 `buildSystemPrompt` 在历史前临时组装**静态共享优先**的 `messages[0]`（跨步骤且跨多轮 wake 字节级稳定：门禁快照由 `Runtime` 在成员历史起点冻结为 `initialAcceptanceGate`，中途或跨 wake 变更的门禁与一次性深度 2 `workspaceOverview` 均经 `buildStepContext` 以 Append-Only 方式附于尾态，绝不改写 `messages[0]`；同时 `OpenAIAdapter` 在计算本轮思维链重放边界时跳过紧跟 `role:'tool'` 的中途 `drainMessages` 注入消息，防止中途预警/来信剥离同 wake 已缓存的推理块而击穿云端 KV Prefix Cache）。

单成员历史默认折叠阈值为 **200,000 字符**；适配器提供 `contextWindowTokens` 时使用 `max(16000, floor(contextWindowTokens × 2.2))`。超过阈值后，`compactWireHistory` 在 wire 侧将较早的大段 `tool` 返回与大写入参数（≥ 1,200 字符）折叠为头尾摘要，并采用**固定步长（`WIRE_FOLD_STRIDE = 16`）**分块推进折叠水位，保留最近 6 条完整消息且不破坏 `tool_call_id` 配对与持久化历史，避免过早折叠或滑动窗口改写中间消息击穿云端 KV Prefix Cache。

在同一次唤醒内，重复调用只读工具仍会执行。若参数和返回正文均相同、成功结果超过 1,200 字符且原结果和重复结果均未折叠，请求仅携带原调用 ID 引用、重复提示及动态状态。`read`（`workspace.read`）保持自身 Delta Read 与 `force` 语义。持久化历史不做此替换。遇 `context_length` 时尝试激进折叠或深度压缩，只有缩小后且步骤允许才重试一次。

[Compact](../design/COMPACT.md) 在日常折叠后按成员触发。`compact.thresholdPercent` 默认 90，按 `contextWindowTokens` 算出的水位与扣除 `ModelAdapter.outputReserveTokens?` 的窗口取较低值。`compact.maxRequests` 可独立启用按成功回复次数触发。`ModelRequest.summaryTokens` 控制无工具摘要的输出额度。摘要状态随 `RunnerResult.compact` 和 `checkpoint` 保存。调用 `runner.setCompactConfig(config)` 可热更新压缩配置，自成员下一次唤醒起生效（当前正在执行的唤醒保持原有策略）。

每次模型调用重新读取 `context.minion` 与 `context.capabilities`。实际 Runtime 将它们实现为 live getter，因此 configure 的 instructions/model/grants 变动会影响后续模型调用；每次工具调用也重新检查当前能力。独立自定义 context 若只是普通快照，则不会自动获得更新。Runtime 的 invoke 还会重新核对注册能力与持有集合，不能仅依赖已发送给模型的 schema。

### 4.2 模型→工具→结果

每个 step 代表**一次模型请求**，不代表一个工具。单次响应可能要求多个工具，采用**有界只读并发 + 写操作屏障**执行：同一回复中连续的 `readOnly: true` 工具调用（如多个 `read`/`search`/`ls`、`members`/`diff`）在 `maxReadConcurrency`（默认 `8`）上限内并发执行，遇到写或组织变更调用自然作为顺序屏障，最终结果仍按原始 `toolCallId` 顺序写回历史。每步完成后调用 `context.checkpoint?.(history, text)` 持久化中间进度：

1. 发出带 `ephemeral: true` 的 `model.start` 并调用 adapter（流式分片经节流缓冲为 `ephemeral: true` 的 `model.delta`），收到响应后累加 usage 并发出 `model.complete`。
2. adapter 返回的 message 须为 assistant，否则抛错（自定义 adapter 应遵守完整类型/有效调用协议）。复制并追加 assistant message；非 null content 更新最终 `text`，后续 null 不清空已有 text。
3. 无工具调用即发 `runner.yield(reason='model_done')` 并返回。这只是结束本次 wake，**不会自动向 `"user"` 发信或触发 `complete`**；任务交付由向 `"user"` 发送 `send`（或程序级 `complete`）决定。
4. 每个工具先检查 signal 与当前授权，再 `JSON.parse(arguments)`；若原生解析失败，先尝试零依赖 `repairJsonArguments`（修复长字符串内裸双引号、未转义换行/制表符与尾随逗号），要求结果为非 null、非数组 object；不执行通用 JSON Schema 校验，参数细节由 capability 负责。
5. 调用 `context.invoke(name,args)`；将结果追加为 `role:'tool'`、匹配原 `toolCallId` 的消息，再进入下一次模型请求。
6. 未授权、非法 JSON、非 object 参数、invoke 异常、结果 JSON 序列化异常均转成工具反馈 `{error,tool}`，发 `tool.error`，不直接中止循环。同一工具连续报错 2 次自动附纠偏提示；连续全报错步数达到上限触发 `runner.yield(reason='error_loop')` 暂停 wake。任意 invoke 异常只保留其错误文本，错误并不代表副作用必然没有发生。

预算告警生效后，新返回且已标明 `truncated: true` 的 `shell`（`workspace.shell`）结果在本次唤醒的请求中使用短预览：`stdout`、`stderr` 各自超过 3200 字符时保留首尾各 1500 字符和省略标记。仅在更短时替换，保留元数据和运行时追加状态，不追溯修改告警前的结果、未截断的输出或落盘历史。

字符串结果原样使用，其他值 `JSON.stringify`，undefined 等无序列化结果转 `'null'`。超 **32000 字符**保留前后各 16000 字符并插入截断说明，实际返回长度会略大于 32000；错误反馈也走同一截断。此措施只约束进入对话的结果长度，不是通用序列化内存上限；workspace 工具另有收集侧限额。

### 4.3 上限、错误、取消与 reset

| 情形 | 精确行为 |
| --- | --- |
| `maxSteps` | 默认 **`0`（不限制）**，构造时须为非负安全整数；设为正整数 N 时该 wake 最多请求模型 N 次 |
| 达到上限 | 当 `maxSteps > 0` 且达到上限时，先完成最后一批工具结果，发 `runner.yield(reason='max_steps',steps=N)`，追加一条 Runtime user 提示并返回 `yieldReason: 'max_steps'` |
| 非取消的模型异常 | 若为单步输出截断（`finish_reason=length`）且首次发生、未到末步：发带 `usage` 的 `model.error`，向历史追加一条分块重试自愈提示并继续下一步；其余不可重试或重试耗尽异常（含连续二次截断）：发 `model.error`，**不再抛出**，返回 `{history, usage, text?, error}`，Runtime 提交这份历史、把成员置为 failed 并通知上级 |
| 停滞 | 同一 wake 内，工具调用的名称+参数（JSON 归一化）与结果都和之前某次相同，记为重复，并在该结果后附提示；若一步里的调用全部是重复，计一次停滞，连续 `maxStalledSteps`（默认 3）次后发 `runner.yield(reason='stalled')`、追加一条 Runtime user 提示并返回。任何新调用或新结果都会清零计数 |
| 预算让出 | 每次请求前调用 `context.yieldRequested?.()`；返回原因（如 `maxTokens`）时发 `runner.yield(reason=原因)` 并直接返回，不发请求 |
| 取消中的模型异常 | 发 `model.error`，返回已有 history/usage，不重抛 |
| 执行前取消 | 模型/工具前检查 signal；后续工具不 invoke，但已收到的 assistant 工具列表中每项仍填一个错误 tool result，保证可继续的配对历史 |
| 工具执行中取消 | signal 经 context 传给 capability；须由工具合作响应。已完成工具可能仍发 tool.complete，之后停止继续调用模型 |
| 已取消但 adapter 成功返回 | 仍处理成功 response 与 usage；工具全部按取消反馈配齐，然后返回 |

adapter 把 signal 传给 native fetch，并有单次请求超时（2.4）；runner 不为任意不响应 signal 的第三方 adapter/invoke 强制加 Promise.race，因此取消是**合作式**的。被中断后未执行的工具调用发 `tool.skipped`（含前 1000 字符参数），所以未发出的 `send` 内容仍可在事件里找到。

默认入口提示词要求限定变更范围，依据剩余工作权衡并行收益与新上下文和交接成本。共享约束放入 `brief`，稳定资料可用团队级或个人 `seedFiles` 预载，个人指令简述预期结果。可建队的成员收到去重的容量快照；快照独立于低预算预警，不会提前触发 Shell 结果缩短。成员共享工作区而非模型上下文。向 `"user"` 发送 `send({ to: "user", content })` 后全员自然归于 `idle` 即完成交付，子任务可用无工具回复或 `send` 解除同伴等待。

每次请求的 system 消息都由 `buildSystemPrompt` 按成员当前持有的能力子集自动注入对应通用协议（无相关能力时不增加提示词噪音），对任意层级的协调节点、二级管理者与一线成员均自动生效，不依赖上级或用户提示词重复抄写机制说明。单人成员创建、批量组队、重配、等待、快照与恢复等说明分别按可用工具生成。仅有 `wait` 也能看到未读回复规则；不再假定没有 Shell 的成员一定需要写文件。`stepBack` 只让调用者休眠，不能代替 `"user"` 联系权。

Runtime 的 ask_user/complete 会取消活动 wake；runner 返回部分用量与协议有效历史。resetHistory 则清除目标历史/旧 inbox、增加 revision、取消目标 wake，再排入一条 lesson 唤醒；即使旧 runner 返回历史，Runtime 也依据 revision 丢弃旧历史，避免污染重试。runner 自身不做快照恢复或 revision 管理。

## 5. Telemetry 与预算契约

runner 发出的事件都含 `minionId`、`model`；耗时来自 `performance.now()`，单位毫秒。runner 不主动填 timestamp（下游 telemetry 可补）。模型事件的 alias 在请求开始时捕获，调用中改配置也不改归因。

| type | 顶层字段 | data |
| --- | --- | --- |
| `model.start` | `ephemeral: true`，请求开始时的 `model` | `step`（1 起），`requestId` |
| `model.delta` | `ephemeral: true`，请求开始时的 `model` | `step`（1 起），`requestId`，`kind`（`'thinking'`\|`'text'`），`delta`（75ms / 240 字符节流缓冲，首帧或类型切换立即刷出） |
| `model.complete` | `durationMs`, `usage`, 请求开始时的 `model` | `step`（1 起）；`requestId`；`toolCount`；`promptCharacters`；`toolDescriptionCharacters`；`reasoning?`（前 6000 字符）；`contentPreview?`（前 4000 字符）；`requestBytes`、`attempts`（adapter 提供时） |
| `model.retry` | 请求开始时的 `model` | `attempt`, `maxRetries`, `delayMs`, `error`（前 500 字符）, `status?`, `kind?`（`rate_limit`\|`timeout`\|`stream_idle`\|`connection`\|`length`\|`auth`\|`quota`\|`upstream`） |
| `model.error` | `durationMs`, `usage?`, 请求开始时的 `model` | `requestId`, `error`, `aborted`, `status?`, `kind?` |
| `tool.start` | 无 | `name`, `toolCallId`, `arguments`（前 1200 字符）, `target?`（如 `path:start-end` / `command` 等简短目标） |
| `tool.complete` | `durationMs` | `name`, `toolCallId`, `arguments`（前 1200 字符）, `resultPreview`, `exitCode?`（仅 `shell`）, `target?`, `jsonRepaired?` |
| `tool.error` | `durationMs` | `name`, `toolCallId`, `arguments`（前 1200 字符）, `error`, `aborted` |
| `tool.skipped` | 无 | `name`, `toolCallId`, `arguments`（前 1000 字符） |
| `runner.yield` | 无额外顶层指标 | `reason`（model_done/aborted/max_steps/stalled/error_loop/stepped_back/yieldRequested 给出的原因）, `steps` |

`runner.yield(reason='aborted')` 只出现在已返回无工具 assistant 且此时 signal 已取消的分支；多数取消路径直接返回，**不保证每次 wake 都有 runner.yield**。工具事件用发事件时当前 alias，不保证等于此前模型请求 alias。

`promptCharacters` 统计请求消息的文本字符（有 `contentParts` 时仅取文本部分，否则取 `content`），加上 `toolCalls` 的 `arguments` 字符数；`toolDescriptionCharacters` 是 `JSON.stringify(context.capabilities).length`，包含完整工具定义而非仅 description。二者都是字符量代理指标，**不是 token 数**；实际请求体大小看 `requestBytes`。

实际 Runtime 每个 `model.complete` 立即累计 usage；即使后续模型失败也保留全局预算消耗。只要该 wake 已有带 usage 的 model.complete，Runtime 不再把 RunnerResult.usage 重复计入；无模型事件的自定义/scripted Runner 可只返回 aggregate usage。若自定义 runner 选择发事件，应为每次真实模型调用完整报告，不能只报一部分再指望返回总数补齐。FileTelemetry 按模型事件计算 token/费用，不把 minion.turn 聚合重复计算；仅返回 usage 的 scripted runner 不会凭空产生真实模型 token 事件。

## 6. 最小替换示例

以下示例按项目 NodeNext 约定使用 `.js` import；示意放在项目 `src/` 根下，若目录不同需调整相对路径。

### 替换 ModelAdapter，保留工具循环

```ts
import type { ModelAdapter, ModelRequest, ModelResponse } from './core/types/index.js';
import { LlmRunner } from './runners/llm-loop/index.js';

class FixedAdapter implements ModelAdapter {
  async complete(request: ModelRequest): Promise<ModelResponse> {
    request.signal?.throwIfAborted();
    return {
      message: { role: 'assistant', content: '本次 wake 已结束；这不等于 Runtime 最终交付。' },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }
}
const runner = new LlmRunner(new FixedAdapter(), { maxSteps: 3 });
```

自定义 adapter 应返回规范 assistant message、有效工具 ID/arguments 和 Usage，并让底层 IO 响应 signal。若返回工具调用，下一次 request.messages 会含工具结果；不要把它们丢弃或重新生成不同 ID。

### 替换整个 Runner

```ts
import type { Runner, RunnerContext, RunnerResult } from './core/types/index.js';

class OneWakeRunner implements Runner {
  async run(context: RunnerContext): Promise<RunnerResult> {
    if (context.signal.aborted) return { history: [...context.history] };
    const inbox = context.messages.map(message => ({
      role: 'user' as const, content: `[${message.from}] ${message.content}`,
    }));
    return {
      history: [...context.history, ...inbox, { role: 'assistant', content: '本轮结束' }],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }
}
```

传入 `new Runtime({workspace, runner:new OneWakeRunner(), capabilities})` 即可替换执行策略。该例不调用完成能力，因此若外层任务未交付，Runtime 可能触发有限死锁唤醒后停止。实际 runner 要调用能力时，应使用 `context.invoke`；不要导入具体 Runtime 来绕过能力边界。返回 history 时应返回完整新历史而非 delta；不返回 history 时 Runtime 才使用其文本 fallback 拼接。自定义 Runner 须自行实现合作式取消与用量报告。

## 7. 自动化证据与未验证边界

可在仓库根执行 `npm run check`、`npm run build`；这些命令与测试不需要 live 模型 key。测试映射：

| 测试文件/场景 | 覆盖内容 |
| --- | --- |
| [tests/model.test.ts](../../tests/model.test.ts)（共 31 项） | 四大协议（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`）本地假 HTTP 往返、协议归一化与混编团队运行、别名与分档思考参数封装、可读 wire 名与碰撞回退、`tool.start` 预发信号与 `ModelErrorKind` 错误分类、SSE 流式重组与 `streamIdleTimeoutMs` 空闲假死重试、跨步签名/加密推理重放（`reasoning_content` / `thinking.signature` / `thoughtSignature`，含中途 `drainMessages` 保持同 wake 推理前缀）、HTML 错误页精简与凭据掩码、各协议截断（`length`/`max_output_tokens`/`max_tokens`/`MAX_TOKENS`）用量记账与分块自愈、多模态 `contentParts` 往返、云端 `cachedInputTokens`/`cacheWriteInputTokens`/`reasoningTokens` 解析、固定步长 `compactWireHistory`、静态 `buildSystemPrompt` + `buildStepContext`（含跨 wake/中途门禁保活与一次性 `workspaceOverview`）、默认 `maxSteps=0` 无步数上限与未设 `brief` 跨成员 `cacheKey` 共享、有界只读工具并发 + 写屏障、`repairJsonArguments`、坏 JSON/未知工具/语义 `error_loop`/重复停滞/preflight/预算让出 |
| [tests/recovery.test.ts](../../tests/recovery.test.ts) | Runner 返回 error 后成员 failed、只通知直接上级、收到消息后带原历史重试；唤醒内实时预警与中途 checkpoint；`waitFor`/`waitMode`/`spawn_team`/跨进程 `hydrate`/`continueRun` 与 `0.2x` 缓存预算 |
| [tests/composition.test.ts](../../tests/composition.test.ts) | 真实 LlmRunner + Runtime 澄清取消保留 tool ID 配对；账本 usage/缓存/推理 Token 聚合、`seedFiles`/`buildModelHints`、`bundle` 延迟激活、`trace` 分析、`writablePaths` 与 `AcceptanceGate` |
| [tests/runtime.test.ts](../../tests/runtime.test.ts) — history reset / configuration / partial usage / model alias | revision 丢弃旧历史、live context、失败后已用 token 保留、事件与 aggregate 不双算、调用中换 alias 不污染模型事件 |
| [tests/cli.test.ts](../../tests/cli.test.ts) — built CLI local HTTP | 编译后 CLI 运行两次→配置→adapter→`write`→`send({ to: "user" })`→各自 run 目录的 state/ledger；缺别名凭据变量时退出 1 且不创建 `.claw` |

> [!IMPORTANT]
> 仓库内本地 fake OpenAI-compatible HTTP 服务验证的是网络协议与完整装配；真实模型端到端效果需在外部真实端点环境中独立验证（见 [实验与黑盒测试说明](../../experiments/README.md#4-外部真实模型黑盒回归占位指引)），不同兼容网关与模型的行为仍以实际端点为准。

当前刻意不引入：同成员同轮写工具乱序并发（保留写屏障以确保因果顺序）、重型 provider 官方 SDK、本地重型分词器依赖。schema/headers/功能支持取决于目标服务；最大步数、32k 截断、固定步长折叠与取消多工具路径均有实现保护，但不能把源码检查等同于穷举覆盖。
