# 模型适配与 LLM 执行器参考

实现：[`src/adapters/llm/index.ts`](../../src/adapters/llm/index.ts)、[`src/adapters/llm/protocols/`](../../src/adapters/llm/protocols/index.ts)、[`src/runners/llm-loop/index.ts`](../../src/runners/llm-loop/index.ts)（`runner.ts` / `tool-batch.ts` / `prompt.ts` / `wire.ts` / `compact.ts` / `stream.ts`）。接口类型见 [`src/core/types/index.ts`](../../src/core/types/index.ts)。

---

## 1. `OpenAIAdapter`（别名 `MultiProtocolAdapter`）与 `ConcurrencyModelAdapter`

构造：`new OpenAIAdapter(models, options?)`（支持 `preflight(aliases?)`、`setModels(models, options?)`、`contextWindowTokens?(alias)`、`outputReserveTokens?(alias)`；`options.fetch` 支持注入自定义 HTTP/SSE `fetch` 传输，未传时默认 `globalThis.fetch` 且 `setModels` 省略时保留既有 `fetch`）。

并发与退避装饰器（[`src/adapters/llm/concurrency-adapter.ts`](../../src/adapters/llm/concurrency-adapter.ts)）：`new ConcurrencyModelAdapter(inner, options?)` 将全局 FIFO 请求并发排队（`RequestConcurrencyQueue`）与按上游 `providerKey` 分组的 429 共享冷却退避闸（`ProviderCooldownGate`）抽离为独立可组合适配器中间件，在 CLI 组合根统一包裹默认与插件自定义适配器，并通过单点 `setMaxConcurrent()` 热更新并发上限。

`ModelRequest.beforeDispatch?()` 在最内层并发槽取得后、首次序列化前同步调用一次，允许 Runner 就地刷新本次 `messages` 数组，例如补入排队期间的新信；插件适配器由并发装饰器代调。钩子抛错或取消时不发请求，传输重试复用首次序列化的请求体，不再次领取消息。

### 1.1 四大原生协议与配置规则

同一 `models` 配置中不同别名可混用不同 `protocol`（忽略大小写/连字符，默认 `openai-chat`）：

| 规范 `protocol` | 兼容别名 | 默认 `baseUrl` | 端点补全与协议特性 |
| :--- | :--- | :--- | :--- |
| `openai-chat` | `openaichat`, `openai-completions`, `chat-completions` | `https://api.openai.com/v1` | 补 `/chat/completions`；`thinkingLevel` 写入 `thinkingField ?? 'reasoning_effort'`；重放 `reasoning_content` |
| `openai-responses` | `openairesponses`, `responses` | `https://api.openai.com/v1` | 补 `/responses`；`store: false`；工具显式 `strict: false`；`reasoning: { effort, summary: 'auto' }` 并重放推理项 |
| `anthropic-messages` | `anthropicmessages`, `anthropic` | `https://api.anthropic.com/v1` | 补 `/v1/messages`（避免双 `/v1`）；`max_tokens` 默认 `8192`；自动加 `cache_control: ephemeral`（`requestOptions.cacheControl: false` 可关）；`thinkingLevel` 支持 `adaptive`/`minimal`/`light`/`low`/`medium`/`high`/`xhigh`/`max`（16384）或 `>= 1024` 整数，并重放带签名思考块 |
| `google-gemini` | `googlegemini`, `google-generative-ai`, `gemini`, `google` | `https://generativelanguage.googleapis.com/v1beta` | 补 `/models/<id>:streamGenerateContent?alt=sse`（非流式 `:generateContent`）；剥离 Schema `$schema`/`additionalProperties`；重放 `thought` 与 `thoughtSignature` |

- **凭据与头**：优先 `apiKey`，为空或省略时读 `process.env[apiKeyEnv]`（不默认读 `OPENAI_API_KEY`）；自定义 `headers` 按 key 优先覆盖默认鉴权头（`Bearer` / `x-api-key` / `x-goog-api-key`）。`redactSecrets` 自动脱敏错误信息中的密钥。
- **流式与重试**：默认 `stream: true`，文本/推理/工具名与参数增量通过 `onDelta({ kind: 'text' | 'thinking' | 'tool', text })` 回调；每次尝试受 `AbortSignal.any([caller, requestTimeoutMs=300000, streamIdleTimeoutMs=90000])` 约束。HTTP `408/409/425/429/500-599`、网络错误、超时/流假死、空响应触发指数退避重试（默认 `maxRetries: 2`，`retryBaseDelayMs: 1000`，`maxRetryDelayMs: 30000`，遵循 `Retry-After` 且封顶 `maxRetryDelayMs`；含 HTML 错页摘要）。配额不足、4xx、截断（`length`/`max_output_tokens`/`max_tokens`/`MAX_TOKENS`）不重试；截断抛出 `ModelRequestError(kind='length')` 并保留已解析 `usage`。
- **流结束校验**：SSE 提前 EOF（已有增量但没有协议完成状态）按可重试连接错误处理，不返回半截响应。Chat 接受 `finish_reason` 或 `[DONE]`；Anthropic 要求 `message_stop`；Responses 要求 `response.completed` / `response.done` / `response.incomplete`，扁平或嵌套 `error` 帧立即终止读取，不接受后续完成帧；Gemini 接受 `finishReason` 或 prompt 拦截反馈，不要求 `[DONE]`。流读取结束或解析失败会取消响应 reader。流结束并不表示工具可执行：JSON 与 SSE 均拒绝显式非成功终态（包括 Responses 的取消、未完成、输出项状态异常，以及仅有 `output_item.added`、无已完成调用的回退结果），不向 Runner 返回任何部分工具批次。限长和安全拦截按各协议单独报错；兼容未提供状态字段的网关。
- **Wire 工具名与云端用量**：满足 `/^[a-zA-Z0-9_-]{1,64}$/` 原样发送；含 `.` 等字符先转为 `__` 短名，碰撞或超长回退 `claw_<sha256前56位>`。用量按云端返回严格归一化（`Anthropic` 自动合入缓存读写 token 到 `inputTokens`；未返回缓存字段则 `cachedInputTokens` 保持 `undefined`）。

