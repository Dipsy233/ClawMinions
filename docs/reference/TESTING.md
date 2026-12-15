# 测试地图与验证边界

本文以当前源码（`v0.1.0`）为准，索引全部自动化单元测试、离线机制实验与真实模型黑盒回归的覆盖范围和证据边界。

---

## 离线性能对照

`npm run build` 后运行 `node scripts/bench-scale.mjs`。可传入另一份已编译的 `dist` 路径作同机对照。脚本在临时目录生成数据并自动清理；每项耗时先预热一次，再取五轮中位数。覆盖 10 万小片段、10 万行读取、根目录命中且可跳过 1,056 个目录的搜索、2,100 字符输入重绘及 20 万事件分析。另用模拟适配器报告第二次相同搜索结果的请求字符数（不是计费 Token）。不设跨机器耗时断言，提前命中场景不代表全树扫描或端到端加速。

## 1. 自动化测试清单（共 12 个文件 / 154 项测试）

测试通过 `npm run check`（`tsc --noEmit -p tsconfig.json` + `tsx --test tests/*.test.ts`）执行，全部用例基于本地文件系统、Shell/Git 或本地假 HTTP 服务运行，**不需要真实 API Key**。测试名是检索精确行为的入口，不代表穷举所有外部服务商兼容性。

