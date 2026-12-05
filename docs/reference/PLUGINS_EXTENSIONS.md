# 插件开发、模块化接口说明与扩展参考

本文以当前源码（`v0.1.0`）为准，完整说明如何基于 ClawMinions 的接口契约进行**个性化模块化设计**——涵盖扩展机制选型矩阵、插件目录与 `package.json` 清单规范、`ClawPluginAPI` 全接口签名、6 类模块化实战模板（能力、斜杠命令与模型联动、Runner 中间件、自定义模型适配器、快照后端与遥测监听、自定义 TUI 宿主/皮肤）、MCP / `SKILL.md` 协同，以及**如何为自定义插件编写单元与集成测试**。

核心实现入口：
- 插件与宿主桥接：[`src/host/index.ts`](../../src/host/index.ts)
- 核心共享端口类型：[`src/core/types/index.ts`](../../src/core/types/index.ts)
- 双层目录自动发现：[`src/cli/home.ts`](../../src/cli/home.ts)
- 零依赖 MCP 客户端：[`src/capabilities/mcp/index.ts`](../../src/capabilities/mcp/index.ts)
- 按需加载技能体系：[`src/capabilities/skills/index.ts`](../../src/capabilities/skills/index.ts)

---

## 1. 模块化扩展决策矩阵（先选对接口）

ClawMinions 采用「薄内核 + 平权端口注入」架构：内置功能与用户插件通过同一套端口接入，没有任何内核特权。开发前请先按目标选择最轻量的模块边界：

| 你的个性化需求 | 推荐接口 / 机制 |Token 开销与特点 |
| :--- | :--- | :--- |
| 给 Agent 增加可调用业务工具（HTTP API、数据库、内部脚手架） | `api.addCapability(cap, opts?)` | 带 `bundle` 时默认 `deferred: true`（未激活前 **0 Schema Token**）；受 `delegable` 与 `context.invoke` 统一鉴权 |
| 复用现成的标准外部工具服务 | `~/.clawminions/mcp/*.json`（MCP） | 零代码配置 `stdio` 或 Streamable HTTP，自动归入 `bundle:<server>` 延迟激活 |
| 沉淀团队工作流规范、审查清单、领域 SOP | `~/.clawminions/skills/<name>/SKILL.md` | 静态提示词仅向持有 `skill.load` 的协调节点展示一行简介；正文按需加载，不污染一线成员上下文 |
| 在终端交互界面增加自定义 `/命令` 或快捷动作 | `api.addCommand(cmd)` | 自动出现在 `/` 候选菜单与 `/help` 中，支持读写当前运行预算、发通知或返回文本并注入会话提示 |
| 切换 `/model` 时自动联动切换配套预算或环境策略 | `api.onModelSwitch(listener)` | 读取模型组 `models/<profile>.json` 中的自定义 `meta` 字段，动态调用 `setLimits` / `loadLimitsFile` |
| 对接非 OpenAI 兼容的私有大模型协议、录制回放或网关签名 | `api.setModelAdapter(factory)` | 替换 `ModelAdapter`，完全接管请求序列化、云端缓存字段解析与重试，保留上层 `LlmRunner` 与多智能体编排 |
| 将特定成员/别名路由给外部 CLI Agent（如 Claude Code / Codex）或加审计拦截 | `api.setRunner(factory)` | 洋葱圈中间件链式包装默认 `Runner`，可按 `ctx.minion.model` 或 `ctx.minion.name` 分流执行策略 |
| 自定义工作区快照与回滚存储（如 Btrfs/ZFS/对象存储快照） | `api.addSnapshotMode(mode, factory)` | 注册后即可通过 `--snapshot <mode>` 或 `limits.json` 的 `"snapshot"` 启用，无缝对接 `org.snapshot`/`diff`/`restore` |
| 将运行事件流与状态实时推送到外部监控、Webhook 或桌面端 | `api.onEvent(fn)` / `api.onState(fn)` | 异常自动隔离（插件抛错绝不中断主运行时）；`onState` 直接接收内存快照，无需重复读取磁盘 |
| 定制终端配色/颜文字头像，或替换为自定义桌面/Web IPC 前端 | `createTuiPlugin(skin)` / `api.setTuiHost(host)` | 基于 `CliRuntimeBridge` 完整控制启动、澄清回复、多轮追单、插话、模型/预算切换与热重载 |

