# 模型适配与 LLM 执行器参考

实现：[`src/adapters/llm/index.ts`](../../src/adapters/llm/index.ts)、[`src/adapters/llm/protocols/`](../../src/adapters/llm/protocols/index.ts)、[`src/runners/llm-loop/index.ts`](../../src/runners/llm-loop/index.ts)（`runner.ts` / `tool-batch.ts` / `prompt.ts` / `wire.ts` / `compact.ts` / `stream.ts`）。接口类型见 [`src/core/types/index.ts`](../../src/core/types/index.ts)。

---

## 1. `OpenAIAdapter`（别名 `MultiProtocolAdapter`）与 `ConcurrencyModelAdapter`

构造：`new OpenAIAdapter(models, options?)`（支持 `preflight(aliases?)`、`setModels(models, options?)`、`contextWindowTokens?(alias)`、`outputReserveTokens?(alias)`；`options.fetch` 支持注入自定义 HTTP/SSE `fetch` 传输，未传时默认 `globalThis.fetch` 且 `setModels` 省略时保留既有 `fetch`）。

并发与退避装饰器（[`src/adapters/llm/concurrency-adapter.ts`](../../src/adapters/llm/concurrency-adapter.ts)）：`new ConcurrencyModelAdapter(inner, options?)` 将全局 FIFO 请求并发排队（`RequestConcurrencyQueue`）与按上游 `providerKey` 分组的 429 共享冷却退避闸（`ProviderCooldownGate`）抽离为独立可组合适配器中间件，在 CLI 组合根统一包裹默认与插件自定义适配器，并通过单点 `setMaxConcurrent()` 热更新并发上限。

内置适配器按每次 HTTP 尝试占用全局槽：429 先登记共享冷却，再释放槽；退避期间不占槽，重试重新通过冷却闸和同一 FIFO 队列，取槽后复查冷却。不同上游可在退避期间继续发请求。普通插件未暴露尝试边界，仍按整次 `complete()` 限流。

`ModelRequest.beforeDispatch?()` 在最内层并发槽取得后、首次序列化前同步调用一次，允许 Runner 就地刷新本次 `messages` 数组，例如补入排队期间的新信；插件适配器由并发装饰器代调。钩子抛错、取消或首次编码失败时不发请求，也不进入传输重试；重试复用首次序列化的请求体与缓存键，不再次领取消息。

独立的 `ModelRequest.checkDispatch?()` 是同步、不得改写请求的派发门禁：内置适配器在**每次 HTTP attempt**（包括退避、冷却及重新排队后的重试）取得最内层槽后检查取消和实时预算，早于首次 `beforeDispatch` 与编码。门禁拒绝直接结束，不因抛出的错误带可重试标记而重试。普通与 Compact Runner 均提供该检查，防止其他并发请求在退避期间耗尽预算后仍继续发请求。普通插件由并发装饰器在调用 `complete()` 前代检并移除两个钩子；插件内部未公开的 HTTP 重试边界无法由装饰器逐次检查，须由插件自身负责。已发出的并发请求不因此抢占取消，预算仍是软上限。

### 1.1 四大原生协议与配置规则

同一 `models` 配置中不同别名可混用不同 `protocol`（忽略大小写、空白及 `_`、`/`、`-`，默认 `openai-chat`）。配置校验、请求和模型目录查询共用 [`normalizeModelProtocol` 和 `defaultBaseUrl`](../../src/shared/model-protocol.ts)：

| 规范 `protocol` | 兼容别名 | 默认 `baseUrl` | 端点补全与协议特性 |
| :--- | :--- | :--- | :--- |
| `openai-chat` | `openaichat`, `openai-completions`, `openai-chat-completions`, `chat-completions` | `https://api.openai.com/v1` | 补 `/chat/completions`；`thinkingLevel` 写入 `thinkingField ?? 'reasoning_effort'`；重放 `reasoning_content` |
| `openai-responses` | `openairesponses`, `responses` | `https://api.openai.com/v1` | 补 `/responses`；`store: false`；工具显式 `strict: false`；`reasoning: { effort, summary: 'auto' }` 并重放推理项 |
| `anthropic-messages` | `anthropicmessages`, `anthropic` | `https://api.anthropic.com/v1` | 补 `/v1/messages`（避免双 `/v1`）；`max_tokens` 默认 `8192`；自动加 `cache_control: ephemeral`（`requestOptions.cacheControl: false` 可关）；`thinkingLevel` 支持 `adaptive`/`minimal`/`light`/`low`/`medium`/`high`/`xhigh`/`max`（16384）或 `>= 1024` 整数，并重放带签名思考块 |
| `google-gemini` | `googlegemini`, `google-generative-ai`, `gemini`, `google` | `https://generativelanguage.googleapis.com/v1beta` | 补 `/models/<id>:streamGenerateContent?alt=sse`（非流式 `:generateContent`）；剥离 Schema `$schema`/`additionalProperties`；重放 `thought` 与 `thoughtSignature` |

