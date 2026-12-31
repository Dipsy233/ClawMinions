# 测试覆盖与验证边界

自动化验证分为根 Node 测试、桌面 Node 回归、移动端 Node 测试与 Playwright E2E 四套。验收以退出码 `0` 与完整的零失败汇总为准，分别核对 `tests/pass/fail/cancelled/skipped`，不以源码中的 `test()` 行数代替执行统计。全部基于本地文件系统、Shell/Git 或本地假 HTTP 服务运行，**无需真实 API Key**。

测试按主要被测职责归属；跨模块用例放 `integration/`，共用测试辅助放 `helpers/`。不为了目录对齐拆散断言，也不把所有跨层回归继续堆在 `runtime/`、`frontend/` 或 CLI 测试目录中。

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
- 参数、退出码、`--plain`、TTY 选择和单文件 bundle 的独立运行由 [`tests/cli/`](../../tests/cli/) 验证。调度机制由 `tests/core/` 的确定性 Runner 回归覆盖，模型工具循环与组合回归分别见 `tests/runners/`、`tests/integration/`。

---

## 1. 按职责定位测试

| 主要被测职责 | 测试位置 | 覆盖摘要 |
| :--- | :--- | :--- |
| 跨模块结构与公开入口 | [`tests/architecture/`](../../tests/architecture/) | 依赖方向、公开叶入口、运行时依赖环、type/value 边分类、纯类型控制契约与包导出映射。两端 `src/` 内随前端一起类型检查的测试也检查静态依赖边界，允许 Node 内置模块，不计入生产依赖环 |
| 调度、鉴权与邮箱 | [`tests/core/`](../../tests/core/) | 成员生命周期、显式通信、等待拓扑、预算、取消、恢复、退役与管理控制 |
| 模型工具循环 | [`tests/runners/`](../../tests/runners/) | 静态前缀、工具批并发、历史与私有文本隔离、wake 控制、压缩、步数与预算 |
| 模型、快照与 telemetry 适配器 | [`tests/adapters/`](../../tests/adapters/) | 协议/SSE、请求并发与退避、附件存储、快照一致性、事件与费用账本 |
| 能力工具 | [`tests/capabilities/`](../../tests/capabilities/) | 组织工具、工作区读写/CAS/写域、Shell 与工具授权 |
| 后端生产组合与会话 | [`tests/backend/`](../../tests/backend/) | 控制桥、焦点与多会话、资源热变更、观察者隔离、持久化、索引与续跑 |
| 配置与运行档案 | [`tests/config/`](../../tests/config/)、[`tests/runs/`](../../tests/runs/) | 配置校验/覆盖、工作区兼容迁移、档案定位与历史 |
| 插件 | [`tests/plugins/`](../../tests/plugins/) | 插件注册、配置/脚手架、模型钩子与隔离 |
| 展示投影与终端 | [`tests/presentation/`](../../tests/presentation/)、[`tests/tui/`](../../tests/tui/) | 状态水合、显式消息与等待语义、成员资料、TPS、Web 房间投影、终端宽度与布局 |
| 入口与分发 | [`tests/cli/`](../../tests/cli/)、[`tests/debug/`](../../tests/debug/)、[`tests/updates/`](../../tests/updates/)、[`tests/scripts/`](../../tests/scripts/) | CLI 参数/退出码、Debug 黑盒调用、更新渠道与发布/打包链 |
| 跨模块组合 | [`tests/integration/`](../../tests/integration/) | 模型、运行时、工具、MCP、技能、媒体与展示的组合回归 |
| 桌面 Node 回归 | [`desktop/tests/unit/`](../../desktop/tests/unit/)、[`integration/`](../../desktop/tests/integration/) | 组件纯逻辑、视图刷新与计时器依赖检查、SDK Worker 与工作区宿主、RPC、LAN、媒体、模型配置和多端问题回答 |
| 移动端 Node 回归 | [`mobile/src/features/`](../../mobile/src/features/)、[`lib/`](../../mobile/src/lib/)、[`integration/`](../../mobile/src/integration/) | LAN 连接/传输与重连、附件缓存隔离、聊天草稿、偏好，以及模型配置跨模块回归；纯共享 Web 用例归根 `tests/presentation/web/` |
| 浏览器端到端 | [`desktop/tests/*.spec.ts`](../../desktop/tests/) | 桌面交互、会话恢复、消息与未读边界、设置、产物/Diff、真实 LAN 移动网页与图片流程 |

Node 入口只发现 `*.test.ts` / `*.test.mjs`；桌面 Playwright 仅发现 `*.spec.ts`。两套测试共享 `desktop/tests/` 父目录，但不会互相收集。浏览器截图仍需人工视觉确认，不以 DOM 通过代替观感验收。

---

## 2. 本地验证命令

**首次准备**：安装 Node.js 22 或更高版本与 Git。完整验证需分别安装根目录、桌面端和移动端依赖，在仓库根目录依次执行 `npm ci`、`npm --prefix desktop ci`、`npm --prefix mobile ci`。

浏览器回归另需 Chromium：在 `desktop/` 下运行 `npx playwright install chromium`（Linux 若需一并安装系统依赖，用 `npx playwright install --with-deps chromium`），或将 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指向本机已有的 Chromium 可执行文件。

以下命令回到仓库根目录，由一名验证者串行执行。`npm run check` 已包含 `npm run build`；若只运行桌面 Node 回归，需先单独构建 `dist/` 供桥接测试使用。

`npm test` 默认递归收集 `tests/` 中的 `*.test.ts` 和 `*.test.mjs`；指定目录或文件可定向验证，例如 `npm test -- tests/capabilities/org`。由 [测试入口](../../scripts/dev/test.mjs) 枚举文件，不依赖 Shell 展开 `**`；子进程默认使用 [`tests/tsconfig.json`](../../tests/tsconfig.json) 为 tsx 解析 `@claw-view` / `@claw-web`，可由显式 `TSX_TSCONFIG_PATH` 覆盖，此配置不新增测试源码的完整 tsc 覆盖，也不改变发布构建范围。Node 测试的并发与超时见 [CLI 配置](CLI_CONFIG.md)。

[Playwright](../../desktop/playwright.config.ts) 按可用逻辑核数的四分之一向下取整，限 1–4 个 worker，整套超时 180 秒。默认按文件并行；[主题配色用例](../../desktop/tests/theme-colors.spec.ts) 各有独立的浏览器上下文、模拟桥接和截图目录，因此文件内也可并行，仍共用上述 worker 上限。

```powershell
npm run check                                           # 先构建（tsc 编译 src/、打单文件 bundle），再运行根 Node 测试
npm run pack -- --target=cli                            # CLI 打包
node scripts/dev/bench-scale.mjs                        # build 后运行离线微基准（含 3000 人链式 wait、重复搜索结果的 wire 折叠与显式 sleep）
node --import tsx scripts/dev/test.mjs desktop/tests     # Desktop Node 回归（不收集 Playwright spec）
npm --prefix mobile test                                # 移动端单测回归
npm --prefix desktop run typecheck                       # 桌面前端类型检查
npm --prefix mobile run typecheck                        # 移动前端类型检查
npm --prefix desktop run test:e2e                       # Chromium 回归，含 LAN 移动网页
```

---

## 3. 证据分级边界

- **本地单测 + 假 HTTP**：只证明代码契约、协议编解码与调度机制正确，**不代表真实模型服务商兼容性或真实任务的组队质量/性价比**。
- **真实模型效果**：必须在外部工作区配置真实 API 端点进行黑盒对照验证（盲测质量、耗时、请求数与 Token 消耗）。
