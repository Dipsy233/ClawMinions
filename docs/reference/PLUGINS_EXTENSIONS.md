# 插件宿主、MCP、Skills 与扩展边界参考

本文以当前源码（`v0.1.0`）为准，说明如何扩展新能力、替换 `Runner` / `ModelAdapter` / `SnapshotAdapter` / `Telemetry`，以及统一插件宿主（`ClawPlugin`）、零依赖 MCP 桥接和 `SKILL.md` 技能体系。实现入口：[`src/host/index.ts`](../../src/host/index.ts)、[`src/capabilities/mcp/index.ts`](../../src/capabilities/mcp/index.ts)、[`src/capabilities/skills/index.ts`](../../src/capabilities/skills/index.ts)。

---

## 1. 添加自定义能力（`Capability`）

1. 在 `src/capabilities/<name>/index.ts`（或通过插件）导出实现 `Capability` 接口的对象，**只导入 `src/core/types/index.ts` 共享类型**；通过 `execute(args, context)` 访问 `workspace`、`signal`、`runtime` 与 `emit`。
2. 在 `parameters` 中编写清晰的 JSON Schema，同时在 `execute` 内显式校验输入边界（执行链没有通用 JSON-Schema validator）；所有 IO 均应遵守输出截断、超时与 `context.signal` 取消。
3. 可加入 CLI 内置能力数组，或封装为 `ClawPlugin` 放入 `~/.clawminions/plugins/`（或 `<workspace>/.clawminions/plugins/`）自动发现。CLI 默认将已注册能力全部设为 `delegable: true` 授予初始成员。
4. 在对应测试文件中补充成功、坏参数、未授权调用与中断取消用例；若发出新事件，核对 `FileTelemetry` 识别逻辑。

```typescript
import type { Capability } from '../../core/types/index.js';

export const echoCapability: Capability = {
  name: 'example.echo',
  description: 'Return a short supplied string.',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  async execute(args, context) {
    if (context.signal.aborted) throw new Error('Aborted');
    if (typeof args.text !== 'string' || args.text.length > 1000) {
      throw new Error('text must be a string of at most 1000 characters');
    }
    return { text: args.text };
  },
};
```

> [!IMPORTANT]
> 不要在能力实现中导入具体 `Runtime` 类，也不要绕过 `context.invoke()` 调用未授权动作。

---

## 2. 替换执行器（`Runner`）

实现 `Runner.run(context): Promise<RunnerResult>` 并在构造 `Runtime` 时注入。`RunnerContext` 提供单次唤醒的 `messages`、`history`、只读 `minion`、当前 `capabilities`、`workspace`、`signal`、`invoke`、`emit` 等；Runner 自身不持有持久组织状态。

- **合作式取消**：将 `context.signal` 传递给外部请求或子进程，不能假设 Runtime 会强杀不响应中断的 Promise。
- **不可变历史**：不要原地修改 `context.history`，应返回新的完整 `history` 数组；`resetHistory` 会通过 `revision` 丢弃过时返回结果。
- **协议完整性**：自行保证 `assistant.toolCalls` 与 `tool` 结果之间的 `toolCallId` 完整配对，尤其是 `org.ask_user` / `org.complete` 触发中止后同一轮内剩余未执行工具的补齐。
- **用量与交付**：每次真实模型响应发出带 `usage` 的 `model.complete`（使用请求时捕获的别名）；普通返回文本不等于交付，必须通过 `context.invoke('org.complete', { output })` 且持有授权才完成任务。

生产工具循环实现见 [`src/runners/llm-loop/index.ts`](../../src/runners/llm-loop/index.ts) 与 [模型参考](MODELS.md)。

---

## 3. 统一插件宿主（`ClawPlugin` 与 `CliRuntimeBridge`）

[`src/host/index.ts`](../../src/host/index.ts) 提供零依赖插件体系（`PluginRegistry`、`loadPluginModule`、`ClawPlugin`、`ClawPluginAPI`、`CliRuntimeBridge`、`CliTuiHost`），支持三种加载路径：