| 测试文件 / 用例数 | 目标与主要覆盖边界 |
| --- | --- |
| [`tests/compact.test.ts`](../../tests/compact.test.ts) / 10 | 配置合并、窗口阈值与跨唤醒请求计数、256K 文本及文件读取回放、完整工具组、增量摘要、快照与历史重置、溢出恢复、取消与预算、四协议摘要限额 |
| [`tests/runtime.test.ts`](../../tests/runtime.test.ts) / 19 | 任意名称/别名递归团队；默认 `limits = 0`（不限规模/预算）与多级 `AcceptanceGate` 合并叠加；`spawn`/`configure` 拒绝未持有/不可转授权限放大；未连通发送与无关管理拒绝；活动期邮件留待下 turn 且跨成员并发；空闲不轮询与有限死锁唤醒；澄清续跑；显式成员/turn/token 预算；未授权 `invoke` 与透明状态；`resetHistory` `revision` 抵挡过期返回；live 配置与失败前 usage；事件与 aggregate 不双计；`contacts` 双向必需连接保留与 lifetime 退役额度；保留进度的 `waitMode` 切换与批量建队竞速出口；请求时别名记账；`waitFor` 环检测、失败建队门禁原子性、工具定义确定性排序、状态持久化合并与 `continueRun` 清理 `cacheWriteInputTokens`；严格 Schema 占位参数容错（`org.configure`/`org.spawn_team`/`org.wait`/`cap.activate`）；`org.configure` 增量扩权（`addCapabilities`/`addWritablePaths`/`addContacts`）与对等 `manager` 移交闭环 |
| [`tests/recovery.test.ts`](../../tests/recovery.test.ts) / 28 | 失败挂起/交还/`dead_letter`、子成员 `stalled`/`error_loop` 挂起唤醒上级而不误唤醒下游 `waitFor` 交付者、`max_steps` 未完结标记、并发多成员 `org.ask_user` 聚合与完整长回复 `lastReply` 跨进程水合、裁撤返还与 `recursive:true` 递归子树退役、预算收尾、暂停续跑、死锁名单；唤醒内实时预警与中途 `checkpoint`；`org.wait` 批量汇入/多级递归与叶子自动交付；`org.spawn_team` 默认小队互通（`linkPeers`）、公共航令 `brief` 静态前缀共享、点对点返工闭环（`org.send` + `org.wait`）、`waitFor` 自动建联与 `waitMode:"any"`、`start:"standby"`、`manager` 移交与退居二线预算路由；`Runtime.hydrate` + `continueRun`；KV 缓存 `0.2x` 预算加权；`org.configure` 保留 `parentId`/活跃 `waitFor` 与 `reconcileIdleWaiters`；`runtime.start`/根 `minion.spawn`/`user.question.interrupted`/`user.resume.answer`/`wait.settled`/`budget.tokens` 与非打断式 `sendFromUser` |
| [`tests/model.test.ts`](../../tests/model.test.ts) / 31 | 四大原生协议（`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`）本地假 HTTP/SSE 往返、协议归一化、混编团队运行与跨步签名/推理重放；可读 wire 工具名与碰撞回退；用户自定义分级别名封装思考等级与 `requestOptions`；`tool.start` 预发信号与 `ModelErrorKind` 错误分类（含 `context_length` 超窗激进折叠自愈）；坏 JSON/未知工具反馈与 `repairJsonArguments` 修复；未知 alias/HTTP 诊断、HTML 错误页精简与凭据掩码；各协议长度截断用量记账与分块自愈；多模态 `contentParts` 往返；524/单次超时/`streamIdleTimeoutMs` 空闲假死重试与退避中断；`preflight`；部分历史/停滞/语义 `error_loop` 暂停；默认 `maxSteps=0` 不限步数、无 `brief` 同能力队友共享 `cacheKey` 与有界只读并发（`maxReadConcurrency`）+ 写屏障；固定步长/短历史稳定 `compactWireHistory` 与 `contextWindowTokens` 自适应阈值；静态 `buildSystemPrompt` + `buildStepContext`（含跨 wake/中途门禁变更保活 `messages[0]`、中途 `drainMessages` 保留同 wake 思维链前缀与一次性 `workspaceOverview`）；云端 `cachedInputTokens`/`cacheWriteInputTokens`/`reasoningTokens` 解析、SSE `ttftMs` 与 `prompt_cache_key` |
| [`tests/workspace.test.ts`](../../tests/workspace.test.ts) / 13 | 临时文件原子写/精确与零复抄行范围编辑（含多 hunk 原始行号倒序批处理、插入/删除、批量索引与歧义行号定位）/区间读取与 `WorkspaceTracker` Delta Read 去重读（`force:true` 与改后失效）/CRLF 归一化与无换行末行/头尾截断；`workspace.search` 并发扫描、`glob` 筛选与扩展忽略目录（`.venv`/`target` 等）；shell ANSI/进度条输出清洗、超时/abort 与 Git 快速改动追踪；`buildWorkspaceOverview` 深度 2 布局概览；脏 tracked/staged/untracked 零重复拷贝 `git-shadow` 并发快照（含 CRLF 字节保真、`maxSnapshots` 自动 GC、`exclude` 与 `AbortSignal`）保持 HEAD/branch/index；unborn Git、非 Git fallback、`noop`；`WorkspaceTracker` 跨成员与外部/shell 磁盘摘要 CAS 冲突拦截、`workspace.shell` 改动文件门禁追踪与严格 Schema 占位参数容错 |
| [`tests/composition.test.ts`](../../tests/composition.test.ts) / 20 | 账本 usage 单计、非阻塞 `persistStateAsync` 与续跑 `cumulativeUsage`、首次初始化 `limits.json` 默认 `0`（不限）校验、并发/耗时/价格（含 `cachedInputCostPerMillion` 与 `onPersistState`）/字符/缓存与推理 Token 聚合；`loadConfig` 未知配置键拦截（支持 `ui`/`plugins`/`contextWindowTokens`）；根 SDK barrel 导出；零依赖 MCP `stdio`（含 Windows `.cmd` shim 解析）/HTTP 并发桥接与延迟能力包激活；`workspace.denied`/`workspace.conflict` 结构化事件；可选 `org.notify_user`；`ClawPlugin` / `PluginRegistry` / `loadPluginModule` 生命周期；`org.spawn(stepBack)`、`seedFiles`/`buildModelHints`、`touchedFiles`、`trace`（含 `avgTtftMs`）、`writablePaths`、`AcceptanceGate`、局部 `org.restore(scope:"target")`、`org.send` 结单等待方自动 `yield`（`yield:false` 可豁免）与 `DEFAULT_PRIME_PROMPT`/`prime.txt` 一致性校验 |
| [`tests/cli.test.ts`](../../tests/cli.test.ts) / 6 | `before` hook 编译 `dist` 并复制提示词；子进程执行编译 CLI 两次，经本地假 HTTP 调文件工具、最终交付，核对两个独立 run 目录、`latest.json`、`state`/`events`/`summary` 与默认工具装配；`--opt=value`、`--` 结束选项与 `.env` 自动加载；`CliRuntimeBridge` 异步首帧事件回放、`replyQuestion`、`continueRun`（含 `targetId` 跨层透传与显式根成员覆盖）、`--plugin` 与 `--plain` 降级；多会话后台保活切换与历史懒水合；缺凭据变量时退出 `1` 且不建 `.claw` |
| [`tests/tui.test.ts`](../../tests/tui.test.ts) / 7 | `reef`/`pink`/`yellow`/`green` 主题、同 `runId` 确定性 `kaomoji` 头像与自定义皮肤覆盖；Store/Reducer/状态水合/阻塞链检测及四面板 CJK/ANSI 列宽对齐；编译 CLI `watch mock --dump stats` 全内置主题验证；`zh`/`en` × `ship`/`plain` 文案包完整性与 `Phrase` 语言无关渲染（错误括号保留原文）；`inline` 布局滚动区写入、`/` 模糊命令提示、选项选择器、dashboard 浮层及 `.claw/.style-tip` 首次提示；未设置模型/缓存单价显示 `未设置`/`-` 及云端未上报缓存提示；实时思考流（`model.start`/`model.delta`/`model.complete`）、工具原地更新（`tool.start`→`tool.complete`）与 `FileTelemetry` `ephemeral` 事件过滤 |
| [`tests/plugins.test.ts`](../../tests/plugins.test.ts) / 5 | `loadPluginModule` 与 `PluginRegistry` 全导出形态、子目录 `package.json` `clawminions.plugin` 清单、同名覆盖、LIFO `dispose`/`reset` 与清理异常隔离；`setModelAdapter` + `addSnapshotMode` + `--plugin <dir>` CLI 端到端及未设价格 `cost -`；多插件 `setRunner` 中间件链与 `onEvent`/`onState` 抛错隔离；`createTuiPlugin` 与自定义 `setTuiHost` 斜杠命令桥接；交互式 `/plugins` 与 `/reload` 动态热重载及旧插件资源销毁 |
| [`tests/productization.test.ts`](../../tests/productization.test.ts) / 5 | `~/.clawminions` + `.clawminions` 双层自动发现、旧本地配置平滑迁移、profile/单文件顶层 `apiKey`/`baseUrl`/`protocol`/`headers` 继承与空 `apiKey` 回退 `apiKeyEnv`、`skill` 与静态提示词隔离、MCP `${ENV}` 插值；零参数交互待命 TUI、`/model` 触发插件 `onModelSwitch` 联动切换配套预算 JSON、插件自定义斜杠命令、`/skill:<name>` 点名执行与 `/trace` 导出；单文件 bundle `clawminions.mjs` 独立端到端交付；`LineEditor` 多行粘贴折叠/输入历史/`@文件` 补全与零依赖 Markdown 渲染 |
| [`tests/user-contact.test.ts`](../../tests/user-contact.test.ts) / 5 | `"user"` 普通联系人端点分享与 `send({ to: "user", content })` 自然收敛（不强行取消进行中队友）、后续用户输入路由回原答复者、完成/停止及水合后定向成员与根成员续聊、无效/退役目标无副作用拒绝、运行中及续聊时自动建立幂等回信联系、runner 联系人及持久化/水合保留、无工具扩权、保留名 `"user"` 与未连通成员隔离校验 |
| [`tests/ergonomic-tools.test.ts`](../../tests/ergonomic-tools.test.ts) / 5 | 扁平无点号内建工具名与旧名别名归一、`edit` 安全模糊回退（引号/破折号/行尾空白与 CRLF 保留）、`edits` 字符串/单对象容错、`"N\| "` 行号前缀与近似行号诊断、`spawn_team` 省略 `capabilities` 默认 `[]` 与 `sharedCapabilities` 合并、统一 `send({ to })` 与未授权工具自纠报错 |

