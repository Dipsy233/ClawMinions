# 插件、MCP 与 Skill 扩展参考

实现：[`src/host/index.ts`](../../src/host/index.ts)、[`src/capabilities/mcp/index.ts`](../../src/capabilities/mcp/index.ts)、[`src/capabilities/skills/index.ts`](../../src/capabilities/skills/index.ts)。端口类型定义见 [`src/core/types/index.ts`](../../src/core/types/index.ts) 与 `src/host/index.ts`，不在此复抄。

---

## 1. 扩展选型矩阵

| 需求 | 机制 | 特点 |
| :--- | :--- | :--- |
| 新增业务工具 | `api.addCapability(cap, { immediate? })` | 带 `bundle` 默认 `deferred: true`（激活前 0 Schema Token）；受 `delegable` 与 `context.invoke` 鉴权 |
| 复用外部 MCP 工具 | `~/.clawminions/mcp.json` 或 `mcp/*.json(c)` | 零依赖 `stdio` / Streamable HTTP，自动归入 `bundle:<server>` 延迟激活 |
| 团队 SOP / 审查规范 | `~/.clawminions/skills/<name>/SKILL.md` | 仅在持有 `skill` 的成员提示词末尾列简介；正文按需加载 |
| 自定义 `/` 命令 | `api.addCommand(cmd)` | 接入 `/` 候选与 `/help`，支持读写 `limits` 与发通知 |
| 模型组切换联动策略 | `api.onModelSwitch(fn)` | 读 `profile.meta` 动态调整 `setLimits` / `loadLimitsFile` |
| 替换模型适配器 / Runner / 快照 | `setModelAdapter` / `setRunner` / `addSnapshotMode` | 全链路按 `ClawConfig` 注入，多插件 `setRunner` 链式包裹 |
| 监听事件 / 状态 / 自定义前端 | `onEvent` / `onState` / `setTuiHost` | 插件抛错自动隔离；`onState` 直收内存快照 |

---

## 2. 插件加载与生命周期

- **加载顺序**：双层目录扫描 `~/.clawminions/plugins/` 与 `<workspace>/.clawminions/plugins/`（同 `id` 项目覆盖全局；忽略 `*.d.ts` 与 `*.test.*`）→ `--config` 的 `plugins` 数组 → `--plugin <path>` → `mainOptions.plugins`。
- **目录插件入口查找顺序**：`package.json` 的 `clawminions.plugin` → `package.json` 的 `main` → `index.{mjs,js,cjs,ts}` → `plugin.{mjs,js,cjs,ts}`。
- **导出形式**：`export default setup`、`export default { name, setup }` 或命名导出 `plugin` / `setup`。同名能力与命令后加载覆盖先加载。
- **热重载与销毁**：执行 `/reload` 或 `/plugins <id>` 时，按 **LIFO 逆序**调用清理函数并重置注册表后重新加载；退出时同样逆序 `dispose()`。

---

## 3. 端口实现约束（不变量）

- **`Capability`**：`execute(args, ctx)` 必须在信任边界自检参数并响应 `ctx.signal`；只读无副作用设 `readOnly: true` 以启用同轮并发；通过 `ctx.runtime` 组合调用，禁导具体 `Runtime` 类。
- **`ModelAdapter`**：`req.model` 是配置别名；必须返回 `role: 'assistant'` 与真实 `Usage`（云端未报缓存时保持 `undefined`，勿填 `0`）；可选实现 `contextWindowTokens?(alias)` 与 `outputReserveTokens?(alias)`；响应 `req.signal`。
- **`Runner`**：`run(ctx)` 不得原地修改 `ctx.history`；必须保证 `assistant.toolCalls` 与 `tool` 消息配对完整；普通文本回复只代表休眠让出，向 `"user"` 发 `send`（全员 `idle`）才自然交付。
- **`SnapshotAdapter`**：`capture(label?, signal?)`、`diff(id, signal?)`、`restore(id, signal?, paths?)` 仅操作工作区文件（须跳过 `.git`/`.claw`/`.clawminions`）；历史重置由上层 `Runtime.resetHistory` 负责。
- **交互命令执行端口**：`CliRuntimeBridge.runCommand` 是可选宿主能力；TUI 仅经此端口执行用户输入的 `!` 命令，不直接依赖工作区执行模块。未提供该端口的自定义 TUI Host 显示“Shell commands are unavailable”。

---

## 4. 最小插件模板与测试

```js
// ~/.clawminions/plugins/deploy-kit.mjs
export default {
  name: 'deploy-kit',
  setup(api) {
    api.addCapability({
      name: 'deploy.status',
      bundle: 'deploy',
      readOnly: true,
      description: 'Check deployment status',
      parameters: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'], additionalProperties: false },
      async execute(args, ctx) {
        ctx.signal.throwIfAborted();
        if (args.env !== 'staging' && args.env !== 'prod') throw new Error('env must be staging or prod');
        return { env: args.env, healthy: true };
      },
    });
    api.addCommand({
      name: 'deploy-check',
      description: 'Show active profile',
      execute(_args, ctx) { ctx.notify(`workspace: ${ctx.workspace}`); },
    });
    return () => { /* cleanup on /reload or exit */ };
  },
};
```

测试参考 [`tests/frontend/plugins.test.ts`](../../tests/frontend/plugins.test.ts)：用 `PluginRegistry` + `loadPluginModule` 做单测，结合假 `ModelAdapter` + `Runtime` 做集成验证，或调 `main(['--plugin', ...])` 做 CLI 端到端测试。

---

## 5. MCP 与 `SKILL.md` 发现规则

- **MCP**：扫描 `<dir>/mcp.json` 与 `<dir>/mcp/*.json(c)`（支持 `{ mcpServers }` 或单服务对象，支持 `${ENV}` 插值；`tolerant` 模式汇总离线错误不阻断启动）。默认按服务名归入 `bundle` 且 `deferred: true`。
- **Skills**：扫描 `<dir>/skills/<name>/SKILL.md` 或 `<dir>/skills/<name>.md`（跳过根目录 `README.md`），仅解析 frontmatter 的 `name` 与 `description`。存在启用技能时注册只读工具 `skill`（兼容 `skill.load`），仅在持有 `skill` 的成员提示词末尾附索引，支持 `/skill:<name> <task>`。