- **双层目录自动发现**（默认模式）：扫描 `~/.clawminions/plugins/` 与 `<workspace>/.clawminions/plugins/` 下的单文件 `*.{mjs,js,cjs,ts}` 或含 `package.json`/`index.*`/`plugin.*` 的一级子目录；
- **配置与命令行**：单文件模式下通过 `config.plugins` 或 CLI `--plugin <path>` 按顺序显式加载；
- **编程式挂载**：通过根 SDK `main(args, { plugins, tui })` 传入。

插件形式支持 `setup(api)` 函数或 `{ name, setup }` 对象（`setup` 可返回清理回调）。`ClawPluginAPI` 暴露：

| API | 用途 |
| --- | --- |
| `addCapability(cap, opts?)` | 注册自定义能力；携带 `bundle` 时默认 `deferred: true` 延迟加载，可设 `{ immediate: true }` |
| `addCommand(cmd)` | 向交互式 TUI 注册自定义 `/` 斜杠命令 |
| `onModelSwitch(handler)` | 在启动激活或执行 `/model` 切换模型组时回调 `{ profile, getLimits, setLimits, loadLimitsFile }`，支持根据模型组 `meta` 自动联动切换配套预算 JSON |
| `setModelAdapter(factory)` | 替换底层 `ModelAdapter` |
| `setRunner(factory)` | 替换或包装 `Runner` |
| `addSnapshotMode(name, factory)` | 注册自定义工作区快照模式（供 `--snapshot <name>` 或 `limits.snapshot` 选用） |
| `onEvent(listener)` / `onState(listener)` | 监听运行事件流与状态持久化快照 |
| `setTuiHost(host)` | 替换交互式 TTY 前端宿主（未注册时默认挂载内置 `launchCliTui`） |

---

## 4. MCP 桥接与 `SKILL.md` 技能体系

### 4.1 零依赖 MCP 客户端（`src/capabilities/mcp/index.ts`）

- `connectMcpCapabilities(servers, options?)` 支持 `stdio`（`command`/`args?`/`env?`/`cwd?`）与 Streamable HTTP（`url`/`headers?`）两类服务端；
- 扫描 `~/.clawminions/mcp/` 与 `<workspace>/.clawminions/mcp/` 下的 `mcp.json` 与 `*.json`（支持 `${ENV}` 环境变量插值与 `tolerant` 容错连接状态汇总）；
- 所有 MCP 工具默认按服务名归入 `bundle` 并以 `deferred: true` 挂载——未调用 `cap.activate` 或通过 `"bundle:<name>"` 委派前，**零工具 Schema Token 开销**。

### 4.2 按需加载 `SKILL.md`（`src/capabilities/skills/index.ts`）

- `discoverSkills` 扫描 `~/.clawminions/skills/` 与 `<workspace>/.clawminions/skills/` 下的 `skills/<name>/SKILL.md`（或 `<name>.md`），仅解析 YAML frontmatter 的 `name` 与 `description`；
- 仅当存在已启用技能时注册只读能力 `skill.load`（`createSkillCapability`）；
- `LlmRunner` 仅在持有 `skill.load` 的成员静态系统提示词末尾列出技能名称与简介（不破坏 KV 前缀缓存，不向无关叶子成员注入噪音）；完整正文在模型调用 `skill.load(name)` 或用户在 TUI 中触发 `/skill:<name> <task>` 时按需读取。

---

## 5. 替换模型适配器 / 快照 / 遥测

- **模型适配器**：实现 `ModelAdapter.complete(ModelRequest): Promise<ModelResponse>`，输入内部别名、`ChatMessage[]`、`CapabilityDefinition[]` 与可选 `signal`，输出规范 `assistant` 消息与完整 `Usage`。供应商协议转换、工具名映射、错误诊断与取消均由适配器内部处理；不要在核心层引入固定模型档位枚举。
- **快照适配器**：实现 `SnapshotAdapter`（`capture` / `diff` / `restore`）并通过 `createOrgCapabilities(snapshot)` 或 `api.addSnapshotMode` 注册。快照适配器本身不负责会话历史，`org.restore` 完成文件恢复后才调用 `Runtime.resetHistory`。
- **遥测与持久化**：实现 `Telemetry.emit(event)` 即可替换事件接收器；`persistState` 是 `RuntimeOptions` 的独立可选回调，不属于 `Telemetry` 接口方法（`FileTelemetry` 额外提供 `onPersistState` 转发内存快照）。