---

组队相关的回归断言覆盖共用与个人预载合并、唤醒前版本登记、并发配额与加权预算提示去重、共用与个人授权的合并、冲突整批失败、多人先后领取同一回复及跨进程去重、`any` 有出口与封闭等待环、按持有能力生成提示，以及团队轨迹的统计和展示。另见[同伴交接实测](../../experiments/README.md#22-同伴交接实测)，独立验证产物和交付路径，不计入离线单测数。

## 2. 本地验证命令清单

每次修改代码后建议依次执行：

```powershell
npm run check                                    # tsc 类型检查 + 154 项测试
npm run build                                    # 编译 dist、复制提示词与打包单文件 bundle
node scripts/bench-scale.mjs                     # 含 3,000 人链式 org.wait 校验，5 次取中位数；可传另一份 dist 路径对照
npm run demo                                     # 确定性离线机制实验（single / dynamic / recursive）
node dist/cli/index.js --help                    # 核对 CLI 帮助输出
node dist/cli/index.js watch mock --dump inline  # 核对内置 TUI 静态渲染
```

桌面定向通信另有独立的 3 项回归，不计入上述根目录 154 项测试。在仓库根目录和 `desktop/` 分别安装依赖后，从仓库根目录执行：

```powershell
node --test desktop/bridge/directed-messaging.test.mjs
```

该测试覆盖桌面目标解析、完成/停止后的成员房间输入与退役只读边界，以及真实 NDJSON 桥接子进程的 `targetId` / `maxTokens` 和运行中消息参数透传。

> [!NOTE]
> `npm run typecheck` 仅检查 `tsconfig.json` 中的 `src/**/*.ts`，不包含 `tests/` 与 `experiments/`；`tests/cli.test.ts` 的 `before` hook 会额外运行一次构建。

---

## 3. 证据边界说明

[单成员归档回放](../../experiments/README.md#21-真实归档离线回放)可低成本复查真实任务中的文件工具、澄清恢复与交付；模型回复与 shell 输出均为记录值，不能验证新提示词或计算新增 token 节省。真实评估需同时核对运行状态、独立验收和最终交付内容，见[实测与失败对照](../../experiments/2026-12-13-live.md)。

1. **单元测试与本地假 HTTP 测试**：验证类型契约、协议格式、错误处理与装配正确性，不代表真实远程模型服务商兼容性。
2. **离线实验（`experiments/offline-demo.ts`）**：使用脚本化 Runner 驱动生产 `Runtime`、工作区与组织能力，不调 `LlmRunner` 与 `OpenAIAdapter`（账本 `usage`/`modelMs`/`promptCharacters` 为 `0` 属正常行为），用于验证机制闭环而非模型质量。
3. **真实模型黑盒回归**：需在外部独立环境（见 [实验与黑盒测试说明](../../experiments/README.md#4-外部真实模型黑盒回归占位指引)）配置真实模型端点并做人工验收；更大团队规模不保证对所有任务都更快或更省。
