# 测试覆盖与验证边界

当前自动化测试共 **155 项**（12 个 `tests/*.test.ts` 文件）+ **3 项**桌面桥接独立回归。全部基于本地文件系统、Shell/Git 或本地假 HTTP 服务运行，**无需真实 API Key**。

---

## 1. 自动化测试清单

| 测试文件 | 数量 | 核心覆盖范围 |
| :--- | ---: | :--- |
| [`tests/runtime.test.ts`](../../tests/runtime.test.ts) | 19 | 动态递归委派、默认 `0` 上限、多级 `AcceptanceGate` 叠加、`delegable` 鉴权、邮箱并发、等待环检测、增量 `configure` 与 `manager` 移交、严格 Schema 占位容错 |
| [`tests/recovery.test.ts`](../../tests/recovery.test.ts) | 28 | 失败交还与 `dead_letter`、`stalled`/`error_loop`/`max_steps` 暂停、`spawn_team` 互通/`brief`/`stepBack`、`waitFor`/`waitMode` 结算、`recursive` 退役、`hydrate`/`continueRun` 与 `0.2x` 缓存预算 |
| [`tests/model.test.ts`](../../tests/model.test.ts) | 31 | 四大协议假 HTTP/SSE 往返、混编团队、跨步推理签名重放、流假死/退避重试、`length` 截断自愈、多模态、云端缓存归一、静态前缀/步长折叠与有界只读并发 |
| [`tests/workspace.test.ts`](../../tests/workspace.test.ts) | 13 | 原子写、行号/模糊编辑、`Delta Read`、CRLF 归一、`search` 并发与忽略目录、`shell` ANSI 清洗与 Git 快速追踪、`git-shadow` 零拷贝快照/GC、CAS 冲突检测 |
| [`tests/composition.test.ts`](../../tests/composition.test.ts) | 20 | `FileTelemetry` 账本/缓存折扣/单价、`loadConfig` 校验、MCP 桥接、`bundle` 延迟激活、`writablePaths` 拦截、`seedFiles`、`trace`、`scope:"target"` 局部恢复、`DEFAULT_PRIME_PROMPT` 一致性 |
| [`tests/compact.test.ts`](../../tests/compact.test.ts) | 10 | `compact.json` 覆盖、窗口/次数触发、256K 文本与文件读取压缩、增量摘要、跨进程校验与四协议限额 |
| [`tests/tui.test.ts`](../../tests/tui.test.ts) | 7 | 4 主题与确定性头像、Store/4 面板列宽对齐、`watch mock --dump`、四套文案包、`inline` 滚动区与 `/` 命令、未设单价提示与 `ephemeral` 流过滤 |
| [`tests/cli.test.ts`](../../tests/cli.test.ts) | 6 | 编译后 CLI 本地 HTTP 端到端、`--opt=value`/`--`/`.env`、`CliRuntimeBridge` 首帧回放与多会话保活切换、`continueRun(targetId)`、缺凭据不建 `.clawminions`、`resume` 复用运行目录并累计账本 |
| [`tests/plugins.test.ts`](../../tests/plugins.test.ts) | 5 | `loadPluginModule` / `PluginRegistry`、子目录清单、LIFO 清理、`setModelAdapter`/`setRunner`/`addSnapshotMode`、`/reload` 热重载 |
| [`tests/productization.test.ts`](../../tests/productization.test.ts) | 6 | 双层目录发现、旧配置与 `.claw` 运行目录迁移、运行 GC、顶层凭据继承、`/model` 联动 `onModelSwitch`、`/skill:<name>`、单文件 bundle 交付与粘贴折叠/`@文件` |
| [`tests/user-contact.test.ts`](../../tests/user-contact.test.ts) | 5 | `"user"` 联系端点分享与自然收敛、`continueRun(targetId)` 定向续写、运行中消息建立回信联系、保留名 `"user"` 与隔离校验 |
| [`tests/ergonomic-tools.test.ts`](../../tests/ergonomic-tools.test.ts) | 5 | 无点号短名与旧别名兼容、`edit` 模糊匹配与 `"N\| "` 误粘检测、`spawn_team` 省略 `capabilities`、`send({ to })` 与未授权自纠提示 |
| [`desktop/bridge/directed-messaging.test.mjs`](../../desktop/bridge/directed-messaging.test.mjs) | 3 | 桌面目标解析、完成后成员房间输入/退役只读边界、NDJSON 桥接 `targetId`/`maxTokens` 透传 |

---

## 2. 本地验证命令

```powershell
npm run check                                           # tsc 类型检查（src/）+ 155 项测试
npm run build                                           # 编译 dist/、复制提示词、打单文件 bundle
npm run demo                                            # 离线确定性机制演示（single / dynamic / recursive）
node scripts/dev/bench-scale.mjs                            # build 后运行离线微基准（含 3000 人链式 wait）
node --test desktop/bridge/directed-messaging.test.mjs  # 桌面桥接 3 项回归
```

---

## 3. 证据分级边界

- **本地单测 + 假 HTTP + `npm run demo`**：只证明代码契约、协议编解码与调度机制正确，**不代表真实模型服务商兼容性或真实任务的组队质量/性价比**。
- **真实模型效果**：必须在外部工作区配置真实 API 端点进行黑盒对照验证（盲测质量、耗时、请求数与 Token 消耗）。