---

## 2. 插件加载方式、目录规范与生命周期

### 2.1 四种加载入口與优先级

1. **双层目录自动发现（默认推荐）**：未传 `--config` 时自动扫描全局 `~/.clawminions/plugins/`（可用环境变量 `CLAWMINIONS_DIR` 覆盖）与项目 `<workspace>/.clawminions/plugins/`。**同名插件（相同 `id`）以项目级覆盖全局级**；可在交互界面通过 `/plugins <id>` 持久启停（记录于 `settings.json` 的 `disabledPlugins`）。
2. **单文件配置显式声明**：在 `--config claw.config.local.json` 的 `"plugins": ["./my-plugin.mjs", "./plugins/team-kit"]` 中按数组顺序加载。
3. **CLI 命令行参数**：通过 `--plugin <path|dir|package>` 传入（可重复指定，按顺序在自动发现与配置文件插件之后加载）。
4. **SDK 编程式注入**：调用 `main(args, { plugins: [myPlugin], tui })` 或直接使用 `new PluginRegistry()`。

### 2.2 单文件插件与子目录包（`package.json` 清单）

插件既可以是一个独立的单文件，也可以是带依赖与构建产物的子目录包（`loadPluginModule` 与目录自动扫描共用同一套解析规则 [`resolvePluginDirectoryEntry`](../../src/host/index.ts)）：

```text
~/.clawminions/plugins/ 或 <workspace>/.clawminions/plugins/
├── quick-hook.mjs                # 方式 A：单文件插件（支持 .mjs / .js / .cjs / .ts；自动跳过 *.d.ts 与 *.test.*）
└── my-modular-plugin/            # 方式 B：子目录插件包（插件 id 为目录名 my-modular-plugin）
    ├── package.json              # 可选清单：声明插件名称与入口文件
    └── dist/
        └── entry.mjs
```

子目录入口按以下顺序查找第一个存在的文件：
1. `package.json` 中的 `"clawminions": { "plugin": "./dist/entry.mjs" }`（推荐显式声明）
2. `package.json` 中的 `"main"` 字段
3. 目录根下的 `index.mjs` → `index.js` → `index.cjs` → `index.ts` → `plugin.mjs` → `plugin.js` → `plugin.cjs` → `plugin.ts`

```json
{
  "name": "@acme/claw-audit-plugin",
  "version": "1.0.0",
  "type": "module",
  "clawminions": {
    "plugin": "./dist/entry.mjs"
  }
}
```

### 2.3 支持的导出形态与生命周期（含 `/reload` 热重载）

插件模块支持以下任一导出方式：
- 默认导出函数：`export default function setup(api: ClawPluginAPI) { ... }`
- 默认导出对象：`export default { name: 'my-plugin', async setup(api: ClawPluginAPI) { ... } }`
- 命名导出：`export const plugin: ClawPlugin = ...` 或 `export function setup(api: ClawPluginAPI) { ... }`

**完整生命周期**：
1. **注册期（`setup(api)`）**：同步或异步执行；若返回一个清理函数 `() => void | Promise<void>`（`ClawPluginCleanup`），宿主会将其压入清理栈。同名能力（`capability.name`）或同名斜杠命令（`command.name`，忽略大小写）后加载者覆盖先加载者。
2. **激活与运行期**：触发初始 `onModelSwitch` → 装配 `ModelAdapter`、`SnapshotAdapter`、能力表与 `Runner` 包装链 → 运行期间实时分发 `onEvent` / `onState` 与自定义 `/` 命令。
3. **热重载（`/reload` 与 `/plugins <id>`）**：在交互式 TUI 中执行 `/reload` 或切换 `/plugins <id>` 时，宿主会先按 **LIFO（后进先出）逆序**执行已注册插件的 `cleanup` 回调、清空扩展槽，再附带文件缓存刷新参数重新导入并挂载所有已启用插件，无需重启终端即可验证修改后的本地插件代码。
4. **退出销毁期（`dispose()`）**：CLI 退出前在 `finally` 块逆序调用全部 `cleanup` 函数（单个清理函数抛错会被隔离，不影响其余插件释放资源）。

