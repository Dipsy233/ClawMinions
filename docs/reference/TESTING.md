# 测试覆盖与验证边界

当前自动化测试共 **262 项**（37 个测试文件，按 `src/` 分层组织在 `tests/<layer>/`）+ **61 项**桌面桥接与组件独立回归（14 个测试文件）+ **34 项**移动端单测（8 个测试文件）+ **44 项**Playwright E2E 回归（15 个 spec 文件，含 LAN 移动网页）。全部基于本地文件系统、Shell/Git 或本地假 HTTP 服务运行，**无需真实 API Key**。
测试目录与源码层一一对应：`tests/core/`、`tests/capabilities/`、`tests/runtime/`、`tests/frontend/`、`tests/cli/`、`tests/config/`。新增测试请放入对应层目录，不要平铺在 `tests/` 根下。

---

## 1. 自动化测试清单

| 测试文件 | 数量 | 核心覆盖范围 |
| :--- | ---: | :--- |
| [`tests/core/architecture-boundaries.test.ts`](../../tests/core/architecture-boundaries.test.ts) | 1 | 静态源码扫描守卫：`src/core/` 零外部与跨层依赖、`src/shared/view/` 零跨层与零内置包依赖、全仓跨模块严格经由公开 `index.ts` barrel 或 `src/shared/*` 导入 |
| [`tests/core/collaboration-invariants.test.ts`](../../tests/core/collaboration-invariants.test.ts) | 5 | 运行阶段保护、wake 完成后等待结算、未完成成员禁止自然完成、多目标发送原子性与 `wait` 拓扑边界 |
| [`tests/core/runtime.test.ts`](../../tests/core/runtime.test.ts) | 23 | 按名委派、等待回执去重与环检测原子性、动态递归委派、默认 `0` 上限、多级 `AcceptanceGate` 叠加、`delegable` 鉴权、邮箱并发、等待环检测、增量 `configure` 与 `manager` 移交、严格 Schema 占位容错、卡死原因诊断分类、`continueRun` 自定义 `warnTokens` 保真与门禁重置 `gate.updated` 事件 |
| [`tests/core/user-contact.test.ts`](../../tests/core/user-contact.test.ts) | 5 | `"user"` 联系端点分享与自然收敛、`continueRun(targetId)` 定向续写、运行中消息建立回信联系、保留名 `"user"` 与隔离校验 |
| [`tests/runtime/recovery.test.ts`](../../tests/runtime/recovery.test.ts) | 34 | 未确认领取消息与 checkpoint/压缩后的崩溃恢复、worker 续跑及依赖等待、失败交还与 `dead_letter`、`stalled`/`error_loop`/`max_steps` 暂停、`spawn_team` 互通/`brief`/`stepBack`、`waitFor`/`waitMode` 结算、`recursive` 退役、`hydrate`/`continueRun` 与 `0.2x` 缓存预算 |
| [`tests/runtime/image-tool.test.ts`](../../tests/runtime/image-tool.test.ts) | 3 | `read` 持久化惰性 `image_ref` 与四协议临场水合、用户/队友惰性 `[Attachments]` 信封（事件与 `state.json` 零 base64）及缺失图片降级、`compactWireHistory` 媒体窗口折叠与 `planCompact` 压缩 |
| [`tests/runtime/model-sse.test.ts`](../../tests/runtime/model-sse.test.ts) | 11 | 四协议 SSE 完成状态、提前 EOF 拒绝与重试、失败帧、reader 清理、重试耗尽 |
| [`tests/cli/reconnect.test.ts`](../../tests/cli/reconnect.test.ts) | 1 | 待命发送明确失败、历史 running 快照恢复为 stopped、首条跟进到达模型并复用 run |
| [`tests/cli/update.test.ts`](../../tests/cli/update.test.ts) | 4 | SemVer 比较与资产匹配、GitHub Releases 404/最新/有更新/错误处理、`clawminions update` 下载解压安装、TUI 启动提醒与 `/update` 命令 |
| [`tests/runtime/model.test.ts`](../../tests/runtime/model.test.ts) | 34 | 四大协议假 HTTP/SSE 往返、混编团队、跨步推理签名重放、流假死/退避重试、`length` 截断自愈、多模态、云端缓存归一、静态前缀/步长折叠与有界只读并发 |
| [`tests/capabilities/workspace.test.ts`](../../tests/capabilities/workspace.test.ts) | 14 | 原子写、行号/模糊编辑、`Delta Read`、CRLF 归一、`search` 并发与忽略目录、`shell` ANSI 清洗与 Git 快速追踪、`git-shadow` 零拷贝快照/GC、CAS 冲突检测、PNG/JPEG/GIF/WebP 尺寸解析与内容寻址暂存及 `attachment://` 受控去重读取 |
| [`tests/runtime/composition.test.ts`](../../tests/runtime/composition.test.ts) | 21 | `FileTelemetry` 账本/缓存折扣/单价、`loadConfig` 校验、MCP 桥接、`bundle` 延迟激活、`writablePaths` 拦截、`seedFiles`、`trace`、`WorkspaceTracker.recordDelete` 与 `scope:"target"` 局部恢复、`DEFAULT_PRIME_PROMPT` 一致性 |
| [`tests/runtime/compact.test.ts`](../../tests/runtime/compact.test.ts) | 11 | `compact.json` 覆盖、窗口/次数触发、256K 文本与文件读取压缩、自动压缩不吞噬业务 `maxSteps` 配额、增量摘要、跨进程校验与四协议限额 |
| [`tests/frontend/conversation-history.test.ts`](../../tests/frontend/conversation-history.test.ts) | 3 | mailbox send 与会话历史投影、assistant prose 私有化、正常 sleep / abnormal wake end 状态投影、历史有界裁剪 |
| [`tests/frontend/tui.test.ts`](../../tests/frontend/tui.test.ts) | 9 | 跨块按键、粘贴与 ESC 派发、4 主题与确定性头像、Store/4 面板列宽对齐、`watch mock --dump`、四套文案包、`inline` 滚动区与 `/` 命令、未设单价提示与 `ephemeral` 流过滤 |
| [`tests/frontend/stall-reasons.test.ts`](../../tests/frontend/stall-reasons.test.ts) | 3 | 中断/卡死原因诊断映射与 i18n 文案输出 |
| [`tests/frontend/throughput.test.ts`](../../tests/frontend/throughput.test.ts) | 5 | 团队错峰并发同窗、启动时长与衰减、长请求无完成尖峰、等待/停止/续跑计时、最终失败用量与回放去重、分片无关估算 |
| [`tests/cli/cli.test.ts`](../../tests/cli/cli.test.ts) | 6 | 编译后 CLI 本地 HTTP 端到端、`--opt=value`/`--`/`.env`、`CliRuntimeBridge` 首帧回放与多会话保活切换、`continueRun(targetId)`、缺凭据不建 `.clawminions`、`resume` 复用运行目录并累计账本 |
| [`tests/frontend/attachments-cli-tui.test.ts`](../../tests/frontend/attachments-cli-tui.test.ts) | 3 | CLI 可重复 `--attach` 启动/续跑惰性暂存、`parseAttachments` 剥离 `data:` URI 与 `RunView`/`hydrateFromState` 附件投影、TUI `/attach`、`/paste`、拖入路径识别与芯片渲染 |
| [`tests/frontend/plugins.test.ts`](../../tests/frontend/plugins.test.ts) | 8 | `loadPluginModule`/`PluginRegistry`、目录清单元数据、事务回滚与归属追踪、声明式 UI 贡献、双层 `plugin-configs` 校验/脱敏、脚手架安全、`onState` 接线、项目级禁用切换与 `/reload` 热重载 |
| [`tests/frontend/model-fetch.test.ts`](../../tests/frontend/model-fetch.test.ts) | 3 | `PluginRegistry.setModelFetch` 链式包裹/构造异常隔离/事务回滚/重置、`OpenAIAdapter` 自定义 `fetch` 非流式与 SSE 增量及 `setModels` 保留、CLI 插件禁用后自动还原 `globalThis.fetch` |
| [`tests/config/settings.test.ts`](../../tests/config/settings.test.ts) | 1 | 设置增量合并与原子写入清理 |
| [`tests/capabilities/ergonomic-tools.test.ts`](../../tests/capabilities/ergonomic-tools.test.ts) | 5 | 无点号短名与旧别名兼容、`edit` 模糊匹配与 `"N\| "` 误粘检测、`spawn_team` 省略 `capabilities`、`send({ to })` 与未授权自纠提示 |
| [`tests/cli/session-reload-and-fast-ready.test.ts`](../../tests/cli/session-reload-and-fast-ready.test.ts) | 2 | 多会话 `reloadResources`/`toggleResource` 同步、`exportTraceReport(runId)` 与 `deferMcp` 异步就绪 |
| [`tests/cli/concurrency-and-cursor.test.ts`](../../tests/cli/concurrency-and-cursor.test.ts) | 2 | 插件自定义适配器经 `ConcurrencyModelAdapter` 全局限流热更新、`getRunSnapshot.lastSeq` 与 `getRunEventsSince` 零盘增量 |
| [`tests/cli/runs-index-and-session-manager.test.ts`](../../tests/cli/runs-index-and-session-manager.test.ts) | 4 | `runs-index.json` 读写/续跑置顶/自动重建/分页过滤、`SessionManager` 温会话 LRU 回收、`ProfileStore` 与 `RunView` 并发指标拆分 |
| [`tests/runtime/step-context-hygiene.test.ts`](../../tests/runtime/step-context-hygiene.test.ts) | 4 | `[Runtime status]` 仅附 wire 尾不污染历史、`capacityStatusText` 去调度细节与阈值化、`buildTeamSummary` 按角色裁剪与 `read` 工具名 |
| [`tests/runtime/concurrency-adapter.test.ts`](../../tests/runtime/concurrency-adapter.test.ts) | 3 | `ConcurrencyModelAdapter` FIFO 并发、`ProviderCooldownGate` 429 共享退避闸、`AbortSignal` 与热更新 |
| [`tests/runtime/error-routing-and-handles.test.ts`](../../tests/runtime/error-routing-and-handles.test.ts) | 3 | L1/L2/L3 三层错误分流与熔断去重、`rosterText` 防泄露、活成员重名校验与 Handle-First 去 ID 化 |
| [`tests/runtime/telemetry-meta-and-metrics.test.ts`](../../tests/runtime/telemetry-meta-and-metrics.test.ts) | 3 | 紧凑 `state.json` + `runId` 一致性、原子 `meta.json` + 异步缓冲 JSONL 刷盘、`peakActiveMinions`/`peakInflightRequests` 拆分与无 `org.complete` 门禁文案 |
| [`tests/runtime/batch-a-reliability.test.ts`](../../tests/runtime/batch-a-reliability.test.ts) | 5 | `OpenAIAdapter` 退避封顶与 `Retry-After`、摘要禁用深度思考与 `warnTokens` 边界、wire 折叠去重失效与 6000 字/便签附件结算 |
| [`tests/runtime/member-controls.test.ts`](../../tests/runtime/member-controls.test.ts) | 4 | `stopMinion` 单成员中止、`retryMinion` 零污染原地重试、`continueRun({ onlyTarget })` 与 `compactMinion` 手动压缩/续跑 |
| [`tests/capabilities/edit-and-shell-attribution.test.ts`](../../tests/capabilities/edit-and-shell-attribution.test.ts) | 5 | `findClosestLines` 多特征锚点与忽略短标点行、`edit` 失败 ±4 行上下文与唯一缩进回退、`read` 反转区间自动交换、`shell` `!prev` 归因修复 |
| [`tests/cli/run-locator.test.ts`](../../tests/cli/run-locator.test.ts) | 1 | `run-locator` 运行目录定位与解析 |
| [`tests/cli/member-controls-bridge.test.ts`](../../tests/cli/member-controls-bridge.test.ts) | 5 | `CliRuntimeBridge` 单成员停止/重试/手动压缩与 `onlyTarget` 定向续跑、批量目标去重与拒绝无效目标 |
| [`tests/frontend/member-profile.test.ts`](../../tests/frontend/member-profile.test.ts) | 1 | 原始指令在配置变更与状态水合后保真 |
| [`tests/cli/profile-sync-limits-and-archive.test.ts`](../../tests/cli/profile-sync-limits-and-archive.test.ts) | 3 | `updateConfig` 模型广播与 `syncAllModels`、`hydrate` 失效别名迁移、`.clawrun.json` 归档导出/安全导入 |
| [`tests/cli/productization.test.ts`](../../tests/cli/productization.test.ts) | 7 | 双层 `~/.clawminions` + `.clawminions` 配置发现与迁移、零参待命 TUI（`/model`、`/skill:<name>`、`/trace`）、单文件 bundle 独立运行、顶层配置继承、旧 `.claw` 迁移与多层 `AGENTS.md` 合并 |
| [`desktop/bridge/member-profile.test.mjs`](../../desktop/bridge/member-profile.test.mjs) | 2 | 历史原文、预览与当前提示词回退；限制 LAN 可见字段 |
| [`desktop/bridge/settings-scope.test.mjs`](../../desktop/bridge/settings-scope.test.mjs) | 1 | 多工作区真实 SDK：预算、压缩、模型、资源分层写入与继承 |
| [`desktop/tests/recipients.spec.ts`](../../desktop/tests/recipients.spec.ts) | 4 | 单焦点框、鼠标键盘多选、单次提交、草稿、附件与退役边界 |
| [`desktop/tests/team-sidebar.spec.ts`](../../desktop/tests/team-sidebar.spec.ts) | 3 | 团队树布局、资料切换、授权与最初指令、窄屏和异常层级 |
| [`desktop/tests/diff-layout.spec.ts`](../../desktop/tests/diff-layout.spec.ts) | 2 | 深浅主题下消息内和抽屉内 Diff 行高、高亮及长行横滚 |
| [`desktop/tests/settings-scope.spec.ts`](../../desktop/tests/settings-scope.spec.ts) | 5 | 偏好重载、预算与压缩继承、模型同名覆盖、插件密钥与资源开关分层 |
| [`desktop/tests/lan-access.spec.ts`](../../desktop/tests/lan-access.spec.ts) | 1 | 临时端口提示、停用后保留入口、离线撤销 |
| [`desktop/bridge/frontend-finalization.test.mjs`](../../desktop/bridge/frontend-finalization.test.mjs) | 2 | 流式 tick 缓存命中不扫旧消息、工具原地完成/思考删除与快照替换失效；二维码静态网页白名单、同源配对、未授权 API 与恶意 Origin 拦截 |
| [`desktop/tests/recovery.spec.ts`](../../desktop/tests/recovery.spec.ts) | 7 | 恢复会话、重连与新建会话的发送状态 |
| [`mobile/src/lib/connection.test.ts`](../../mobile/src/lib/connection.test.ts) | 12 | 重开复用已保存授权与撤销后停止重试、SSE 断档重同步、过期回调隔离、授权失败、切换失败与恢复订阅 |
| [`mobile/src/lib/finalization.test.ts`](../../mobile/src/lib/finalization.test.ts) | 3 | 真实 LAN 配置投影→表单→保存合并的高级参数保真；共享/TUI 等待链 DAG 与真环；跨电脑/工作区的完整草稿隔离与 Blob URL 释放 |
| [`mobile/src/lib/mentions.test.ts`](../../mobile/src/lib/mentions.test.ts) | 2 | 移动端群发合并（团队/成员房间收件人收敛）与 `@` 提及别名分词 |
| [`desktop/tests/finalization.spec.ts`](../../desktop/tests/finalization.spec.ts) | 3 | Chromium 桌面 GFM/引用/图片预览；大横图/竖图在聊天容器带 transform/contain 时仍覆盖窗口，调整窗口后等比完整显示、缩放复位；真实 LAN 网页配对、移动房间草稿保持、图片上传/内容引用发送/鉴权拉取；切房前后和发送后均断言图片解码成功，发送后草稿 Blob URL 释放；移动横竖屏及四边安全区下的多图预览适配。生成截图交由人工视觉确认，不以 DOM 通过替代观感验收 |
| [`desktop/bridge/web-finalization.test.mjs`](../../desktop/bridge/web-finalization.test.mjs) | 8 | 增量投影和快照缓存失效、桌面/移动共用安全 GFM、完整流式草稿、桌面二进制媒体通道、完整 Diff 分页、多端问题回答 claim 并发门禁及模型配置合并 |
| [`desktop/bridge/context-display.test.mjs`](../../desktop/bridge/context-display.test.mjs) | 3 | 真实事件与组件上下文占用显示、有窗口占比、缺窗口显示 token、模型窗口隔离 |
| [`desktop/bridge/delivery-evidence.test.mjs`](../../desktop/bridge/delivery-evidence.test.mjs) | 1 | 交付证据卡只引用真实 test 命令退出码并保留失败输出 |
| [`desktop/bridge/model-profile-add.test.mjs`](../../desktop/bridge/model-profile-add.test.mjs) | 3 | 已保存配置列表添加按钮位置、空列表入口与 DESKTOP 文档一致性 |
| [`desktop/bridge/reconnect.test.mjs`](../../desktop/bridge/reconnect.test.mjs) | 6 | 重连恢复门禁、严格 `runId` 隔离防空画布强切、`autoFollowDmTarget`、桌面偏好持久化与 `ScrollFollowState` 流式不劫持上滚脱离 |
| [`desktop/bridge/directed-messaging.test.mjs`](../../desktop/bridge/directed-messaging.test.mjs) | 3 | 桌面目标解析、完成后成员房间输入/退役只读边界、NDJSON 桥接 `targetId`/`targetIds`/`maxTokens` 透传与批量投递校验 |
| [`desktop/bridge/group-send-identity.test.mjs`](../../desktop/bridge/group-send-identity.test.mjs) | 5 | 连续多收件人群发合并（用户/成员、批次窗口、成员筛选收敛）、`@` 别名分词（含全角/@邮箱/@词内截断防护）、身份目录稳定性与团队聊天气泡身份胶囊 SSR |
| [`desktop/bridge/lan-server.test.mjs`](../../desktop/bridge/lan-server.test.mjs) | 10 | 持久化偏好、异常地址与端口冲突、LAN 认证/CORS/配对/幂等/产物边界、per-run `bridge_error`/`run_deleted`、跳 `model.delta` 入环与游标溢出 `resync_required` |
| [`desktop/bridge/lan-integration.test.mjs`](../../desktop/bridge/lan-integration.test.mjs) | 6 | 真实 NDJSON 桥接 + LAN 集成、待命态、设置 RPC 脱敏与保密钥、无状态 per-run 隔离与 `subscribeRun` 过滤/间隙补发/产物隔离，以及单成员控制与归档导入导出路由 |
| [`desktop/bridge/multi-workspace-host.test.mjs`](../../desktop/bridge/multi-workspace-host.test.mjs) | 6 | 长期 Host + 多工作区端到端验收：Host 重启恢复网卡、端口与已授权设备，待机登记历史工作区、PC 切工作区保活 Host/LAN/SSE、PC 与手机跨工作区并行操作、跨工作区同名 `runId` 全链路隔离与 LAN 安全边界拦截 |
| [`desktop/bridge/plugins-bridge.test.mjs`](../../desktop/bridge/plugins-bridge.test.mjs) | 7 | 插件 `configDraft` 7 字段校验往返与 JSON 格式化、`ExtensionsModal` SSR（含 `modelFetch` 钩子）、`extensions.css` 级联顺序防回归、LAN 投影脱敏（含代理凭据 URL）与敏感 RPC 403 拦截、桌面桥接路由及真实 `dist/` SDK 脚手架/配置/命令/开关端到端 |
| [`desktop/bridge/attachments.test.mjs`](../../desktop/bridge/attachments.test.mjs) | 3 | PNG/JPEG/GIF/WebP 二进制头与宽高解析、内容寻址暂存与工作区零拷贝引用、LAN `POST /v1/attachments` 二进制上传与 `GET /v1/attachments/:id` 鉴权/`ETag` 304 缓存及路径穿越拦截 |

---

## 2. 本地验证命令

```powershell
npm run check                                           # tsc 类型检查（src/）+ 单测（含 core wait/wake、runner sleep 与 frontend event projection）
npm run build                                           # 编译 dist/、复制提示词、打单文件 bundle
npm run demo                                            # 离线确定性机制演示（single / dynamic / recursive）
node scripts/dev/bench-scale.mjs                        # build 后运行离线微基准（含 3000 人链式 wait）
node --test desktop/bridge/*.test.mjs                   # Desktop 桥接与组件回归
npm --prefix mobile test                                # 移动端单测回归
npm --prefix desktop run test:e2e                       # Chromium 回归，含 LAN 移动网页
```

---

## 3. 证据分级边界

- **本地单测 + 假 HTTP + `npm run demo`**：只证明代码契约、协议编解码与调度机制正确，**不代表真实模型服务商兼容性或真实任务的组队质量/性价比**。
- **真实模型效果**：必须在外部工作区配置真实 API 端点进行黑盒对照验证（盲测质量、耗时、请求数与 Token 消耗）。
