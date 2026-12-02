# Changelog

按真实黑盒测试反馈持续迭代。自 `0.0.3` 起，每次修复合并至 `main` 时递增修订号并同步打 Git Tag（`v0.0.x`）。

## 0.0.3 (2026-12-02)

- **SSE 流式请求**：`OpenAIAdapter` 默认启用 `stream: true`（含 `stream_options.include_usage`）并支持 `stream: false` 与 JSON 自动回退，解决长响应触发上游网关 `HTTP 524` 超时问题（`32ba928`）。
- **版本化基线**：`package.json` 版本统一调整为 `0.0.3` 并建立变更日志与 Tag 约定，配合黑盒测试报告按版本回溯对比。

## 0.0.2 (2026-12-02)

- **唤醒内实时预警**：`RunnerContext.drainMessages()` 使 `LlmRunner` 在单次唤醒的每一步前实时拉取新入队消息，确保 `budget.warning` 立即送达模型（`4eb460b`）。
- **工作区边界收敛**：`workspace.*` 工具屏蔽 `.claw` 目录，防止模型将临时脚本写入运行账本（`4eb460b`）。
- **提示词收敛**：更新 `src/prompts/prime.txt`，明确按任务体量核验后及时调用 `org.complete`，减少无效自检循环（`4eb460b`）。

## 0.0.1 (2026-12-01)

- 初始可运行 MVP：薄内核调度、动态递归分权、OpenAI 兼容工具循环、故障恢复、预算止损、重试与独立运行账本（`98d0eb9`、`170a54a`）。
