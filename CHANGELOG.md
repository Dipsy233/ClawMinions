# Changelog

按真实黑盒测试反馈持续迭代。自 `0.0.3` 起，每次修复合并至 `main` 时递增修订号并同步打 Git Tag（`v0.0.x`）。

## 0.0.7 (2026-12-02)

- **能力驱动的通用分层系统提示词（`buildSystemPrompt`）**：
  - 将原先集中在 `prime.txt` 且偏代码/单测场景的分工与工具规则拆解为「极简入口身份 + 运行时按能力动态拼装的去领域化通用协议」：`src/prompts/prime.txt` 仅保留初始总包身份定位；`LlmRunner` 导出 `buildSystemPrompt`，按成员实际持有的能力子集按需注入 `Runtime`、`Delegation`、`Workspace`、`Reporting`/`Delivery`、`Clarification`、`Snapshots` 协议块。
  - **多级递归自动继承 & 一线执行零冗余**：任何层级持有 `org.spawn`/`org.configure` 的管理者都自动获得通用分权与并行吞吐策略（1–2 步轻摸底、独立单元尽早并发并同轮合并 `org.spawn` + `org.wait`、下放 `delegable: true` 与 `yield: true` 汇报约定），不再依赖用户提示词或上级重复粘贴；无委派/交付/快照权限的一线成员不支付无关协议 Token（实测 step-1 仅约 1.6k–1.9k tokens）。
  - **KV Prefix Cache 友好排布与去重**：将静态协议与半静态能力/模型别名列表统一前置，把每步变化的 `Live teammates` 与 `Final step` 置放末尾，并移除 CLI 在初始指令里重复拼接的 `Configured model aliases`。

## 0.0.6 (2026-12-02)

- **多级递归 `org.wait` 与 `waiting` 状态**：为调用 `org.wait` 的成员引入显式 `waiting` 状态（`org.list`、`Live teammates` 与死锁花名册均可见其等待对象），修复二级域负责人递归派发三级子成员并调用 `org.wait` 时误变 `idle` 导致上级总包被提前唤醒的缺陷。
- **递归分权模型别名校验与自动透传**：`RuntimeOptions` 新增可选 `validModels`（CLI 自动传入全部配置别名），在 `start`/`spawn`/`configure` 阶段即时拦截拼错或未配置的模型别名而不浪费 `maxMinions` 额度与失败唤醒；`LlmRunner` 为所有具备 `org.spawn`/`org.configure` 能力的成员（含递归创建的二级主管）自动注入 `Available model aliases` 列表。

## 0.0.5 (2026-12-02)

- **批量局部编辑**：`workspace.edit` 支持 `edits[]` 数组在单次调用中按顺序完成同一文件的多处局部替换（内存原子应用，任一项失败不写入残缺文件），兼容原有单次 `oldText`/`newText` 参数与 CRLF/LF 换行保持，减少整文件 `workspace.write` 重写带来的双倍 Token 开销。
- **精细化预算预警与末步提示**：`Runtime` 跟踪最近单次模型请求 Token 消耗，在 `budget.warning` 中明确剩余额度与末步风险（当剩余额度接近单步消耗时提示在本回复内合并收尾写入与 `org.complete`）；当总包正在 `org.wait` 等待活跃子成员时，预算预警先直达运行中子成员并排队待总包落定后一并送达，避免提前唤醒空耗；默认 `maxTokens` 调整为 `250000`（适配多成员并行场景），CLI 新增 `--max-tokens N` 单次覆盖选项；`LlmRunner` 在单次 wake 到达最后一步（`maxSteps`）时附加末步提醒。
- **长上下文线级折叠**：`LlmRunner` 新增确定性 `compactWireHistory`（仅在历史超过 80k 字符时触发，不影响常规运行的提示词前缀缓存），将较早的大段 `tool` 返回折叠为头尾摘要，完整保留 `tool_call_id` 配对与持久化历史。
- **工具描述瘦身、可读 Wire 名称与上下文减噪**：`OpenAIAdapter` 将含点号工具名优先映射为可读短名（如 `workspace.read` → `workspace__read`，仅在碰撞或超长时回退 SHA-256 哈希），消除模型偶发拼错 61 位哈希并降低每步 Token 开销；精简工作区与组织工具描述；`LlmRunner` 为持有 `org.spawn` / `org.configure` 的成员直接提供 `Delegable capabilities` 单行清单，且按成员是否持有 `org.send` 动态调整 `PROTOCOL` 与预警提示；`org.wait` 在无显式汇报时附带成员最终回复摘要。

