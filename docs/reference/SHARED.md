# 共享层（`src/shared/`）参考

`src/shared/` 是跨模块复用的零副作用工具与数据层；其中 `src/shared/view/` 提供前端无关的 `RunView`，`src/shared/web/` 提供 Desktop 与 Mobile 共用的纯 Web 组件、投影和偏好工具。

实现：[`src/shared/`](../../src/shared/view/index.ts)，视图层公开入口 [`src/shared/view/index.ts`](../../src/shared/view/index.ts)。

---

## 1. 为什么存在这一层

早期 `src/tui/` 同时承担"终端前端"和"运行状态数据模型"两个职责，导致 Tauri 桌面端只能通过 `@claw-tui/model/view-model` 这类**深路径**引用终端前端内部文件。终端前端因此成为事实上的共享层：改一次 TUI 内部结构，桌面端就编译失败。

现在边界是单向的：

```text
src/core/ → src/shared/view/ → src/tui/ → src/cli/
                    ↘ src/shared/web/ → desktop/ & mobile/
```

- `src/shared/` **禁止**导入 `src/tui/`、`src/cli/`、`src/adapters/`、`src/capabilities/`；`src/shared/view/` 100% 零跨层外部导入（`jsonc.ts` 仅对 `core/types` 做纯类型导入，无运行时副作用）。
- `src/shared/view/` 禁止出现终端转义码、DOM、`process.stdout` 或任何渲染逻辑。
- `src/shared/web/` 只放纯前端模块；平台能力通过调用方注入的 props/transport 提供，不导入 Tauri 或 Capacitor API。
- `desktop/` 与 `mobile/` 可从 `@claw-web` 导入 Markdown/GFM、图标、头像、房间投影、模型配置草稿、偏好格式化、图片缩放和错误边界等共用模块。

---

## 2. 文件职责