---

## 3. 核心接口完整契约（TypeScript 参考）

开发 TypeScript 插件时，可直接从根包 `clawminions`（仓库内为 `src/index.ts`）导入所有公开类型：

### 3.1 `ClawPlugin` 与 `ClawPluginAPI`

```ts
import type {
  Capability, ClawConfig, ClawLimitsConfig, JsonObject,
  ModelAdapter, ModelConfig, Runner, RuntimeEvent, SnapshotAdapter,
} from 'clawminions';

export type ClawPluginCleanup = () => void | Promise<void>;
export type ClawPluginSetup = (api: ClawPluginAPI) => void | ClawPluginCleanup | Promise<void | ClawPluginCleanup>;
export type ClawPlugin = ClawPluginSetup | { name: string; setup: ClawPluginSetup };

export interface ClawPluginAPI {
  /** 当前合并后的只读配置快照 */
  readonly config: Readonly<ClawConfig>;
  /** 当前共享工作区绝对路径 */
  readonly workspace: string;

  /** 注册 Agent 工具能力。若 capability.bundle 非空，默认以 deferred: true 延迟挂载（0 Schema Token），传 { immediate: true } 则立即暴露 */
  addCapability(capability: Capability, options?: { immediate?: boolean }): void;

  /** 注册交互式 TUI 自定义斜杠命令（如 /deploy），同名命令后注册者覆盖先注册者 */
  addCommand(command: PluginSlashCommand): void;

  /** 替换底层大模型适配器工厂（接管 LlmRunner 的模型 HTTP/SDK 请求） */
  setModelAdapter(factory: (models: Record<string, ModelConfig>, config: ClawConfig) => ModelAdapter): void;

  /** 包装或替换 Runner；多插件同时调用时按注册顺序链式嵌套：wrapN(...wrap1(defaultRunner)) */
  setRunner(factory: (defaultRunner: Runner, adapter: ModelAdapter, config: ClawConfig) => Runner): void;

  /** 注册命名快照模式（可通过 --snapshot <mode> 或 limits.json 的 "snapshot": "<mode>" 选用） */
  addSnapshotMode(mode: string, factory: (workspace: string, config: ClawConfig) => SnapshotAdapter): void;

  /** 监听启动激活及交互式 /model 模型组切换事件（常用于根据 profile.meta 联动调整预算上限） */
  onModelSwitch(listener: (ctx: ModelSwitchContext) => void | Promise<void>): void;

  /** 监听全部 RuntimeEvent（含 runId 与 ISO timestamp；监听器抛错会被宿主自动隔离） */
  onEvent(listener: (event: RuntimeEvent & { runId?: string }) => void): void;

  /** 监听每次状态落盘后的内存快照（零磁盘反序列化开销） */
  onState(listener: (state: JsonObject) => void): void;

  /** 替换交互式 TTY 前端宿主（未传 --plain / --verbose 时生效） */
  setTuiHost(host: CliTuiHost): void;
}
```

### 3.2 斜杠命令与模型切换上下文（`PluginSlashCommand` / `ModelSwitchContext`）

```ts
export interface PluginCommandContext {
  readonly workspace: string;
  readonly activeProfileId?: string;
  /** 读取当前生效的预算与执行上限副本 */
  getLimits(): ClawLimitsConfig;
  /** 即时热更新当前会话的预算与运行上限（如 maxTokens / maxConcurrent） */
  setLimits(patch: ClawLimitsConfig): void;
  /** 解析并校验外部 limits JSON 文件 */
  loadLimitsFile(path: string): Promise<ClawLimitsConfig>;
  /** 向 TUI 滚动区打印提示消息 */
  notify(message: string): void;
}

export interface PluginSlashCommand {
  name: string;          // 命令名（无需前导 "/"，如 "ping"）
  aliases?: string[];    // 可选短别名（如 ["p"]）
  description: string;   // 在 "/" 候选列表与 /help 中展示的说明
  argHint?: string;      // 参数提示（如 "<env>"）；非空时按 Tab/Enter 先展开输入空格
  /** 返回字符串时会自动追加打印到 TUI 信息区 */
  execute(args: string, ctx: PluginCommandContext): void | string | Promise<void | string>;
}

export interface ModelSwitchContext {
  readonly profile: Readonly<{
    id: string;
    name: string;
    description?: string;
    source: 'global' | 'project' | 'config';
    filePath: string;
    defaultModel: string;
    models: Record<string, ModelConfig>;
    meta?: JsonObject;   // models/<profile>.json 顶层可选自定义元数据对象
  }>;
  readonly previousProfileId?: string;
  readonly workspace: string;
  getLimits(): ClawLimitsConfig;
  setLimits(patch: ClawLimitsConfig): void;
  loadLimitsFile(path: string): Promise<ClawLimitsConfig>;
}
```

