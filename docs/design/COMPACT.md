# Compact · 成员级上下文压缩

[LlmRunner](../../src/runners/llm-loop/index.ts) 在每次普通模型请求前独立评估当前成员上下文。默认配置 `{ "enabled": true, "thresholdPercent": 90, "maxRequests": 0 }`：

- **配置文件**：目录模式读 `~/.clawminions/compact.json` 与项目 `.clawminions/compact.json`（逐字段覆盖）；`--config` 模式读顶层 `compact`。通过桌面端 `/compact config`（或导航坞压缩设置）与 `/reload` 修改后调用 `LlmRunner.setCompactConfig`，从成员下一次唤醒生效。
- **手动触发**：除自动阈值外，可通过 `Runtime.compactMinion(targetId, { resumeAfter? })`（桌面端成员菜单或 `/compact now` / `/compact @成员`）强制尝试压缩。若 token 或轮次预算已耗尽，直接返回 `applied: false, reason: 'budget_exhausted'`，不排队、不发请求。未运行的成员立即处理；正在运行的成员返回 `queued: true`，在下一次请求前处理。即时压缩后可用 `resumeAfter: true` 尝试原地重试，是否受理看 `resumed`；不自动解除暂停或绕过等待、预算限制。
- **自动触发**（每个 wake 最多尝试 3 次；除下列常规触发外，窗口溢出恢复也可尝试压缩）：
  1. **窗口阈值**：声明了 `contextWindowTokens`（`W`）时，折叠后估算占用达到 `floor(min(W * thresholdPercent / 100, W - R))`（`R` 为 `outputReserveTokens`，未声明时只看百分比）。
  2. **请求次数**：`maxRequests > 0` 时，自上次成功压缩（`requestStart`）起累计普通 `assistant` 回复达到该次数（摘要、失败与重试不计；未声明窗口时也可触发）。

## 规划与摘要规则

1. **Token 估算**（[compact.ts](../../src/runners/llm-loop/compact.ts)）：仅用于压缩触发与规划，不参与计费。约 3 个 ASCII 字符或 1 个非 ASCII 码元计 1 token，每张图片计 1024。运行中的压缩前后估算都包含同一份系统、工具定义与当前临时状态，并按本次请求的常规或溢出折叠策略重新投影尾部；若去重引用的原文已被压缩或折叠，不再使用该引用。
2. **近期原文保护与预算**：自动规划保留约 `clamp(floor(0.10W), 4096, 20000)` 个 token 的尾部；手动强制规划可缩至最近一条 `assistant` 及全部后续记录。两者都保护未处理来信，不拆开工具调用和结果。摘要输出上限为 `clamp(floor(0.02W), 1024, 4096)`；发请求时再与模型 `maxTokens` 和 `requestOptions` 中协议原生输出上限取最小值，不为普通请求的思考预算上调。仅按窗口触发时，固定头、原样保留的系统与用户正文、摘要标题、保留尾部和摘要预算之和须低于触发阈值，否则不发摘要请求。
3. **无工具增量摘要**：从上次边界 `end` 起读取完整工具组，遇孤立或不匹配的工具结果停在该组前。`image_ref` 转为含 URI、MIME、可用尺寸与大小的描述，不发送原图。将旧摘要与新记录交给当前成员模型（`data.purpose = "compact"`，无工具，计入预算与账本但不占业务 `maxSteps`）。
4. **投影拼接**：普通请求保留静态系统前缀 `messages[0]`，依次附加已压缩区内的系统消息、首条委派和真人或来源未知的 `user` 消息正文（剥离运行时后缀，图片转描述）、冻结摘要和保留尾部。当前 wake 在请求中的起点为 `replayFrom = 1 + prefix.length + max(0, wakeStart - end)`（未压缩时 `end = 0`）。手动、自动摘要与业务请求在取得并发槽后复查让出信号（即时手动压缩通过 `CompactRunContext.yieldRequested` 查询预算）；此时让出不发请求，不产生用量或模型错误。摘要期间的新信与临时运行状态留给下一次业务请求刷新。
5. **安全提交**：仅接受完整的非空 `assistant` 纯文本摘要；提供方暂停（`continuation`）、工具调用、异常或取消均不替换原摘要，已报告用量仍计费。即时手动压缩优先按 `model.complete` / `model.error` 事件计费；无用量事件时才使用返回值或异常中的用量。按窗口或溢出触发时要求候选估算更小；达到请求次数阈值或手动强制时，摘要非空且边界前移也可接受。`Minion.compact`（`{ version: 1, end, digest, summary, requestStart? }`）仅改变请求投影，不删除原始历史。提交时受 `revision` 保护，跨 wake 与 `hydrate` 后校验前缀 SHA-256 再复用，`resetHistory` 同步清除。`context.compact` 的 `applied` 区分应用与跳过。

## 本地验证

```powershell
npm test -- tests/runners/compact.test.ts   # 256K 合成回放与四协议摘要限额
```