| 文件 | 职责 |
| :--- | :--- |
| [`jsonc.ts`](../../src/shared/jsonc.ts) | JSONC 解析（`//`、`/* */` 注释与尾逗号），被所有配置读取路径复用 |
| [`workspace-paths.ts`](../../src/shared/workspace-paths.ts) | `.clawminions/` 目录布局的唯一事实来源（runs / snapshots / ui.json / 旧 `.claw` 兼容路径） |
| [`run-locator.ts`](../../src/shared/run-locator.ts) | 由 `<workspace>` 定位最新或指定 `runId` 的运行目录 |
| [`plugin-entry.ts`](../../src/shared/plugin-entry.ts) | 插件目录入口与清单元数据解析（`package.json` / `clawminions` 块、`normalizePluginConfigSchema` 与 `index`/`plugin` 探测） |
| [`update.ts`](../../src/shared/update.ts) | 版本号常量、SemVer 比较、GitHub Releases 更新检测与平台资产匹配（供 CLI/TUI 与桌面桥接共用） |
| [`fs-safe.ts`](../../src/shared/fs-safe.ts) | 工作区相对安全路径校验（`localPath`、保留目录判断）与取消/文件缺失基础辅助（供 `capabilities/workspace` 与 `adapters/attachments` 共用） |
| [`image-ext.ts`](../../src/shared/image-ext.ts) | 支持的图片扩展名与 MIME 映射及纯校验函数 `hasSupportedImageExtension`（供 `adapters/attachments` 与 `tui` 共用，切断前端对适配器层的依赖） |
| [`view/index.ts`](../../src/shared/view/index.ts) | 视图层公开 barrel，前端唯一导入点 |
| [`view/view-model.ts`](../../src/shared/view/view-model.ts) | `RunView`/`Member`/`ConvItem`/`Phrase` 等纯数据结构与派生判定。`Member.initialInstructions?` 仅存创建时的完整指令；后续配置、状态水合及旧版预览不覆盖它 |
| [`view/raw-event.ts`](../../src/shared/view/raw-event.ts) | `RawEvent`/`RawUsage`/`Prices`：运行时事件与计价的输入形态 |
| [`view/reduce.ts`](../../src/shared/view/reduce.ts) | 事件归约入口，按域分派到 `reduce-lifecycle`/`-model`/`-tools`/`-org` |
| [`view/reduce-context.ts`](../../src/shared/view/reduce-context.ts) | 归约上下文（工具调用索引、去重与节流状态） |
| [`view/reduce-utils.ts`](../../src/shared/view/reduce-utils.ts) | 成员创建、授权解析、工具参数摘要、错误分类等共享归约工具 |
| [`view/reduce-lifecycle.ts`](../../src/shared/view/reduce-lifecycle.ts) | `runtime.*` / `minion.*` 生命周期事件归约；显式 `minion.sleep` 仅表现为正常 wake 结束，`minion.wake.end` 保留非正常结束原因，不据普通 assistant 文本推断成员完成 |
| [`view/reduce-model.ts`](../../src/shared/view/reduce-model.ts) | `model.*` 事件、流式 delta 与费用/缓存同步。本轮预算以 `budget.tokens`、`budget.warning` 或快照的累计值为准，模型用量不再重复累加；缺少累计值时才按缓存折算估计。assistant 文本归为成员私有会话内容，与 mailbox send 消息分开投影，不作为 send/等待/交付回执 |
| [`view/reduce-tools.ts`](../../src/shared/view/reduce-tools.ts) | `tool.*` 事件与原地更新；`Member.activeTools` 仅保留并行调用中的名称和调用 ID，完成或失败撤下对应项；`activity` 存语言无关的动作，不带参数、命令或消息内容 |
| [`view/reduce-org.ts`](../../src/shared/view/reduce-org.ts) | 邮箱、联系人及授权事件归约；`mailbox.drain` 在忙时更新待处理数，不会开启新 wake |
| [`view/topology.ts`](../../src/shared/view/topology.ts) | 跨端树、子树统计、成员权限与等待链；`traceWaitChain` 保留深度优先顺序，按 `all` / `any` 传播可达出口，仅剩封闭等待环时 `hasCycle` 为真（汇聚 DAG、有出口的 `any` 环不告警），TUI 仅重导出共享实现 |
| [`view/throughput.ts`](../../src/shared/view/throughput.ts) | 团队 10 秒滑窗输出估算、运行计时与累计平均 TPS 的统一计算 |
| [`view/state.ts`](../../src/shared/view/state.ts) | `state.json` 水合（跨进程 `resume`/`watch` 复用） |
| `view/store.ts` | `Store`：节流订阅容器（默认 50–60ms），终端与桌面端共用 |
| `web/components/MarkdownText.tsx`、`Icons.tsx`、`Avatar.tsx`、`Mentions.tsx` | Desktop/Mobile 共用的安全 GFM、图标、头像与身份胶囊（迷你头像 + 成员色姓名，`@提及` 经 `IdentityScope` 渲染） |
| `web/lib/chatModel.ts`、`format.ts`、`avatars.ts`、`mentions.ts` | 房间/消息投影（连续多收件人同内容群发合并为单条 `mergedTo` 条目；成员私有模型文本仅在本人房间的跟踪视图显示）、文案派生、头像偏好与成员身份/`@` 别名分词 |
| [`model-protocol.ts`](../../src/shared/model-protocol.ts) | 无依赖的协议标识、兼容拼写与默认地址；配置、适配器与 Web 表单共用，Web 对共享工具层仅开放此文件 |
| [`web/lib/modelTypes.ts`](../../src/shared/web/lib/modelTypes.ts)、[`modelProfileFields.ts`](../../src/shared/web/lib/modelProfileFields.ts)、`modelDraft.ts`、`mobileModelDraft.ts` | 双端共用模型组类型、端点、别名继承及数值校验；只有桌面桥接保证返回文件路径。桌面高级字段与移动端脱敏草稿分别转换 |
| `web/components/ErrorBoundary.tsx` | 共用渲染错误边界 |
| `ui-copy/words.ts` | 共享前端词包；`buildWords(lang, labels = {})` 仅按语言与可选角色显示名构造，只服务展示，Web 不反向依赖 TUI |
| `web/tokens.css`、`finishing.css`、`components/SwipeRow.tsx` | 移动端从桌面共享层消费的视觉 token 与历史行交互原子 |