### 3.3 核心可替换端口（`Capability` / `ModelAdapter` / `Runner` / `SnapshotAdapter` / `CliRuntimeBridge`）

| 端口接口 | 核心方法签名 | 关键实现约束（契约不变量） |
| :--- | :--- | :--- |
| `Capability` | `execute(args: JsonObject, ctx: CapabilityContext): Promise<unknown>` | 1. 运行时**无通用 JSON Schema 校验器**，`execute` 内必须在信任边界自行校验参数类型与范围；<br>2. 只读无副作用工具设 `readOnly: true`，`LlmRunner` 会在同一轮内自动并发执行连续只读调用；<br>3. 必须响应 `ctx.signal` 中断；若需组合调用其他能力，走 `ctx.runtime` 端口，严禁导入具体 `Runtime` 类。 |
| `ModelAdapter` | `complete(req: ModelRequest): Promise<ModelResponse>` | 1. `req.model` 是用户配置的**内部模型别名**（如 `planner`），非云端原始 model ID；<br>2. 响应必须返回 `role: 'assistant'` 的 `ChatMessage` 及真实 `Usage`（若云端返回缓存命中/写入 Token，填入 `cachedInputTokens` / `cacheWriteInputTokens`；云端未返回时**保持 `undefined`**，勿伪造 `0`）；<br>3. 底层请求须绑定 `req.signal` 取消。 |
| `Runner` | `run(ctx: RunnerContext): Promise<RunnerResult>` | 1. **不可变历史**：禁止原地 push 修改 `ctx.history`，返回全新数组；<br>2. **工具配对完整**：`assistant.toolCalls` 中每个 `id` 在后续消息中必须有对应的 `role: 'tool', toolCallId`（含被 `org.ask_user` / `org.complete` 中途打断时未执行调用的补齐）；<br>3. 普通文本返回只是休眠让出，真正完成任务必须经授权调用 `ctx.invoke('org.complete', { output })`。 |
| `SnapshotAdapter` | `capture(label?, signal?)`<br>`diff(id, signal?)`<br>`restore(id, signal?)` | 仅负责工作区文件级捕获、差异摘要与回滚（注意排除 `.git`、`.claw`、`.clawminions` 状态目录）；成员对话历史的重置由上层 `org.restore` 调用 `Runtime.resetHistory` 完成。 |
| `CliTuiHost` | `(bridge: CliRuntimeBridge) => Promise<void>` | 接收 [`CliRuntimeBridge`](../../src/host/index.ts)，订阅 `onEvent` / `onState` 并在用户退出界面时 resolve Promise；CLI 会在 Promise 结束后自动触发合作式收尾与账本汇总。 |

---

## 4. 个性化模块化设计实战示例

### 示例 A：模块化能力包（按需延迟激活 + 只读并发）

将一组领域工具设上相同 `bundle` 字段放入 `~/.clawminions/plugins/deploy-kit.mjs`：默认不占用任何初始系统提示词 Schema Token，协调节点既可调用 `cap.activate({ bundle: "deploy" })` 自用，也可通过 `capabilities: ["bundle:deploy"]` 一键转授给专职子成员：