## 0.0.4 (2026-12-02)

- **工作区工具与 Windows Shell 体验**：
  - `workspace.shell` 在 Windows 下优先解析 Git Bash（含 `MSYS_NO_PATHCONV=1`），其次 PowerShell（UTF-8 输出编码），最后回退 `cmd.exe`，并在工具描述中明确告知当前 OS 与 Shell，消除真实测试中反复踩坑 `cmd.exe` 引号/多行命令/GBK 乱码的无效轮次。
  - 新增零依赖 `workspace.search`（字面量/正则、忽略 `.git`/`.claw`/`node_modules`/二进制文件，输出 `path:line: text`）。
  - `workspace.read` 输出 1-based 行号（`N| text`）并修正越过 EOF 时的 `endLine`；`workspace.write` / `workspace.edit` 返回写入后的总行数 `lines`；`workspace.list` 移除重复的 `content` 字段以节省约一半列表 Token；`workspace.edit` 容忍 CRLF/LF 差异并保留原文件换行符，同时对同路径并发写入/编辑按内存队列串行化；越界路径报错明确提示使用工作区相对路径。
- **推理模型适配与诊断降噪**：
  - `OpenAIAdapter` 在 SSE 与非流式响应中提取 `reasoning_content`（或 `reasoning`），并在同一轮多步工具调用内原样回传（跨轮次自动丢弃以控成本），避免 DeepSeek 等推理模型每步丢失思维链。
  - 将 HTML 形态的网关错误页（如 Cloudflare 524）提炼为简洁单行诊断文本，不再将大段 HTML/CSS 塞入错误日志与上级通知。
- **中途可观测性与协作减噪**：
  - `RunnerContext` 新增 `checkpoint()` 与 `teamSummary()`：`LlmRunner` 每完成一步工具调用即持久化历史到 `state.json`（超时/中断不再丢失对话记录），并在存在其他存活成员时于系统上下文附带单行 `Live teammates` 摘要；`tool.complete`/`tool.error` 记录参数预览。
  - CLI 同时监听 `SIGTERM` 与 `SIGINT`，并增强 `--verbose` 输出（显示步数、Token、耗时与工具名/错误）。
  - 新增可选聚合等待能力 `org.wait`（等待指定成员或全部活跃直接子成员汇报/结束后一次性批量唤醒，失败或系统预警立即打断）及 `org.send({ yield: true })`（汇报后立即休眠省去尾随空步骤）；`org.spawn` / `org.configure` 省略 `delegable` 默认按 `false` 处理（并容忍简写能力名字符串）；`org.send` 返回 `recipientStatus`（`waking` / `running` / `queued`）；`budget.warning` 同步提醒运行中的子成员及时收尾汇报；更新 `PROTOCOL` 与 `prime.txt` 减少冗余重写与 Shell 复验。

## 0.0.3 (2026-12-02)

- **SSE 流式请求**：`OpenAIAdapter` 默认启用 `stream: true`（含 `stream_options.include_usage`）并支持 `stream: false` 与 JSON 自动回退，解决长响应触发上游网关 `HTTP 524` 超时问题（`32ba928`）。
- **版本化基线**：`package.json` 版本统一调整为 `0.0.3` 并建立变更日志与 Tag 约定，配合黑盒测试报告按版本回溯对比。

## 0.0.2 (2026-12-02)

- **唤醒内实时预警**：`RunnerContext.drainMessages()` 使 `LlmRunner` 在单次唤醒的每一步前实时拉取新入队消息，确保 `budget.warning` 立即送达模型（`4eb460b`）。
- **工作区边界收敛**：`workspace.*` 工具屏蔽 `.claw` 目录，防止模型将临时脚本写入运行账本（`4eb460b`）。
- **提示词收敛**：更新 `src/prompts/prime.txt`，明确按任务体量核验后及时调用 `org.complete`，减少无效自检循环（`4eb460b`）。

## 0.0.1 (2026-12-01)

- 初始可运行 MVP：薄内核调度、动态递归分权、OpenAI 兼容工具循环、故障恢复、预算止损、重试与独立运行账本（`98d0eb9`、`170a54a`）。
