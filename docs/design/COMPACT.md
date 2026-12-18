# Compact · 成员级上下文压缩

[LlmRunner](../../src/runners/llm-loop/index.ts) 在每次普通模型请求前独立评估当前成员上下文。默认配置 `{ "enabled": true, "thresholdPercent": 90, "maxRequests": 0 }`：

- **配置文件**：目录模式读 `~/.clawminions/compact.json` 与项目 `.clawminions/compact.json`（逐字段覆盖）；`--config` 模式读顶层 `compact`。通过桌面端 `/compact config`（或导航坞压缩设置）与 `/reload` 修改后调用 `LlmRunner.setCompactConfig`，从成员下一次唤醒生效。
- **手动触发**：除自动阈值外，可通过 `Runtime.compactMinion(targetId, { resumeAfter? })`（桌面端成员菜单或 `/compact now` / `/compact @成员`）强制立即压缩空闲成员上下文（运行中成员则标记并在下一步模型请求前执行），可选 `resumeAfter: true` 在压缩完成后零污染续跑原中断/暂停的成员。
- **双触发条件**（满足任一即可尝试，休眠成员不触发）：
  1. **窗口阈值**：声明了 `contextWindowTokens`（`W`）时，折叠后估算占用达到 `floor(min(W * thresholdPercent / 100, W - R))`（`R` 为 `outputReserveTokens`，未声明时只看百分比）。
  2. **请求次数**：`maxRequests > 0` 时，自上次成功压缩（`requestStart`）起累计普通 `assistant` 回复达到该次数（摘要、失败与重试不计；未声明窗口时也可触发）。

## 规划与摘要规则

1. **Token 估算**（[compact.ts](../../src/runners/llm-loop/compact.ts)）：仅用于压缩触发与规划，不参与计费。约 3 个 ASCII 字符或 1 个非 ASCII 码元计 1 token，每张图片计 1024。
2. **近期原文保护与预算**：保留尾部近期原文（`clamp(floor(0.10W), 4096, 20000)`，至少含最近一条 `assistant` 及后续工具结果，绝不拆开工具配对）；摘要输出上限 `clamp(floor(0.02W), 1024, 4096)`（受模型 `maxTokens` 约束）。预算预警中或固定头+近期区已超阈值时跳过按窗压缩。
3. **无工具增量摘要**：从上次边界 `end` 起读取完整工具组（遇多模态或孤立工具结果停在该组前），用当前成员模型发一次无工具请求（`data.purpose = "compact"`，计入普通预算与账本）。
4. **投影拼接**：普通请求保留静态系统前缀 `messages[0]`，依次附加首条委派与真人来信/来源未知旧 `user` 原文（依 `ChatMessage.source` 与 `bodyLength` 识别）、冻结摘要、最近原文与新消息。
5. **安全提交**：仅当候选估算确实变小时写入 `Minion.compact`（`{ version: 1, end, digest, summary, requestStart? }`），并随 `checkpoint` / `RunnerResult` 按 `revision` 校验提交，跨 wake 与 `hydrate` 校验前缀 SHA-256 后复用，`resetHistory` 同步清除。`events.jsonl` 记录 `context.compact`。

## 本地验证

```powershell
npx tsx --test tests/runtime/compact.test.ts   # 10 项测试（含 256K 合成回放与四协议摘要限额）
```