---

## 3. 消费方对照

| 消费方 | 使用方式 |
| :--- | :--- |
| `src/config/`、`src/adapters/snapshot/` | 直接导入 `jsonc` / `workspace-paths` / `run-locator` |
| `src/tui/` | 通过 `../shared/view/index.js` 导入视图层；`src/tui/index.ts` 保留同名 re-export 以兼容既有 SDK 消费者 |
| `desktop/` / `mobile/` | `@claw-view` 指向 `src/shared/view/index.ts`；`@claw-web` 指向 `src/shared/web/` |
| `src/shared/web/` | React 与 Web API 依赖由根开发依赖提供，Desktop/Mobile 构建均从源码打包；不生成独立运行时包 |

**事件与快照合并规则**：

- `RunView.sessionTouchedFiles` 仅记录会话快照提供的文件并集，不代表任一成员的写入。`getTouchedFileOwners(view)` 合并它与各 `Member.touchedFiles`，以 `/` 分隔的路径为键，成员 ID 列表为空表示作者未知。写入和编辑只在成功时归属，优先采用 `artifactPath`、结构化参数的 `path` 或旧 LAN 路径预览，不拆分显示摘要中的空格或冒号。
- `ConvItem.messageId` 对齐 `mailbox.send` / `user.message` 与 `userMessages[].id`，保持跨轮回放幂等，同文异 ID 分别保留。旧日志缺 ID 时只能按来源、文本和出现次数兼容。`ActiveQuestion.actorIds` 记录全部提问者，`actorId` 仍指首位，三端通过 `getAskerIds(view)` 读取。`runtime.persistence_error` 即使是临时事件或到达时已收到 `runtime.complete`，也会将视图切为停止并显示原因。
- 事件与快照共用会话窗口（超过 4256 条时裁掉最早 256 条）。只回放事件尾部或已裁剪时，`userMessages` 以最后一个命中窗口的 ID 为界：已知回复原位补附件，只追加其后缺失的回复，不把旧回复当作最新消息。没有重叠 ID 时按快照顺序恢复最近的回复。
- `Member.waitState` 仅投影当前有效等待。`waitReported` 是 `waitTargets` 减 `waitingFor` 的已结算集合。`wait.failed` 有剩余活边时继续等待，`suspended` 的故障恢复边不阻塞管理者。`runtime.deadlock` 的 `unresolved` 表示工作未决。仅回放历史事件时保留 `no_delivery` 的未发信提示。
- `Member.pendingMail` 可在运行、等待或手动暂停时非零，不据此改写运行时状态。`minion.sleep` / `minion.wake.end` 与 `minions[]` 提供 `status`、`retryable`，重试入口只在 `retryable === true` 时开放。瘦快照省略 `pendingMessages` 或 `waitStates` 时，不清除事件流中仍有效的计数或等待边。

**桌面与移动共用展示规则**：

- 原有船/旗品牌图形继续用于导航、连接页、关于弹窗及应用图标；品牌不属于皮肤，不参与词包、头像或调度。

- 词包仅随 `language` 切换；头像固定使用颜文字（内部偏好 `avatarPreset: 'kaomoji'`），不提供风格切换；强调色为 `yellow`（默认）/ `orange` / `pink` / `green`。偏好读取仅保留受支持字段；已移除的成员栏样式字段 `crewStyle` 按未知字段忽略，后续保存不再写回该字段，不影响其他设置。已移除的头像值统一回退 `kaomoji`，其他非法值回退默认或继承值。