---

## 2. `LlmRunner` 唤醒与缓存保活机制

构造：`new LlmRunner(adapter, { compact?, attachments?, maxSteps = 0, maxStalledSteps = 3, maxConsecutiveErrorSteps?, maxReadConcurrency = 8 })`（支持 `setCompactConfig`；`attachments` 为 `AttachmentResolver`，缺省按 `context.workspace` 懒加载 `createAttachmentStore`）。

**B 实验的默认入口**。新运行使用内置提示词时，[后端入口](../../src/backend/runtime-bridge.ts) 在根成员的 `metadata.toolView` 中保存 `coordination`。冷恢复沿用落盘标记。自定义 `promptFile`、无标记的旧运行和普通成员沿用原工具集。

- [模型工具列表与调用分发](../../src/runners/llm-loop/tool-batch.ts) 都从当前生效的授权中筛出 `members`、`spawn`、`spawn_team`、`configure`、`retire`、`connect`、`send`、`sleep`。猜出的 `read`、`write`、`wait`、`activate_tools` 等调用在 `tool.start` 前返回错误和可用工具名。`configure` 工具只接受其 Schema 声明的字段，不能改写宿主元数据。
- 系统提示列出可转授的具体能力（含延迟工具）及技能索引。C 实验中，具备建队或配置能力的成员会看到[内置 `sleep`](ORG_CAPABILITIES.md) 无需分配的提示，转授清单省略这一项。`RunnerContext.delegableBundles` 仅列出所有注册工具均可转授的包，成员获授 `bundle:<name>` 后可直接使用。建队与配置仍支持 `waitFor`，建队的 `seedFiles` 仍可为成员预加载文件。
- **D 实验**仅调整协作提示。[内置入口](../../src/prompts/prime.txt) 建队或复用团队后放手协作，建队时用 `stepBack: true`，无需索取例行完工确认。自定义 `promptFile` 仍提供自己的入口指令。[系统提示](../../src/runners/llm-loop/prompt.ts) 按可用工具引导成员按需发送、明确指定收件人并履行约定回信。子成员遇到需要处理的阻塞或异常应沟通，未被要求时无需例行向管理者回执。普通发送后可继续工作。收尾时优先在最后一封信上用 `sleep:true`，无信待发则调用 `sleep()`。
- `leader-choice` 中，领队在现有权限范围内自行决定由谁回复用户、是否中转，以及向哪些成员授予 `"user"` 联系权。

1. **静态前缀 + Append-Only 尾态（KV 缓存保活）**：
   - `buildSystemPrompt` 按当前持有能力生成领域中性 `messages[0]`，**共享内容在前**（协议规则 → 工作区 → 能力/模型提示/技能索引 → `AGENTS.md` → `Team brief`），**个人身份/指令在后**，且不在 `messages[0]` 中写入易变运行时状态；`acceptanceGate` 由 `buildSystemPrompt` 格式化并附加在系统提示末尾（见 `src/runners/llm-loop/prompt.ts`）。
   - 用户与队友消息上的 `Message.attachments` 在入队历史时由 `formatMessageAttachments` 格式化为紧凑 `[Attachments]` 元数据，投递时不注入图像像素。`coordination` 视图下的附件和压缩摘要省略直接调用 `read` 的提示。
   - `buildStepContext` / `attachStepContext` 仅在 `projectHistory()` 之后附加（或幂等替换末尾 `[Runtime status]` 段）到本次请求的临时 wire 尾消息，**严禁回写持久化 `history`**；仅在变化时追加门禁变更、一次性 `workspaceOverview`、按角色裁剪的团队状态（去瞬态 `queued` 噪声）、阈值化硬配额（`concurrencyScope === 'request'` 时不再向模型暴露底层并发队列细节）与低预算警告；纯文本续轮在请求末尾提供临时 user 边界，避免 Anthropic assistant 预填；无工具的空白 assistant 仅在序列化时略过。
   - `ModelRequest.replayFrom` 是 `messages`（含 system）中允许重放推理信息的首个下标，从 0 开始。Runner 以 wake 起点及压缩前缀确定该值：中途 `drainMessages()` 不截断本轮推理重放，上一 wake 的思考块、推理字段与 Gemini 工具签名不跨界。未传此字段的旧调用方仍按 user 与 tool 相邻关系推断。