- **凭据与头**：优先 `apiKey`，为空或省略时读 `process.env[apiKeyEnv]`（不默认读 `OPENAI_API_KEY`）；自定义 `headers` 按 key 优先覆盖默认鉴权头（`Bearer` / `x-api-key` / `x-goog-api-key`）。`redactSecrets` 自动脱敏错误信息中的密钥。
- **流式与重试**：默认 `stream: true`，文本/推理/工具名与参数增量通过 `onDelta({ kind: 'text' | 'thinking' | 'tool', text })` 回调；每次尝试受 `AbortSignal.any([caller, requestTimeoutMs=300000, streamIdleTimeoutMs=90000])` 约束。HTTP `408/409/425/429/500-599`、网络错误、超时/流假死、空响应触发指数退避重试（默认 `maxRetries: 2`，`retryBaseDelayMs: 1000`，`maxRetryDelayMs: 30000`，本地退避封顶 `maxRetryDelayMs`；若服务端 `Retry-After` 超过此上限，直接报错而不提前重试）。默认不重试配额不足和其他 4xx；HTTP 响应头 `x-should-retry: true/false` 可覆盖状态码与正文判定。截断（`length`/`max_output_tokens`/`max_tokens`/`MAX_TOKENS`）不重试；截断抛出 `ModelRequestError(kind='length')` 并保留已解析 `usage`。
- **SSE 解析**：流式读取与整段文本共用[分帧器](../../src/adapters/llm/transport.ts)，支持跨块 UTF-8、CR/LF/CRLF 及多行 `data:`，兼容部分供应商在连续 JSON 对象之间省略空行。四协议[共用帧解码与首 token 通知](../../src/adapters/llm/protocols/sse.ts)，空增量不触发通知；Chat 工具调用 ID 可单独标记首 token，但不作为工具内容展示。`[DONE]` 能停止读取，不代表所有协议都已完成。
- **流结束校验**：SSE 提前 EOF（已有增量但没有协议完成状态）按可重试连接错误处理，不返回半截响应。Chat 接受 `finish_reason` 或 `[DONE]`；Anthropic 要求 `message_stop`；Responses 要求 `response.completed` / `response.done` / `response.incomplete`，扁平或嵌套 `error` 帧立即终止读取，不接受后续完成帧；Gemini 接受 `finishReason` 或 prompt 拦截反馈，不要求 `[DONE]`。流读取结束或解析失败会取消响应 reader。流结束并不表示工具可执行：JSON 与 SSE 均拒绝显式非成功终态（包括 Responses 的取消、未完成、输出项状态异常，以及仅有 `output_item.added`、无已完成调用的回退结果），不向 Runner 返回任何部分工具批次。限长和安全拦截按各协议单独报错；兼容未提供状态字段的网关。
- **Wire 工具名与云端用量**：满足 `/^[a-zA-Z0-9_-]{1,64}$/` 原样发送；含 `.` 等字符先转为 `__` 短名，碰撞或超长回退 `claw_<sha256前56位>`。用量按云端返回严格归一化（`Anthropic` 自动合入缓存读写 token 到 `inputTokens`；未返回缓存字段则 `cachedInputTokens` 保持 `undefined`）。

---

## 2. `LlmRunner` 唤醒与缓存保活机制

构造：`new LlmRunner(adapter, { compact?, attachments?, maxSteps = 0, maxStalledSteps = 3, maxConsecutiveErrorSteps?, maxReadConcurrency = 8 })`（支持 `setCompactConfig`；`attachments` 为 `AttachmentResolver`，缺省按 `context.workspace` 懒加载 `createAttachmentStore`）。

**领队与成员的工具权限**