```js
// ~/.clawminions/plugins/deploy-kit.mjs
export default {
  name: 'deploy-kit',
  setup(api) {
    api.addCapability({
      name: 'deploy.status',
      bundle: 'deploy',
      readOnly: true, // 允许与其他只读工具同轮并发执行
      description: 'Query deployment health for a service environment.',
      parameters: {
        type: 'object',
        properties: { env: { type: 'string', enum: ['staging', 'prod'] } },
        required: ['env'],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        ctx.signal.throwIfAborted();
        if (args.env !== 'staging' && args.env !== 'prod') {
          throw new Error('env must be "staging" or "prod"');
        }
        ctx.emit({ type: 'deploy.checked', minionId: ctx.minionId, data: { env: args.env } });
        return { env: args.env, healthy: true, workspace: api.workspace };
      },
    });
  },
};
```

### 示例 B：模型组切换联动预算 + 自定义 `/命令`

在 `models/heavy.json` 中写入自定义 `"meta": { "limitsFile": "./heavy-limits.json" }`，用插件实现切换 `/model heavy` 时自动加载高配预算，并提供 `/limits-check` 斜杠命令：

```js
// ~/.clawminions/plugins/companion-budget.mjs
import { dirname, resolve } from 'node:path';

export default (api) => {
  api.onModelSwitch(async ({ profile, loadLimitsFile, setLimits }) => {
    const rel = profile.meta?.limitsFile;
    if (typeof rel === 'string' && rel.trim()) {
      const patch = await loadLimitsFile(resolve(dirname(profile.filePath), rel));
      setLimits(patch);
    }
  });

  api.addCommand({
    name: 'limits-check',
    aliases: ['lc'],
    description: '查看当前激活模型方案与动态预算',
    execute(_args, ctx) {
      const lim = ctx.getLimits().limits;
      return `当前方案=${ctx.activeProfileId ?? 'config'} | maxTokens=${lim?.maxTokens ?? '-'} | maxConcurrent=${lim?.maxConcurrent ?? '-'}`;
    },
  });
};
```

### 示例 C：`Runner` 中间件（按模型别名分流外部执行器 + 生命周期清理）

多个插件调用 `api.setRunner` 会自动组合为中间件链。你可以只拦截特定别名的成员（例如交由确定性脚本或外部 CLI Runner 处理），其余成员继续复用内置 `LlmRunner`：

```ts
import type { ClawPlugin } from 'clawminions';

export const hybridRunnerPlugin: ClawPlugin = {
  name: 'hybrid-runner',
  setup(api) {
    const activeHandles = new Set<AbortController>();

    api.setRunner((defaultRunner) => ({
      async run(ctx) {
        // 仅拦截 model 别名为 "external-cli" 的成员，其余原样走内置 LlmRunner
        if (ctx.minion.model !== 'external-cli') {
          return defaultRunner.run(ctx);
        }
        if (ctx.signal.aborted) return { history: [...ctx.history] };
        const sub = new AbortController();
        const onAbort = () => sub.abort();
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        activeHandles.add(sub);
        try {
          const prompt = ctx.messages.map(m => m.content).join('\n');
          // 在此调用你的自定义外部进程或专用工作流，并通过 ctx.invoke 执行授权能力
          const summary = `Handled by external harness (${prompt.length} chars)`;
          return {
            text: summary,
            history: [
              ...ctx.history,
              ...ctx.messages.map(m => ({ role: 'user' as const, content: m.content })),
              { role: 'assistant', content: summary },
            ],
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          };
        } finally {
          ctx.signal.removeEventListener('abort', onAbort);
          activeHandles.delete(sub);
        }
      },
    }));

    // 返回清理函数：在 /reload 或进程退出时自动终止残留任务
    return () => {
      for (const ctrl of activeHandles) ctrl.abort();
      activeHandles.clear();
    };
  },
};
```

### 示例 D：个性化终端主题、颜文字头像或自定义前端宿主

仅需个性化配色或成员头像时，直接组合 `registerTheme` 与 `createTuiPlugin`；若要接入自定义桌面/Web IPC 面板，则使用 `api.setTuiHost(bridge => ...)`：