2. **折叠、媒体窗口与深度压缩**：wire 历史超过 `200,000` 字符（有 `contextWindowTokens` 时取 `max(16000, floor(window * 2.2))`）才按固定步长 `WIRE_FOLD_STRIDE = 16` 折叠旧工具输出与大参数（保留最近 6 条），避免滑动改写击穿云端缓存；活跃图片窗口上限 `WIRE_MAX_ACTIVE_IMAGES = 6`（激进溢出折叠时为 `2`），仅在超出窗口或文本折叠越过该步时将更早的 `image_ref` 降级为 `[Previously inspected image: <uri> (WxH); call read("<uri>") to view again]`。同 wake 重复只读大结果以原调用 ID 引用精简；`planCompact()` 支持对含 `image_ref` 的历史轮次生成摘要（在摘要输入中保留 URI/mime/尺寸描述并在 `compactPrefix` 剥离原始 `contentParts`）；`context_length` 报错先尝试激进折叠或 [Compact](../design/COMPACT.md) 重试一次。
3. **有界只读并发 + 写屏障 + 临场多模态水合**（`tool-batch.ts` / `runner.ts` / `protocols/`）：单步内连续 `readOnly: true` 工具在 `maxReadConcurrency`（默认 `8`）内并发执行；遇到写或组织调用作为顺序屏障，按原始 `toolCallId` 顺序写回，同时负责重复只读调用折叠、工具错误分类与异常中断时悬空 `toolCalls` 剥离。图片 `read` 在持久化 `minion.history` 与 `state.json` 中**仅保存轻量 `{ type: 'image_ref', ref: AttachmentRef }`**（零 base64）；`LlmRunner` 仅在调用 `adapter.complete(...)` 前的临时 wire 副本上通过 `AttachmentResolver.toDataUrl()` 将 `image_ref` 水合为 `image_url`（文件缺失/不可读时优雅降级为 `[Unavailable image attachment: <uri>]` 文本而不篡改持久化历史）。当工具图片全部降级为文本时，四个协议均优先发送 `contentParts` 中的降级提示而非旧 `content` 摘要。仍含图片时按各自原生多模态规范序列化工具媒体：`anthropic-messages` 输出原生 `tool_result.content` 数组（`is_error: true` 时回退字符串，并校验单图 `ANTHROPIC_MAX_BASE64_BYTES` ≤ ~4.5 MiB 超限报清晰 `ModelRequestError`）；`openai-responses` 输出原生 `function_call_output.output`（`input_text` + `input_image`）；`google-gemini` 将工具媒体拆为紧随 `functionResponse` 的独立 `user` 轮次（且 `fileData` 仅接受 `https://` / `gs://`）；`openai-chat` 在工具批次后投影合成 `role: 'user'` 多模态消息。每步后调 `checkpoint()`。普通正文只记入成员私有历史。只有完整、无工具调用且非空白的正文触发下述行为。工具旁白、仅推理、空白、错误、取消、截断及供应商请求续写（`ModelResponse.continuation`）均排除。下一次业务请求尾部按授权附一条短提醒，不复述正文、不写入历史、不重置停滞计数。可显式 `send` 改写、继续调用工具或 `sleep`。若仍仅回复正文，按 `stalled` 暂停并记录 `detail: unresolved_text`，成功执行工具后才可再次提醒。下一次模型请求前在安全边界 drain 新到邮箱消息，不打断正在执行的模型请求或工具批次。
4. **流式与自愈保护**：
   - 发 `ephemeral: true` 的 `model.start` / `model.delta`（普通与 Compact 请求共用 75ms / 240 字符节流）、`tool.start`、`tool.complete`/`tool.error`/`tool.skipped`。
   - 原生 `JSON.parse` 失败先由 `repairJsonArguments` 修复；非取消异常返回 `{ history, usage, text?, error }` 而非抛出；单次 `length` 截断先注一次分块重试自愈提示；单结果超 `32,000` 字符取头尾各 `16,000`；连续无工具进展（包括纯文本或空响应未调用工具、重复调用且结果不变）达 `maxStalledSteps` 报 `runner.yield('stalled')`，不产生正常 `sleep`；`0` 关闭该限制；连续全报错达 `maxConsecutiveErrorSteps`（默认 `max(maxStalledSteps + 1, 4)`）报 `error_loop`；合作式取消后仍补全未执行工具的 `tool.skipped` 与错误 tool result 保持历史合法配对。

事件字段与用量单计规则见 [TELEMETRY_TRACE.md](TELEMETRY_TRACE.md)；测试覆盖见 [TESTING.md](TESTING.md)。