- 领队和其他成员都能使用当前授权且已激活的全部工具。[模型工具列表与调用分发](../../src/runners/llm-loop/tool-batch.ts) 使用同一套授权规则，调用时再次检查实时授权并经 `context.invoke` 执行。新运行不再记录 `metadata.toolView`，冷恢复时忽略旧档中的 `coordination` 标记。`configure` 只接受其 Schema 声明的字段。
- [系统提示](../../src/runners/llm-loop/prompt.ts) 按权限列出可转授的活跃工具、延迟能力包和技能索引。`activate_tools` 可激活已持有的延迟能力。`RunnerContext.delegableBundles` 只列出所有注册工具均可转授的包，成员获授 `bundle:<name>` 后可直接使用。成员自带的 [`sleep` 和 `send`](ORG_CAPABILITIES.md) 从转授清单中省略。
- 领队及可使用 `hire` 或 `configure` 的成员会看到可用模型别名和[选型信息](../../src/backend/resources/model-hints.ts)。`models.<alias>.description` 是用户对该模型特点的说明，供成员自主选择；别名不对应固定岗位，也不触发自动分工。
- [内置入口指令](../../src/backend/orchestrator-instructions.ts) 只说明领队身份和组队目标。自定义 `promptFile` 提供自己的入口指令。通用系统提示说明显式投递、私有历史、休眠与共享工作区，按权限补充默认能力与转授限制，不规定团队分工、汇报频率、`stepBack` 或收尾方式。见[交流逻辑](../交流逻辑.md)。

1. **静态前缀 + Append-Only 尾态（KV 缓存保活）**：
   - `buildSystemPrompt` 按当前持有能力生成领域中性 `messages[0]`，**共享内容在前**（协议规则 → 工作区 → 能力/模型提示/技能索引 → `AGENTS.md` → `Team brief`），**个人身份/指令在后**，且不在 `messages[0]` 中写入易变运行时状态；`acceptanceGate` 由 `buildSystemPrompt` 格式化并附加在系统提示末尾（见 `src/runners/llm-loop/prompt.ts`）。
   - 用户与队友消息上的 `Message.attachments` 在入队历史时由 `formatMessageAttachments` 格式化为紧凑 `[Attachments]` 列表，每件只列一次短号（或旧路径）、名称、类型、尺寸、大小与说明，不主动加载附件内容。`source.attachments` 保存完整引用供跨轮转发，不序列化成提供方消息字段。仅当成员可调用 `read` 时，附件和压缩摘要才附带相应读取提示。
   - 团队详情最多列 12 人，超出后仍列可联系成员的名称，长名改用可直接投递的 ID。详情未变时只列简短 `Contacts`，若仅有直属上级则省略。未连通的接管人标注 `not connected`。`user` 联系权不写入系统前缀：仅当本次请求提供 `send` 且当前仍可向用户投递时，在临时尾消息的 `Contacts` 中列出 `user`。图片水合和请求排队后均重新检查。
   - `buildStepContext` / `attachStepContext` 仅在 `projectHistory()` 之后附加（或幂等替换末尾 `[Runtime status]` 段）到本次请求的临时 wire 尾消息，**严禁回写持久化 `history`**；仅在变化时追加门禁变更、一次性 `workspaceOverview`、按角色裁剪的团队状态（去瞬态 `queued` 噪声）、阈值化硬配额（`concurrencyScope === 'request'` 时不再向模型暴露底层并发队列细节）与低预算警告；纯文本续轮在请求末尾提供临时 user 边界，避免 Anthropic assistant 预填；无工具的空白 assistant 仅在序列化时略过。
   - `ModelRequest.replayFrom` 是 `messages`（含 system）中允许重放推理信息的首个下标，从 0 开始。Runner 以 wake 起点及压缩前缀确定该值：中途 `drainMessages()` 不截断本轮推理重放，上一 wake 的思考块、推理字段与 Gemini 工具签名不跨界。未传此字段的旧调用方仍按 user 与 tool 相邻关系推断。
