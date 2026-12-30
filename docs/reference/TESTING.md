# 测试覆盖与验证边界

当前自动化测试共 **579 项**根单测（81 个文件；Windows 实测 578 项通过、跳过 1 项 npm 符号链接渠道识别）+ **99 项**桌面桥接与组件回归（21 个文件）+ **53 项**移动端单测（11 个文件）+ **88 项**Playwright E2E 回归（20 个 spec 文件，含 LAN 移动网页）。验收以退出码 `0` 与完整的零失败汇总为准。全部基于本地文件系统、Shell/Git 或本地假 HTTP 服务运行，**无需真实 API Key**。
测试目录与源码层一一对应：`tests/core/`、`tests/capabilities/`、`tests/runtime/`、`tests/runners/`、`tests/frontend/`、`tests/cli/`、`tests/debug/`、`tests/config/`、`tests/shared/`。新增测试请放入对应层目录，不要平铺在 `tests/` 根下。

---

## Debug

**只验证后端逻辑**：安装依赖后运行 `npm test -- tests/debug`。用临时工作区和本地 HTTP 服务给出可重复的模型响应；配置、模型适配器、`LlmRunner`、工具授权、调度、持久化与恢复均走生产实现。不需要先编译 CLI，也不用抓取终端文本。

**手动调试**：准备独立工作区和[模型配置](CLI_CONFIG.md#3-配置体系与默认值)。下列命令使用配置中的真实端点，可能产生费用；工具会实际改文件或执行命令，Debug 不是沙箱。

```powershell
npm run -s debug -- --workspace ./scratch --config ./model.json "你的目标"
npm run -s debug -- --workspace ./scratch --config ./model.json --resume latest --events "补充输入"
```

第二条恢复最近一次运行，也可用首轮返回的 `runId` 替代 `latest`。`--config` 相对进程当前目录；省略时使用全局与工作区配置，可用 `--model` 选择模型组。用 `--max-tokens` 覆盖预算（`0` 不限）。`-s` 关闭 npm 横幅；[调试脚本](../../scripts/dev/debug.ts) 向 stdout 写一行 JSON 结果，`--events` 另在结果前逐行写事件元数据（跳过 `ephemeral`，不输出原始 `data`）。退出码 `0` 表示 `completed`，`2` 表示 `waiting` 或 `stopped`，启动或参数错误返回 `1` 并写 stderr。

**编写回归**：直接调用 [Debug API](../../src/debug/index.ts)，不要 `spawn` CLI、伪造 TTY 或解析 stdout。离线用例可参考[会话测试](../../tests/debug/session.test.ts)，复用[本地模型端点](../../tests/helpers/chat-endpoint.ts)。以下为构建后在项目根目录执行的 ESM 示例（仓内测试从 `../../src/debug/index.js` 导入）。

```js
import { openDebugSession } from 'clawminions/debug';

const session = await openDebugSession({ workspace: './scratch', configPath: './model.json' });
const off = session.onEvent(event => console.log(event.type));
try {
  const first = await session.run('你的目标');
  console.log(first.status, first.messages, first.runDir);
  if (first.status === 'completed') {
    const next = await session.resume(first.runId, '补充输入');
    console.log(next.status, next.messages);
  }
} finally {
  off();
  await session.close();
}
```

- 同一会话串行调用 `run` / `resume`。用 `status` 判断结算；用 `messages` 断言**本轮新增**的用户收件，不把模型草稿或最后一条文本当成交付。用 `runDir` 核对[事件与累计账本](TELEMETRY_TRACE.md)。
- 续跑时 `completed` 须提供追问，`waiting` 须回答问题，`stopped` 可不传输入直接重试。测试冷恢复时先关闭，再用相同工作区新开会话并传原 `runId`。
- 运行中用 `send(content, target?)` 注入消息或 `stop(reason?)` 中止。`onEvent` 提供含实时流的完整事件副本，可能有敏感数据；同步回调异常会被隔离，建议收集后再断言。`close()` 可重复调用，关闭前会中止活跃轮次并等待清理。
- 参数、退出码、`--plain` 文案、TTY 选择和 bundle 仍由 `tests/cli/` 验证。调度机制由 `tests/core/` 与 `tests/runtime/` 中的确定性 Runner 回归覆盖。

---

## 1. 自动化测试清单

| 测试文件 | 数量 | 核心覆盖范围 |
| :--- | ---: | :--- |
| [`tests/runtime/ai-ergonomics-regressions.test.ts`](../../tests/runtime/ai-ergonomics-regressions.test.ts) | 4 | 验收门稳定前缀、延迟能力激活提示、只读工具并行策略；显式 `readOnly:false` 优先于工具名称推断 |
| [`tests/runtime/batch-a-reliability.test.ts`](../../tests/runtime/batch-a-reliability.test.ts) | 5 | `OpenAIAdapter` 退避封顶与 `Retry-After`、摘要禁用深度思考、软预算下压缩及步数热更新、模型同步和别名迁移、等待结算不泄露长篇私有文本 |
| [`tests/runtime/compact.test.ts`](../../tests/runtime/compact.test.ts) | 18 | `compact.json` 覆盖、窗口/次数触发、256K 文本与文件读取压缩、自动压缩不吞噬业务 `maxSteps` 配额、增量摘要、跨进程校验与四协议限额、排队与手动压缩预算复核、异常/取消计费去重、供应商暂停不覆盖旧摘要；四协议摘要输出受规划与模型上限共同约束；窗口触发前计入保留正文 |
| [`tests/runtime/compact-and-runner-fixes.test.ts`](../../tests/runtime/compact-and-runner-fixes.test.ts) | 3 | 非相邻重复读取仍执行、整批相邻调用停滞判断与新邮件重置、折叠写入参数只描述输入大小而非执行成功 |
| [`tests/runtime/composition.test.ts`](../../tests/runtime/composition.test.ts) | 22 | `FileTelemetry` 账本/缓存折扣/单价、`loadConfig` 校验、MCP 桥接、`bundle` 延迟激活与完整转授、`writablePaths` 拦截、`seedFiles`、`trace`、`WorkspaceTracker.recordDelete` 与 `scope:"target"` 局部恢复、`DEFAULT_PRIME_PROMPT` 一致性 |
| [`tests/runtime/concurrency-adapter.test.ts`](../../tests/runtime/concurrency-adapter.test.ts) | 8 | `ConcurrencyModelAdapter` FIFO 并发、`ProviderCooldownGate` 429 共享退避闸、`AbortSignal` 与热更新、排队通知异常回收；重试释放并重新申请并发槽 |
| [`tests/runtime/error-routing-and-handles.test.ts`](../../tests/runtime/error-routing-and-handles.test.ts) | 4 | L1/L2/L3 三层错误分流与熔断去重、`rosterText` 防泄露、活成员重名校验与 Handle-First 去 ID 化 |
| [`tests/runtime/image-tool.test.ts`](../../tests/runtime/image-tool.test.ts) | 3 | `read` 持久化惰性 `image_ref` 与四协议临场水合、用户/队友惰性 `[Attachments]` 信封（事件与 `state.json` 零 base64）及缺失图片降级、`compactWireHistory` 媒体窗口折叠与 `planCompact` 压缩 |
| [`tests/runtime/mcp-and-skills-fixes.test.ts`](../../tests/runtime/mcp-and-skills-fixes.test.ts) | 9 | MCP 多行 SSE、响应 ID 校验、取消与关闭、stdio 分帧与长度限制；仅手动技能隔离、插件脚手架并发创建、资源重载与关闭串行化；同页、跨页与跨服务的工具名冲突 |
| [`tests/runtime/member-controls.test.ts`](../../tests/runtime/member-controls.test.ts) | 4 | `stopMinion` 单成员中止、`retryMinion` 零污染原地重试、`continueRun({ onlyTarget })` 与 `compactMinion` 手动压缩/续跑 |
| [`tests/runtime/model-boundary.test.ts`](../../tests/runtime/model-boundary.test.ts) | 4 | 供应商续写与不一致的工具终态、异常终帧不执行 `sleep`、媒体降级、推理重放不跨 wake、Anthropic 纯文本后续请求 |
| [`tests/runtime/model-message.test.ts`](../../tests/runtime/model-message.test.ts) | 2 | 私有文本与显式用户消息分离；不推断交付成员 |
| [`tests/runtime/model-sse.test.ts`](../../tests/runtime/model-sse.test.ts) | 14 | 四协议 SSE 完成状态、提前 EOF 拒绝与重试、失败帧、reader 清理、重试耗尽、空响应重试与 Responses 扁平错误帧 |
| [`tests/runtime/model.test.ts`](../../tests/runtime/model.test.ts) | 34 | 四大协议假 HTTP/SSE 往返、混编团队、跨步推理签名重放、流假死/退避重试、`length` 截断自愈、多模态、云端缓存归一、静态前缀/步长折叠与有界只读并发 |
| [`tests/runtime/recovery.test.ts`](../../tests/runtime/recovery.test.ts) | 35 | 未确认领取消息与 checkpoint/压缩后的崩溃恢复、worker 续跑及依赖等待、失败交还与 `dead_letter`、`stalled`/`error_loop`/`max_steps` 暂停、`hire` 互通/`brief`/`stepBack`、`waitFor`/`waitMode` 结算、`recursive` 退役、`hydrate`/`continueRun` 与 `0.2x` 缓存预算 |
| [`tests/runtime/runner-wake-control.test.ts`](../../tests/runtime/runner-wake-control.test.ts) | 13 | 自定义发送工具隔离、一次临时提醒、补救停滞与重置。场景 A：工具执行中来信按 FIFO 进入同一 wake；私有文本、空响应与停滞/步数上限不触发正常 sleep |
| [`tests/runtime/sse-and-snapshot-integrity.test.ts`](../../tests/runtime/sse-and-snapshot-integrity.test.ts) | 7 | SSE 跨块 UTF-8、换行、多行事件与相邻 JSON 帧、Responses 错误取消和 Gemini 末帧校验；`git-shadow` 原始字节哈希、恢复前完整性预检及硬链接隔离 |
| [`tests/runtime/step-context-hygiene.test.ts`](../../tests/runtime/step-context-hygiene.test.ts) | 5 | `[Runtime status]` 仅附 wire 尾不污染历史、验收门变更持续附在请求末尾直到恢复原值、`capacityStatusText` 去调度细节与阈值化、`buildTeamSummary` 按角色裁剪与 `read` 工具名 |
| [`tests/runtime/telemetry-meta-and-metrics.test.ts`](../../tests/runtime/telemetry-meta-and-metrics.test.ts) | 7 | 紧凑 `state.json` + `runId` 一致性、原子 `meta.json` + 异步缓冲 JSONL 刷盘、`peakActiveMinions`/`peakInflightRequests` 拆分与无 `org.complete` 门禁文案 |
| [`tests/runtime/send-stop.test.ts`](../../tests/runtime/send-stop.test.ts) | 4 | 组合休眠的收信顺序、再唤醒、等待结算、并发屏障与取消 |
| [`tests/runtime/team-draft.test.ts`](../../tests/runtime/team-draft.test.ts) | 1 | 领队让位，成员原文转发后静默收尾，定向追问唤醒收件成员 |
| [`tests/runners/send-draft.test.ts`](../../tests/runners/send-draft.test.ts) | 9 | 单次草稿、收件与故障交错、原文保真、群发、组合休眠、权限和跨轮隔离 |
| [`tests/runners/send-stop.test.ts`](../../tests/runners/send-stop.test.ts) | 5 | `send.sleep` 权限与参数校验、混合目标、失败保护、独立休眠与默认继续 |
| [`tests/runners/project-review-runtime.test.ts`](../../tests/runners/project-review-runtime.test.ts) | 7 | 每次发送前的实时预算/取消门禁、嵌套并发槽、稳定重试 body/cache、普通适配器与常规/压缩请求退避预算 |
| [`tests/runners/send-sleep.test.ts`](../../tests/runners/send-sleep.test.ts) | 4 | 同批投递后休眠、错误阻止休眠、纠正与并发收信 |
| [`tests/runners/runner-prompt.test.ts`](../../tests/runners/runner-prompt.test.ts) | 7 | 系统提示与动态上下文隔离、组织工具约束 |
| [`tests/frontend/attachments-cli-tui.test.ts`](../../tests/frontend/attachments-cli-tui.test.ts) | 3 | CLI 可重复 `--attach` 启动/续跑惰性暂存、`parseAttachments` 剥离 `data:` URI 与 `RunView`/`hydrateFromState` 附件投影、TUI `/attach`、`/paste`、拖入路径识别与芯片渲染 |
| [`tests/frontend/audit-runtime-resume.test.ts`](../../tests/frontend/audit-runtime-resume.test.ts) | 1 | resume 重建运行状态与重试队列，不注入聊天消息 |
| [`tests/frontend/conversation-history.test.ts`](../../tests/frontend/conversation-history.test.ts) | 6 | mailbox send 与会话历史投影、assistant prose 私有化、正常 sleep / abnormal wake end 状态投影、历史有界裁剪 |
| [`tests/frontend/member-profile.test.ts`](../../tests/frontend/member-profile.test.ts) | 1 | 原始指令在配置变更与状态水合后保真 |
| [`tests/frontend/model-fetch.test.ts`](../../tests/frontend/model-fetch.test.ts) | 3 | `PluginRegistry.setModelFetch` 链式包裹/构造异常隔离/事务回滚/重置、`OpenAIAdapter` 自定义 `fetch` 非流式与 SSE 增量及 `setModels` 保留、CLI 插件禁用后自动还原 `globalThis.fetch` |
| [`tests/frontend/plugins.test.ts`](../../tests/frontend/plugins.test.ts) | 10 | `loadPluginModule`/`PluginRegistry`、目录清单元数据、事务回滚与归属追踪、声明式 UI 贡献、双层 `plugin-configs` 校验/脱敏、脚手架安全、`onState` 接线、项目级禁用切换与 `/reload` 热重载；同名替换等待清理、重载后缺失快照模式不降级 |
| [`tests/frontend/stall-reasons.test.ts`](../../tests/frontend/stall-reasons.test.ts) | 8 | 中断/卡死原因诊断映射与 i18n 文案输出 |
| [`tests/frontend/throughput.test.ts`](../../tests/frontend/throughput.test.ts) | 5 | 团队错峰并发同窗、启动时长与衰减、长请求无完成尖峰、等待/停止/续跑计时、最终失败用量与回放去重、分片无关估算 |
| [`tests/frontend/tui.test.ts`](../../tests/frontend/tui.test.ts) | 20 | 跨块按键、粘贴与 ESC 派发、4 主题与确定性头像、Store/4 面板列宽对齐、真实账本 `watch --dump`、运行中与完成后的品牌船帧、中英文文案包、`inline` 滚动区与 `/` 命令、未设单价提示与 `ephemeral` 流过滤；焦点变化与同步快照顺序、预算不重复累加、显示参数按字段覆盖；历史问题与通知无装饰标签，正文与答复路由保留 |
| [`tests/frontend/tui-width.test.ts`](../../tests/frontend/tui-width.test.ts) | 4 | ASCII 快路径、CJK/全半角/组合音标与颜文字 3 列宽对齐、BMP `Emoji_Presentation`/ZWJ/VS15/VS16/肤色/键帽/旗帜 2 列宽及未闭合 ANSI/OSC 转义清洗截断回归 |
| [`tests/core/architecture-boundaries.test.ts`](../../tests/core/architecture-boundaries.test.ts) | 2 | 静态源码扫描与 SDK、前端别名、TSX 负例：`src/backend/` 与 `src/debug/` 不依赖 CLI/TUI，`src/core/` 零外部与跨层依赖、`src/shared/view/` 零跨层与零内置包依赖、全仓跨模块严格经由公开 `index.ts` barrel 或 `src/shared/*` 导入 |
| [`tests/core/collaboration-invariants.test.ts`](../../tests/core/collaboration-invariants.test.ts) | 20 | 旧组织授权迁移、场景 B 的等待与 FIFO 投递、运行阶段、收敛、发送原子性、等待拓扑、内部 ID 和增量转授。默认 `sleep` 和 `send` 的递归建队、授权替换、旧档恢复与自定义宿主边界，默认发信的转授和联系权隔离；用户文件增量不丢路径、成员摘要延后未展示项 |
| [`tests/core/failure-control.test.ts`](../../tests/core/failure-control.test.ts) | 9 | 异常或停止后仅交还未持久化的消息、重试不绕过等待、软预算提示不重复触发回复 |
| [`tests/core/hydrate-and-limits-atomicity.test.ts`](../../tests/core/hydrate-and-limits-atomicity.test.ts) | 5 | `hydrate` 校验 ID 与管理链并支持乱序团队、`updateConfig` 原子校验与持久化、提高并发上限立即调度、`onCreated` 抛错时回滚整批招募；热更新副本隔离 |
| [`tests/core/hydrate.test.ts`](../../tests/core/hydrate.test.ts) | 10 | 重启后恢复排队重试、定向续跑隔离、部分等待进度、旧快照迁移、死信去重；按收件人恢复文件增量 |
| [`tests/core/runtime-audit-regressions.test.ts`](../../tests/core/runtime-audit-regressions.test.ts) | 5 | 事件缓冲写入、管理者故障通知、压缩期间暂停/重置/裁撤保护 |
| [`tests/core/runtime.test.ts`](../../tests/core/runtime.test.ts) | 24 | 按名委派、等待结算去重与环检测原子性、动态递归委派、默认 `0` 上限、多级 `AcceptanceGate` 叠加、`delegable` 鉴权、邮箱并发、等待环检测、增量 `configure` 与 `manager` 移交、严格 Schema 占位容错、卡死原因诊断分类、`continueRun` 自定义 `warnTokens` 保真与门禁重置 `gate.updated` 事件 |
| [`tests/core/scheduling.test.ts`](../../tests/core/scheduling.test.ts) | 9 | 预算与睡眠竞态、无授权 `sleep` 不完成、停止后的用户消息隔离、过期上下文失效、同毫秒投递 FIFO |
| [`tests/core/user-contact.test.ts`](../../tests/core/user-contact.test.ts) | 5 | `"user"` 联系端点分享与自然收敛、`continueRun(targetId)` 定向续写、运行中消息建立回信联系、保留名 `"user"` 与隔离校验 |
| [`tests/core/wake-invariants.test.ts`](../../tests/core/wake-invariants.test.ts) | 12 | 场景 C/D：wake 凭证、紧接下一轮、失败挂起与恢复、下游等待、send/wait/sleep 双层授权；管理者退役后句柄更新、不改谱系与联系人 |
| [`tests/config/model-selection.test.ts`](../../tests/config/model-selection.test.ts) | 5 | 显式模型组不存在/空值报错、别名与大小写、默认回退、`--config` 与 `--model` 互斥 |
| [`tests/config/workspace-trust.test.ts`](../../tests/config/workspace-trust.test.ts) | 12 | 外置信任记录、批准/撤销与真实路径别名；项目插件/MCP 启动/重载门禁；本地 `.env` 来源隔离、宿主全局来源与 HOME/符号链接重叠 |
| [`tests/config/settings.test.ts`](../../tests/config/settings.test.ts) | 1 | 设置增量合并与原子写入清理 |
| [`tests/debug/ledger-recovery.test.ts`](../../tests/debug/ledger-recovery.test.ts) | 11 | 摘要过期/缺失 × 完成/崩溃的冷恢复对账、累计用量与阶段预算分离、旧检查点与 >4000 事件、坏尾行只读、历史费用不重算 |
| [`tests/debug/session.test.ts`](../../tests/debug/session.test.ts) | 6 | 领队可直接使用和转授工具，兼容旧档、自定义入口和冷恢复，原文交付后的静默追问，模型失败后重试与消息增量，成员直达与领队中转、用户实时消息，停止与关闭资源回收 |
| [`tests/debug/entry.test.ts`](../../tests/debug/entry.test.ts) | 1 | Debug 脚本 JSONL 事件、结果与错误出口 |
| [`tests/debug/telemetry-resume.test.ts`](../../tests/debug/telemetry-resume.test.ts) | 7 | 无尾 LF 完整事件与半截 UTF-8 崩溃尾部续写保护、不重写已换行历史、冷恢复保留 `meta.json` `createdAt`、`state`/`meta`/`summary` 原子重命名失败保原状与临时文件清理；观察者副本与排队落盘隔离 |
| [`tests/cli/args-and-lifecycle.test.ts`](../../tests/cli/args-and-lifecycle.test.ts) | 9 | `--workspace`/`--config`/`--log`/`--html` 按 `cwd` 独立解析、数值参数校验、只读账本观察与视图导出、已移除播放参数拒绝、Windows 原子替换重试；TUI 启动与提交并发失败时的错误优先级、取消与资源释放、终端接管时机及插件首帧回放 |
| [`tests/cli/build-cache.test.mjs`](../../tests/cli/build-cache.test.mjs) | 2 | CLI 与 release 共用缓存，依赖锁变化、产物缺失、损坏标记的失效与写失败清理 |
| [`tests/cli/cli.test.ts`](../../tests/cli/cli.test.ts) | 6 | 编译后 CLI 输出、`resume`、`--log`、`trace`、`--opt=value`/`--`/`.env`、`CliRuntimeBridge` 首帧回放与多会话保活切换、`continueRun(targetId)`、缺凭据不建 `.clawminions` |
| [`tests/cli/headless-runner.test.ts`](../../tests/cli/headless-runner.test.ts) | 1 | 非交互续跑仅输出本轮新增的用户信件，保留多条消息和停止原因 |
| [`tests/cli/concurrency-and-cursor.test.ts`](../../tests/cli/concurrency-and-cursor.test.ts) | 3 | 插件自定义适配器经 `ConcurrencyModelAdapter` 全局限流热更新、`getRunSnapshot.lastSeq` 与 `getRunEventsSince` 零盘增量、长日志有界恢复 |
| [`tests/cli/member-controls-bridge.test.ts`](../../tests/cli/member-controls-bridge.test.ts) | 10 | `CliRuntimeBridge` 单成员停止/重试/手动压缩与 `onlyTarget` 定向续跑、批量目标去重与拒绝无效目标、退出状态保真 |
| [`tests/cli/productization.test.ts`](../../tests/cli/productization.test.ts) | 7 | 双层 `~/.clawminions` + `.clawminions` 配置发现与迁移、零参待命 TUI（`/model`、`/skill:<name>`、`/trace`）、单文件 bundle 独立运行、顶层配置继承、旧 `.claw` 迁移与多层 `AGENTS.md` 合并 |
| [`tests/cli/profile-sync-limits-and-archive.test.ts`](../../tests/cli/profile-sync-limits-and-archive.test.ts) | 4 | `updateConfig` 模型广播与 `syncAllModels`、`hydrate` 失效别名迁移、`.clawrun.json` 归档导出/安全导入 |
| [`tests/cli/reconnect.test.ts`](../../tests/cli/reconnect.test.ts) | 1 | 待命发送明确失败、历史 running 快照恢复为 stopped、首条跟进到达模型并复用 run |
| [`tests/cli/run-locator.test.ts`](../../tests/cli/run-locator.test.ts) | 1 | `run-locator` 运行目录定位与解析 |
| [`tests/cli/runs-index-and-session-manager.test.ts`](../../tests/cli/runs-index-and-session-manager.test.ts) | 6 | `runs-index.json` 读写/续跑置顶/自动重建/分页过滤、`SessionManager` 温会话 LRU 回收、`ProfileStore` 与 `RunView` 并发指标拆分、工作区迁移与并发索引更新 |
| [`tests/cli/session-lifecycle-gc.test.ts`](../../tests/cli/session-lifecycle-gc.test.ts) | 10 | 移除与驱逐等待运行及落盘完成、初始化或提示词加载失败不改历史或索引、手动压缩取消、别名共用单写者、恢复与停止期间保护历史及焦点、GC 仅报告并移除成功删除项的索引 |
| [`tests/cli/session-observer-isolation.test.ts`](../../tests/cli/session-observer-isolation.test.ts) | 1 | 插件与 UI 观察者隔离，回放、续跑与索引不受回调写入影响 |
| [`tests/cli/session-reload-and-fast-ready.test.ts`](../../tests/cli/session-reload-and-fast-ready.test.ts) | 3 | 多会话 `reloadResources`/`toggleResource` 同步、`exportTraceReport(runId)` 与 `deferMcp` 异步就绪；启动预算在重载与无关配置保存后仍生效 |
| [`tests/cli/release-chain.test.ts`](../../tests/cli/release-chain.test.ts) | 5 | 规范 tag/version/SHA/dist-tag 一致、移动/删除 tag 拒绝、可复用发布链与 Chromium CI 契约（不实际发布） |
| [`tests/cli/update-integrity.test.ts`](../../tests/cli/update-integrity.test.ts) | 6 | npm/归档渠道与软链接识别、npm 不联网、缺失/错误摘要拒绝安装、checksum 清单解析与缺平台指引；软链接项在 Windows 跳过 |
| [`tests/cli/workspace-trust.test.ts`](../../tests/cli/workspace-trust.test.ts) | 4 | `trust` 状态/批准/撤销与参数错误、宿主目录不允许批准时的可行提示、不启动模型或写入项目 |
| [`tests/cli/update.test.ts`](../../tests/cli/update.test.ts) | 4 | SemVer 比较与资产匹配、GitHub Releases 404/最新/有更新/错误处理、`clawminions update` 下载解压安装、TUI 启动提醒与 `/update` 命令 |
| [`tests/capabilities/snapshot-concurrency.test.ts`](../../tests/capabilities/snapshot-concurrency.test.ts) | 2 | 工作区别名共享队列、快照采集与恢复串行化、失败后继续调度 |
| [`tests/capabilities/edit-and-shell-attribution.test.ts`](../../tests/capabilities/edit-and-shell-attribution.test.ts) | 7 | `findClosestLines` 多特征锚点与忽略短标点行、`edit` 失败 ±4 行上下文与唯一缩进回退、`read` 反转区间自动交换、`shell` `!prev` 归因修复；Git 初始化后重新探测归因基线 |
| [`tests/capabilities/ergonomic-tools.test.ts`](../../tests/capabilities/ergonomic-tools.test.ts) | 5 | 无点号短名与旧别名兼容、`edit` 模糊匹配与 `"N\| "` 误粘检测、`hire` 省略 `capabilities`、`send({ to })` 与未授权自纠提示 |
| [`tests/capabilities/workspace.test.ts`](../../tests/capabilities/workspace.test.ts) | 20 | 原子写、行号/模糊编辑、`Delta Read`、CRLF 归一、`search` 并发与忽略目录、`shell` ANSI 清洗与 Git 快速追踪、`git-shadow` 零拷贝快照/GC、CAS 冲突检测、PNG/JPEG/GIF/WebP 尺寸解析与内容寻址暂存及 `attachment://` 受控去重读取、真实路径写域与 CAS、模糊编辑保真、跨块 CRLF |
| [`tests/capabilities/workspace-mutations.test.ts`](../../tests/capabilities/workspace-mutations.test.ts) | 4 | Windows `rename` 有界重试与失败/取消清理、`edit` 严格 UTF-8 校验与首行 BOM 保留、仅 `ENOENT` 视为缺失及重建 CAS、`shell` 写入图片不算已读 |
| [`tests/capabilities/org/communication.test.ts`](../../tests/capabilities/org/communication.test.ts) | 5 | `send` 默认仅入箱，`sleep` 显式结束，`wait` 空列表等待直接子成员，`configure.addContacts` 双向连通与授权边界，`restore` 拒绝空 `paths`/已退役目标并保留路径空白拼写 |
| [`tests/capabilities/org/grants.test.ts`](../../tests/capabilities/org/grants.test.ts) | 2 | `hire` 预载前拒绝无 `waitFor` 的 `standby` 成员个体 `seedFiles` 与非法授权字段，`configure.addCapabilities` 去重合并并保留 `bundle:` 展开与既有 `delegable` |
| [`tests/capabilities/org/restore.test.ts`](../../tests/capabilities/org/restore.test.ts) | 2 | `restore` 副作用前对全量/显式 `paths`/`scope:"target"` 预检调用者 `writablePaths` 与 `AcceptanceGate.protectedPaths`、校验符号链接真实目标并按真实身份失效 CAS（保留队友过期读冲突检测） |
| [`tests/shared/project-review-model-retry.test.ts`](../../tests/shared/project-review-model-retry.test.ts) | 3 | 常规/压缩 SSE 断流重试清节流 timer/buffer、工具与推理预览重置、按 requestId 隔离 |
| [`tests/shared/touched-files.test.ts`](../../tests/shared/touched-files.test.ts) | 3 | 写入证据、失败事件过滤、区分会话文件与成员归属 |
| [`desktop/bridge/attachments.test.mjs`](../../desktop/bridge/attachments.test.mjs) | 5 | PNG/JPEG/GIF/WebP 二进制头与宽高解析、内容寻址暂存与工作区零拷贝引用、LAN `POST /v1/attachments` 二进制上传与 `GET /v1/attachments/:id` 鉴权/`ETag` 304 缓存及路径穿越拦截；按内容暂存无后缀和后缀不符的工作区图片 |
| [`desktop/bridge/audit-projector.test.mjs`](../../desktop/bridge/audit-projector.test.mjs) | 1 | LAN 恢复与验收门事件投影 |
| [`desktop/bridge/context-display.test.mjs`](../../desktop/bridge/context-display.test.mjs) | 5 | 真实事件与组件上下文占用显示、有窗口占比、缺窗口显示 token、模型窗口隔离；跨工作区和会话草稿隔离、预览订阅与重连 |
| [`desktop/bridge/delivery-evidence.test.mjs`](../../desktop/bridge/delivery-evidence.test.mjs) | 2 | 含问号的用户收件不升格为提问或交付信号 |
| [`desktop/bridge/directed-messaging.test.mjs`](../../desktop/bridge/directed-messaging.test.mjs) | 3 | 桌面目标解析、完成后成员房间输入/退役及无原生桥接时只读边界、NDJSON 桥接 `targetId`/`targetIds`/`maxTokens` 透传与批量投递校验 |
| [`desktop/bridge/frontend-finalization.test.mjs`](../../desktop/bridge/frontend-finalization.test.mjs) | 2 | 流式 tick 缓存命中不扫旧消息、工具原地完成/思考删除与快照替换失效、用户收件筛选；二维码静态网页白名单、同源配对、未授权 API 与恶意 Origin 拦截 |
| [`desktop/bridge/group-send-identity.test.mjs`](../../desktop/bridge/group-send-identity.test.mjs) | 7 | 连续多收件人群发合并（用户/成员、批次窗口、成员筛选收敛）、`@` 别名分词（含全角/@邮箱/@词内截断防护）、身份目录稳定性与团队聊天气泡身份胶囊 SSR；实时气泡不显示装饰徽标，保留姓名、原文、收件路由、真实警告/错误与私有草稿标识；用户收件筛选仅匹配实际发给 `user` 的消息 |
| [`desktop/bridge/host-and-lan-fixes.test.mjs`](../../desktop/bridge/host-and-lan-fixes.test.mjs) | 3 | 工作进程退出前处理尾部响应、崩溃隔离与有界关闭；LAN 快照在异步读取前固定序号、识别 `since=0` 游标断档；桌面与 LAN 使用 SDK `APP_VERSION` |
| [`desktop/bridge/lan-integration.test.mjs`](../../desktop/bridge/lan-integration.test.mjs) | 6 | 真实 NDJSON 桥接 + LAN 集成、待命态、设置 RPC 脱敏与保密钥、无状态 per-run 隔离与 `subscribeRun` 过滤/间隙补发/产物隔离，以及单成员控制与归档导入导出路由 |
| [`desktop/bridge/lan-projector.test.mjs`](../../desktop/bridge/lan-projector.test.mjs) | 6 | LAN 仅保留压缩标记，保留 wake、等待、失败与邮箱字段 |
| [`desktop/bridge/lan-server.test.mjs`](../../desktop/bridge/lan-server.test.mjs) | 10 | 持久化偏好、异常地址与端口冲突、LAN 认证/CORS/配对/幂等/产物边界、per-run `bridge_error`/`run_deleted`、跳 `model.delta` 入环与游标溢出 `resync_required` |
| [`desktop/bridge/member-profile.test.mjs`](../../desktop/bridge/member-profile.test.mjs) | 2 | 历史原文、预览与当前提示词回退；限制 LAN 可见字段 |
| [`desktop/bridge/model-profile-add.test.mjs`](../../desktop/bridge/model-profile-add.test.mjs) | 3 | 已保存/空列表添加入口、加载与忙碌状态 |
| [`desktop/bridge/model-profile-roundtrip.test.mjs`](../../desktop/bridge/model-profile-roundtrip.test.mjs) | 4 | 双端模型组往返、继承与显式覆盖、跨协议地址和 LAN 私有字段保留 |
| [`desktop/bridge/multi-workspace-host.test.mjs`](../../desktop/bridge/multi-workspace-host.test.mjs) | 6 | 长期 Host + 多工作区端到端验收：Host 重启恢复网卡、端口与已授权设备，待机登记历史工作区、PC 切工作区保活 Host/LAN/SSE、PC 与手机跨工作区并行操作、跨工作区同名 `runId` 全链路隔离与 LAN 安全边界拦截 |
| [`desktop/bridge/plugins-bridge.test.mjs`](../../desktop/bridge/plugins-bridge.test.mjs) | 7 | 插件 `configDraft` 7 字段校验往返与 JSON 格式化、`ExtensionsModal` SSR（含 `modelFetch` 钩子）、`extensions.css` 级联顺序防回归、LAN 投影脱敏（含代理凭据 URL）与敏感 RPC 403 拦截、桌面桥接路由及真实 `dist/` SDK 脚手架/配置/命令/开关端到端 |
| [`desktop/bridge/reconnect.test.mjs`](../../desktop/bridge/reconnect.test.mjs) | 10 | 重连恢复门禁、严格 `runId` 隔离防空画布强切、`autoFollowDmTarget`、桌面偏好持久化与 `ScrollFollowState` 流式不劫持上滚脱离；成员列表位置默认值、合法值、稀疏项目覆盖、工作区切换与重置；全局/项目旧成员栏样式等偏好清理、其他设置保留及中性 DOM 属性 |
| [`desktop/bridge/settings-scope-ui.test.mjs`](../../desktop/bridge/settings-scope-ui.test.mjs) | 3 | 作用域默认值、可用性与继承 RPC 参数 |
| [`desktop/bridge/settings-scope.test.mjs`](../../desktop/bridge/settings-scope.test.mjs) | 1 | 多工作区真实 SDK：预算、压缩、模型、资源分层写入与继承；清空预算后恢复继承、保留显式禁用警戒 |
| [`desktop/bridge/web-finalization.test.mjs`](../../desktop/bridge/web-finalization.test.mjs) | 10 | 活动与等待、合并问题、增量投影和快照缓存失效、桌面/移动共用安全 GFM、完整流式草稿、桌面二进制媒体通道、完整 Diff 分页、多端问题回答 claim 并发门禁及模型配置合并 |
| [`desktop/bridge/workspace-history.test.mjs`](../../desktop/bridge/workspace-history.test.mjs) | 3 | 分组分页、工作区标识与历史读取失败重试 |
| [`mobile/src/lib/chatControls.test.ts`](../../mobile/src/lib/chatControls.test.ts) | 4 | 收件人、上传期间问题身份校验、草稿隔离及已读位置 |
| [`mobile/src/lib/connection-ui.test.ts`](../../mobile/src/lib/connection-ui.test.ts) | 1 | 移动连接状态与提示 |
| [`mobile/src/lib/connection.test.ts`](../../mobile/src/lib/connection.test.ts) | 15 | 重开复用已保存授权与撤销后停止重试、SSE 断档重同步、过期回调隔离、授权失败与切换失败后恢复订阅；`disconnect` 取消待执行的重试并重置退避；LAN 回放与快照重叠的事件去重，保留临时帧和无序号帧，切换会话时重置去重游标；绑定工作区设置与切换后迟到结果隔离 |
| [`mobile/src/lib/finalization.test.ts`](../../mobile/src/lib/finalization.test.ts) | 3 | 真实 LAN 配置投影→表单→保存合并的高级参数保真；共享/TUI 等待链 DAG 与真环；跨电脑/工作区的完整草稿隔离与 Blob URL 释放 |
| [`mobile/src/lib/mentions.test.ts`](../../mobile/src/lib/mentions.test.ts) | 2 | 移动端群发合并（团队/成员房间收件人收敛）与 `@` 提及别名分词 |
| [`mobile/src/lib/modelDraft.test.ts`](../../mobile/src/lib/modelDraft.test.ts) | 4 | 模型草稿编辑与持久层边界 |
| [`mobile/src/lib/projectEvent.test.ts`](../../mobile/src/lib/projectEvent.test.ts) | 3 | 移动端事件投影；重连与切换会话时的文件归属 |
| [`mobile/src/lib/room-history.test.ts`](../../mobile/src/lib/room-history.test.ts) | 3 | 历史恢复、私有文本与显式用户收件区分 |
| [`mobile/src/lib/runtimeSnapshot.test.ts`](../../mobile/src/lib/runtimeSnapshot.test.ts) | 6 | 运行状态快照与消息投影 |
| [`mobile/src/lib/settings.test.ts`](../../mobile/src/lib/settings.test.ts) | 4 | 移动设置读写、旧成员栏样式等字段忽略与有效偏好保留、保存时清理、旧配色与头像回退、`orange` 色值及中性 DOM 属性与默认 `yellow` |
| [`mobile/src/lib/transport.test.ts`](../../mobile/src/lib/transport.test.ts) | 8 | 局域网传输与连接错误处理 |
| [`desktop/tests/client-review-artifacts.spec.ts`](../../desktop/tests/client-review-artifacts.spec.ts) | 3 | 移动产物目录 loading/error/空态/重试、旧列表与预览隔离、过期成功/失败结果丢弃 |
| [`desktop/tests/client-review-unread.spec.ts`](../../desktop/tests/client-review-unread.spec.ts) | 1 | 桌面产物阅读模式来信及切房保持未读，恢复可见聊天后清除 |
| [`desktop/tests/delivery.spec.ts`](../../desktop/tests/delivery.spec.ts) | 3 | 私有草稿与消息边界、窄/宽屏显式用户消息可读，不根据工具记录推断交付或附件 |
| [`desktop/tests/dialogs.spec.ts`](../../desktop/tests/dialogs.spec.ts) | 2 | 嵌套弹窗焦点、模型草稿和版本入口 |
| [`desktop/tests/diff-layout.spec.ts`](../../desktop/tests/diff-layout.spec.ts) | 4 | 单次操作预览与 Git 差异隔离、失败编辑与清单外文件、深浅主题下消息内和抽屉内 Diff 行高、高亮及长行横滚、预览与变更专注时保留阅读位置 |
| [`desktop/tests/finalization.spec.ts`](../../desktop/tests/finalization.spec.ts) | 3 | Chromium 桌面 GFM/引用/图片预览；大横图/竖图在聊天容器带 transform/contain 时仍覆盖窗口，调整窗口后等比完整显示、缩放复位；真实 LAN 网页配对、同源旗帜品牌 PNG 加载与历史页船形遮罩、移动房间草稿保持、图片上传/内容引用发送/鉴权拉取；切房前后和发送后均断言图片解码成功，发送后草稿 Blob URL 释放；移动横竖屏及四边安全区下的多图预览适配。生成截图交由人工视觉确认，不以 DOM 通过替代观感验收 |
| [`desktop/tests/history.spec.ts`](../../desktop/tests/history.spec.ts) | 6 | 旧页定位与返回原滚动位置、搜索期间未读保持；分组排序、分页重试、跨页搜索与工作区隔离 |
| [`desktop/tests/lan-access.spec.ts`](../../desktop/tests/lan-access.spec.ts) | 1 | 临时端口提示、停用后保留入口、离线撤销 |
| [`desktop/tests/layout.spec.ts`](../../desktop/tests/layout.spec.ts) | 3 | 外观与配色持久化；移除成员栏样式入口、旧全局/项目偏好剔除及其他设置保留，默认顶部图文尺寸、姓名与聚焦提示，重载保持；会话栏宽度持久化 |
| [`desktop/tests/member-sidebar.spec.ts`](../../desktop/tests/member-sidebar.spec.ts) | 4 | 默认顶部尺寸与全局/项目位置偏好、重载与重置；700px 可用宽度断点及产物面板缩放回退不改偏好，稳定 DOM、房间草稿、团队概览与快捷键；左侧纵向滚动、底部悬停/聚焦提示夹视口、未读与原地重试 |
| [`desktop/tests/model-extensions.spec.ts`](../../desktop/tests/model-extensions.spec.ts) | 2 | 模型组摘要、连接测试与高级选项、扩展草稿及窄窗错误诊断 |
| [`desktop/tests/palette.spec.ts`](../../desktop/tests/palette.spec.ts) | 5 | 命令面板选中项、输入法与焦点，切换文件时差异续页竞态；统一搜索与 Git 实时推送优先 |
| [`desktop/tests/process.spec.ts`](../../desktop/tests/process.spec.ts) | 3 | 非零退出码、多成员工具分组、搜索与消息边界 |
| [`desktop/tests/recipients.spec.ts`](../../desktop/tests/recipients.spec.ts) | 8 | 显式目标与等待提示、单焦点框、鼠标键盘多选、单次提交、草稿、附件与退役边界；实时候选和资料不显示角色徽标，保留身份、状态、路由提示、定向发送及资料模型与联系人 |
| [`desktop/tests/recovery.spec.ts`](../../desktop/tests/recovery.spec.ts) | 9 | 恢复会话、重连与新建会话的发送状态；无原生桥接时保持空工作台，无虚构会话、成员或消息，禁用任务发送 |
| [`desktop/tests/replay.spec.ts`](../../desktop/tests/replay.spec.ts) | 1 | 交错工具调用和成员生命周期事件回放 |
| [`desktop/tests/send.spec.ts`](../../desktop/tests/send.spec.ts) | 6 | 用户消息发送流程、按问题隔离回答草稿、旧题拦截与引用作者 ID 隔离 |
| [`desktop/tests/settings-scope.spec.ts`](../../desktop/tests/settings-scope.spec.ts) | 8 | 外观键盘操作、保存路径与偏好重载、预算与压缩继承、模型同名覆盖、插件密钥与资源开关分层；清空项目级预算与重试上限发送 `unset`；船／旗品牌 PNG 遮罩、旧字段忽略、已移除头像回退与头像设置入口清理、`orange` 及语言与其他偏好保留 |
| [`desktop/tests/team-sidebar.spec.ts`](../../desktop/tests/team-sidebar.spec.ts) | 6 | 活动与失败、联合提问、团队树布局与双轴拖拽、资料切换、授权与最初指令、窄屏和异常层级 |
| [`desktop/tests/workbench.spec.ts`](../../desktop/tests/workbench.spec.ts) | 10 | 成员栏交互与焦点恢复、工作区搜索与筛选、多尺寸布局、真实文件树选择与差异路径、产物专注阅读与快捷键 |

---

## 2. 本地验证命令

由一名验证者串行运行各套件。`npm test` 默认递归收集 `tests/` 中的 `*.test.ts` 和 `*.test.mjs`；指定目录或文件可定向验证，例如 `npm test -- tests/capabilities/org`。由 [测试入口](../../scripts/dev/test.mjs) 枚举文件，不依赖 Shell 展开 `**`。Node 测试的并发与超时见 [CLI 配置](CLI_CONFIG.md)；浏览器测试按可用逻辑核数的四分之一向下取整，限 1–4 个 worker，整套超时 180 秒。

```powershell
npm run build                                           # 先构建 dist/、复制提示词、打单文件 bundle，供 CLI 和桌面桥接测试使用
npm run check                                           # tsc 类型检查（src/）+ 单测（含 Debug 黑盒回归）
npm run pack -- --target=cli                            # CLI 打包
node scripts/dev/bench-scale.mjs                        # build 后运行离线微基准（含 3000 人链式 wait、重复搜索结果的 wire 折叠与显式 sleep）
node --import tsx scripts/dev/test.mjs desktop/bridge    # Desktop 桥接与组件回归
npm --prefix mobile test                                # 移动端单测回归
npm --prefix desktop run test:e2e                       # Chromium 回归，含 LAN 移动网页
```

---

## 3. 证据分级边界

- **本地单测 + 假 HTTP**：只证明代码契约、协议编解码与调度机制正确，**不代表真实模型服务商兼容性或真实任务的组队质量/性价比**。
- **真实模型效果**：必须在外部工作区配置真实 API 端点进行黑盒对照验证（盲测质量、耗时、请求数与 Token 消耗）。