- `UserPreferences.memberListPosition` 接受 `top`（默认）或 `sidebar`，仅供桌面端选择成员列表位置，沿用全局默认与项目覆盖；移动端不消费此字段。桌面布局与窄空间回退见[桌面端参考](DESKTOP.md#工作台状态与性能边界)。

- 消息展示依据显式通信记录，不从普通正文、运行结束或工具结果推断提问、交付或进展。姓名、消息原文、收件人、路由、真实状态与错误保留；历史问题继续通过实际问题与提问者路由回答。

- `cacheHitPercentages(view)` 返回累计输入缓存命中率 `overall` 和可选的最近一次 `latest`（整数百分比），无上报或无输入时为 `undefined`。`fmtCacheHit` 复用同一计算。
- [`memberActivity(view, member)`](../../src/shared/web/lib/format.ts) 返回 `tone`、短标签 `badge`、补充 `detail`、独立邮箱计数 `pending` 与合并 `text`；`memberStatusText` 取同一 `text`。依据进行中的工具、模型请求/压缩、最新流式片段**类型**展示动作，不展示片段正文、命令参数、错误或备注。不用运行结束推断某个成员已交付；无明确对象的 `waiting` 不表示待用户回复。模型队列位置仅指入队时的位置，不等同于普通待调度。
- [`canAnswerInRoom(view, room)`](../../src/shared/web/lib/chatModel.ts) 仅在有待答问题时允许从收件箱、群聊或实际提问成员的房间答复；旧快照缺提问人时回退主成员房间。`questionKey(view)` 结合会话、问题时间、正文与全部提问者作内存中的草稿/提交校验，无待答问题时为空串。

**验证边界是否被破坏**：

```powershell
# shared 不应出现对前端/适配器/能力的反向依赖（core/types 的类型导入除外）
rg "from '\.\./(tui|cli|adapters|capabilities)" src/shared

# 桌面端不应再引用终端前端的深路径
rg "@claw-tui/(model|adapter|state)" desktop/src
```

两条命令都应无输出。

---

## 4. 团队输出吞吐（TPS）

`getTeamThroughput(view, now?)` 是终端和桌面端统一的速率入口，替代最近完成请求的 `lastOutputRate`。它返回 `realtimeTps?`、`averageTps?`、`activeMs`，查询不会修改视图。

- **实时团队 TPS**：所有成员在同一个最近 10 秒窗口内的可观测输出 Token 估算之和 ÷ 窗口秒数；当前运行段不足 10 秒时使用实际时长。按流式 `model.delta` 到达时间记录文本、可见思考、工具名及参数；汉字/假名/韩文约 1 Token/字符，其他字符约 1 Token/4 字符，以小数累计，避免分片边界改变结果。前端标记 `≈`。不包含不可见推理；重试中已产生的可见输出仍属于当时吞吐。
- **整体平均 TPS**：所有成员累计 `usage.output` ÷ 累计运行秒数。包括普通请求、Compact 和带实际 usage 的失败请求；工具执行、模型等待与重试计入时间。请求进行中的用量直到最终 usage 到达才入账，因此运行中是已确认用量的阶段平均，完成后固定。
- **运行计时**：`runtime.start`/`user.resume` 开始一段，`user.question`/`runtime.stop`/`runtime.complete` 结束一段；同一逻辑任务的多轮累计，但排除用户等待、停止和轮次间隔。回放尚未关闭的旧运行时，下一个 `runtime.start` 以此前最后事件结束旧段，避免计入离线间隔；硬退出到最后事件之后的未记录运行时间无法恢复。
- **空闲与回放**：无新输出时实时值在 10 秒内衰减至 0；暂停、停止或完成时为 0，恢复后重新建立窗口。运行中尚未收到任何流式输出时实时值为 `undefined`（`--`）；仅有最终 usage 的非流式响应、历史事件回放不会制造实时尖峰。进行中的隐藏推理也可能表现为无可观测输出。
- **不重复计数**：`model.complete`/`model.error` 只更新准确累计用量，不把整次输出补进实时窗口；`hydrateFromState` 沿用现有成员用量去重规则，同步终态时结束计时。缺少事件时间信息的纯状态快照不推算历史平均耗时。

`RunView.throughput` 仅保存计时状态和近期样本，不进入运行账本；无需给每个成员先计算一个 TPS，也不依赖它们的请求起止时间一致。