2. **折叠、媒体窗口与深度压缩**：wire 历史超过 `200,000` 字符（有 `contextWindowTokens` 时取 `max(16000, floor(window * 2.2))`）才按固定步长 `WIRE_FOLD_STRIDE = 16` 折叠旧工具输出与大参数（保留最近 6 条），避免滑动改写击穿云端缓存；活跃图片窗口上限 `WIRE_MAX_ACTIVE_IMAGES = 6`（激进溢出折叠时为 `2`），仅在超出窗口或文本折叠越过该步时将更早的 `image_ref` 降级为 `[Image folded: <附件句柄或路径> (WxH)]`（尺寸已知时显示，持有 `read` 权限时才提示 `force:true` 重读），不假定模型已看到像素。同 wake 重复只读大结果以原调用 ID 引用精简；`planCompact()` 支持对含 `image_ref` 的历史轮次生成摘要（在摘要输入中保留 URI/mime/尺寸描述并在 `compactPrefix` 剥离原始 `contentParts`）；`context_length` 报错先尝试激进折叠或 [Compact](../design/COMPACT.md) 重试一次。
3. **有界只读并发 + 写屏障 + 临场多模态水合**（`tool-batch.ts` / `runner.ts` / `protocols/`）：单步内连续 `readOnly: true` 工具在 `maxReadConcurrency`（默认 `8`）内并发执行；仅在未声明 `readOnly` 时按内置名称推断，显式 `false` 的同名工具既不并发，也不按只读结果去重。写或组织调用作为顺序屏障，按原始 `toolCallId` 顺序写回，同时负责重复只读调用折叠、工具错误分类与异常中断时悬空 `toolCalls` 剥离。图片 `read` 在持久化 `minion.history` 与 `state.json` 中**仅保存轻量 `{ type: 'image_ref', ref: AttachmentRef }`**（零 base64）；`LlmRunner` 仅在调用 `adapter.complete(...)` 前的临时 wire 副本上通过 `AttachmentResolver.toDataUrl()` 将 `image_ref` 水合为 `image_url`（文件缺失/不可读时优雅降级为 `[Unavailable image attachment: <短号或路径>]` 文本而不篡改持久化历史）。当工具图片全部降级为文本时，四个协议均优先发送 `contentParts` 中的降级提示而非旧 `content` 摘要。仍含图片时按各自原生多模态规范序列化工具媒体：`anthropic-messages` 输出原生 `tool_result.content` 数组（`is_error: true` 时回退字符串；单图 base64 超过 `ANTHROPIC_MAX_BASE64_BYTES` 即 4.5 MiB 时仅把该图替换为解释原因的文本，不影响其他图片和历史引用）；`openai-responses` 输出原生 `function_call_output.output`（`input_text` + `input_image`）；`google-gemini` 将工具媒体拆为紧随 `functionResponse` 的独立 `user` 轮次（且 `fileData` 仅接受 `https://` / `gs://`）；`openai-chat` 在工具批次后投影合成 `role: 'user'` 多模态消息。拆分工具结果与图片时，临时 `[Runtime status]` 仅出现在图片之后，不在工具摘要中重复。每步后调 `checkpoint()`。下一次模型请求前在安全边界 drain 新到邮箱消息，不打断正在执行的模型请求或工具批次。
   - **一次性草稿提醒**。成员完整输出无工具调用且非空白的正文时，Runner 将正文保存在私有历史，并在同一 wake 内的下一次业务请求尾部按授权提醒一次。提醒不复述正文、不写入历史、不重置停滞计数。工具旁白、仅推理、空白、错误、取消、截断及供应商请求续写（`ModelResponse.continuation`）均不生成草稿。
   - 仅本人可在该次响应中显式调用 [`send({ to, useDraft:true })`](ORG_CAPABILITIES.md) 原样转发上一条正文。首次尝试即消耗草稿，失败后可用 `content` 改写。该次响应未使用的草稿随即失效，压缩和收取新信不会提前消耗它。仍可按授权继续使用工具或休眠。若再次仅回复正文，按 `stalled` 暂停并记录 `detail: unresolved_text`，成功执行工具后才可再次提醒。
4. **流式与自愈保护**：
   - 发 `ephemeral: true` 的 `model.start` / `model.delta`（普通与 Compact 请求共用 75ms / 240 字符节流）、`tool.start`、`tool.complete`/`tool.error`/`tool.skipped`。
   - 部分流失败进入重试时，共享流处理器取消节流计时器并丢弃待发增量；`model.retry` 携带原请求的 `requestId`（Compact 保留 `purpose`，不重复请求字符统计）。共享视图清空该成员正文、推理、工具预览，并移除该请求尚未完成的推理项；下一尝试从空预览重新累计，不混入失败尝试。此前确已观察到的输出仍可计入吞吐观测，不会作为成功响应或工具批次返回。
   - 原生 `JSON.parse` 失败先由 `repairJsonArguments` 修复；非取消异常返回 `{ history, usage, text?, error }` 而非抛出；单次 `length` 截断先注一次分块重试自愈提示；单结果超 `32,000` 字符取头尾各 `16,000`；连续无工具进展（包括纯文本或空响应未调用工具、重复调用且结果不变）达 `maxStalledSteps` 报 `runner.yield('stalled')`，不产生正常 `sleep`；`0` 关闭该限制；连续全报错达 `maxConsecutiveErrorSteps`（默认 `max(maxStalledSteps + 1, 4)`）报 `error_loop`；合作式取消后仍补全未执行工具的 `tool.skipped` 与错误 tool result 保持历史合法配对。

事件字段与用量单计规则见 [TELEMETRY_TRACE.md](TELEMETRY_TRACE.md)；测试覆盖见 [TESTING.md](TESTING.md)。