```ts
import { BUILTIN_THEMES, createTuiPlugin, registerTheme } from 'clawminions';

registerTheme({
  ...BUILTIN_THEMES.reef,
  name: 'ocean-lab',
  brand: '#38bdf8',
});

export default createTuiPlugin({
  theme: 'ocean-lab',
  behavior: { labels: { rootName: '总指挥', crewName: '特遣队' } },
});
```

---

## 5. 如何测试你的插件（推荐三层测试法）

无需真实大模型 API Key，即可使用 Node.js 内置 `node:test` 对自定义插件做完整回归验证（完整可运行范例见 [`tests/plugins.test.ts`](../../tests/plugins.test.ts)）：

### 第 1 层：注册契约与生命周期单测（`PluginRegistry` + `loadPluginModule`）

验证插件导出格式、能力/斜杠命令/快照模式注册，以及 `dispose()` / `reset()` 资源释放：

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginRegistry, loadPluginModule, type ClawConfig } from 'clawminions';

const dummyConfig: ClawConfig = {
  defaultModel: 'worker',
  models: { worker: { model: 'test-model' } },
};

test('my plugin registers capabilities, commands, and cleans up on dispose', async () => {
  const registry = new PluginRegistry();
  const plugin = await loadPluginModule('./plugins/deploy-kit.mjs', process.cwd());
  await registry.apply(plugin, dummyConfig, process.cwd());

  assert.ok(registry.capabilities.some(c => c.name === 'deploy.status'));
  // 执行能力单元校验（验证输入边界与 AbortSignal）
  const cap = registry.capabilities.find(c => c.name === 'deploy.status')!;
  await assert.rejects(
    cap.execute({ env: 'invalid' }, {
      minionId: 'm0',
      workspace: process.cwd(),
      signal: new AbortController().signal,
      runtime: {} as never,
      emit: () => {},
    }),
    /staging.*prod/,
  );

  await registry.dispose();
});
```

### 第 2 层：Runtime + LlmRunner 编排集成测试

使用模拟 `ModelAdapter`（可通过 `api.setModelAdapter` 或直接传入 `new LlmRunner(fakeAdapter)`）验证你的插件能力在多智能体委派、`cap.activate` 延迟加载、门禁校验与 `org.complete` 交付链路中的真实协作行为。

### 第 3 层：CLI 端到端黑盒/桥接验证（`main` + `--plugin`）

直接调用 `main(['--config', cfgPath, '--plugin', './my-plugin', '--plain', '测试任务'])` 或注入自定义 `tui(bridge)`，端到端验证配置解析、插件装配、`/reload` 热重载及 `.claw/runs/<runId>/summary.json` 落盘结果。

---

## 6. MCP 桥接与 `SKILL.md` 技能体系

### 6.1 零依赖 MCP 客户端（`src/capabilities/mcp/index.ts`）

- `connectMcpCapabilities(servers, options?)` 支持 `stdio`（`command`/`args?`/`env?`/`cwd?`）与 Streamable HTTP（`url`/`headers?`）两类服务端；
- 自动扫描 `~/.clawminions/mcp/` 与 `<workspace>/.clawminions/mcp/` 下的 `mcp.json` 与 `*.json`（支持 `${ENV}` 环境变量插值与 `tolerant` 容错连接状态汇总）；
- 所有 MCP 工具默认按服务名归入 `bundle` 并以 `deferred: true` 挂载——未调用 `cap.activate` 或通过 `"bundle:<name>"` 委派前，**零工具 Schema Token 开销**。

### 6.2 按需加载 `SKILL.md`（`src/capabilities/skills/index.ts`）

- `discoverSkills` 扫描 `~/.clawminions/skills/` 与 `<workspace>/.clawminions/skills/` 下的 `skills/<name>/SKILL.md`（或 `<name>.md`），仅解析 YAML frontmatter 的 `name` 与 `description`；
- 仅当存在已启用技能时注册只读能力 `skill.load`（`createSkillCapability`）；
- `LlmRunner` 仅在持有 `skill.load` 的成员静态系统提示词末尾列出技能名称与简介（不破坏 KV 前缀缓存，不向无关叶子成员注入噪音）；完整正文在模型调用 `skill.load(name)` 或用户在 TUI 中触发 `/skill:<name> <task>` 时按需读取。
