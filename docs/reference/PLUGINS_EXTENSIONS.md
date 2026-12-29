# 插件、MCP 与 Skill 扩展参考

实现：[`src/host/index.ts`](../../src/host/index.ts)（内聚 `plugin-types.ts`、`plugins.ts`、`plugin-config.ts`、`plugin-scaffold.ts`）、[`src/shared/plugin-entry.ts`](../../src/shared/plugin-entry.ts)、[`src/capabilities/mcp/index.ts`](../../src/capabilities/mcp/index.ts)、[`src/capabilities/skills/index.ts`](../../src/capabilities/skills/index.ts)。端口类型定义见 [`src/core/types/index.ts`](../../src/core/types/index.ts) 与 `src/host/index.ts`，不在此复抄。

---

## 1. 扩展选型矩阵

| 需求 | 机制 | 特点 |
| :--- | :--- | :--- |
| 新增业务工具 | `api.addCapability(cap, { immediate? })` | 带 `bundle` 默认 `deferred: true`（激活前 0 Schema Token）；受 `delegable` 与 `context.invoke` 鉴权 |
| 复用外部 MCP 工具 | `~/.clawminions/mcp.json` 或 `mcp/*.json(c)` | 零依赖 `stdio` / Streamable HTTP，自动归入 `bundle:<server>` 延迟激活 |
| 团队 SOP / 审查规范 | `~/.clawminions/skills/<name>/SKILL.md` | 仅在持有 `skill` 的成员提示词末尾列简介；正文按需加载 |
| 自定义 `/` 命令 | `api.addCommand(cmd)` | 接入 `/` 候选、`/help` 与桌面端执行，支持读写 `limits`、读插件配置与发通知 |
| 插件级用户个性化配置 | `configSchema` + `api.getConfig()` / `api.onConfigChange(fn)` | 声明式 7 种字段类型，双层 `plugin-configs/<id>.json` 持久化（defaults < global < project），支持 `secret` 脱敏与热通知 |
| 声明式个性化 UI 扩展 | `api.addUiCard` / `api.addUiAction` / `api.addUiTheme` | 严格 UI 隔离（绝不注入模型提示词），渲染到 `plugin-detail` / `extensions-header` / `workbench-badge` 槽位与主题预设 |
| 模型组切换联动策略 | `api.onModelSwitch(fn)` | 读 `profile.meta` 动态调整 `setLimits` / `loadLimitsFile` |
| 替换模型适配器 / 传输 / Runner / 快照 | `setModelAdapter` / `setModelFetch` / `setRunner` / `addSnapshotMode` | 全链路按 `ClawConfig` 注入；多插件 `setModelFetch`（拦截内置 `OpenAIAdapter` HTTP/SSE 传输，异常隔离并支持禁用还原）与 `setRunner` 链式包裹 |
| 监听事件 / 状态 / 自定义前端 | `onEvent` / `onState` / `setTuiHost` / `api.log` | `PluginRegistry` 为每个 `onEvent` / `onState` 监听器单独复制事件或状态快照，隔离回调异常；诊断日志归属到插件 |

---

## 2. 插件加载、清单元数据与生命周期

- **加载顺序**：双层目录扫描 `~/.clawminions/plugins/` 与 `<workspace>/.clawminions/plugins/`（同 `id` 项目覆盖全局；忽略 `*.d.ts` 与 `*.test.*`）→ `--config` 的 `plugins` 数组 → `--plugin <path>` → `mainOptions.plugins`。
- **目录插件入口与清单元数据**：入口按 `package.json` 的 `clawminions.plugin` → `package.json` 的 `main` → `index.{mjs,js,cjs,ts}` → `plugin.{mjs,js,cjs,ts}` 查找；同时从 `package.json`（优先 `clawminions` 块）或插件导出对象解析 `id`、`name`、`version`、`description`、`author`、`homepage`、`tags` 与声明式 `configSchema`。
- **导出形式（向后兼容）**：`export default setup`、`export default { name, setup, ...manifest }` 或命名导出 `plugin` / `setup`。同名能力与命令后加载覆盖先加载。
- **归属追踪与事务回滚**：`PluginRegistry` 为每项能力、命令、快照模式、钩子与 UI 贡献记录 `pluginId` 归属并输出 `PluginDescriptor`（含 `status`/`loadTimeMs`/`diagnostics`）。`setup()` 执行失败时自动**事务回滚**该插件已注册的所有槽位并记录结构化诊断，绝不污染其他插件。
- **同 ID 替换**：同一注册表再次 `apply` 同一 `pluginId` 时，先等待旧实例的清理函数执行一次，再清除旧槽位并运行新 `setup`。清理异常记入 `dispose` 诊断，不阻断替换；新 `setup` 失败不恢复旧实例。
- **快照模式**：启动时只校验模式；每次创建会话时按该会话持有的注册表解析并初始化快照适配器。重载后若指定的自定义模式已不再注册，新会话报错，不会改用 `git-shadow`。
- **热重载与双层开关**：`/reload` 或 `/plugins <id>` 重载后的插件与 MCP 工具供新会话使用；已有会话的 `onEvent`、`onState` 和插件工具继续使用创建时的同一份注册表。最后一个引用旧实例的会话被移除或进程退出时，宿主才关闭旧 MCP 连接、调用旧插件注册表的 `dispose()`（按注册逆序执行清理函数）。启用插件时同步清理 global 与 project `settings.json` 的禁用项。会话回收规则见 [CLI_CONFIG.md](CLI_CONFIG.md)。
- **资源变更与关闭**：同一后端内，重载、开关、配置写入与插件命令按提交顺序串行执行；关闭资源协调器时拒绝新变更，取消在途 MCP 建连，等待已排队的操作和资源清理完成。

---

## 3. 插件个性化配置、声明式 UI 与脚手架

- **双层配置存储**：`~/.clawminions/plugin-configs/<id>.json`（global）与 `<workspace>/.clawminions/plugin-configs/<id>.json`（project），合并优先级 `schema defaults < global < project`。`pluginId` 经 `assertSafePluginId` 严格校验（`^[a-z0-9][a-z0-9_-]{0,63}$`）以防路径穿越。
- **配置 Schema 与热更新**：支持 `string`、`number`（`min`/`max`/`step`）、`boolean`、`select`、`multiselect`、`string[]`、`json` 7 种字段及 `group`/`required`/`secret`/`placeholder`/`options` 属性。保存配置经 `validatePluginConfigValues` 校验并原子落盘；若插件注册了 `api.onConfigChange` 则原地热通知并刷新 `PluginDescriptor`，否则自动触发重载。诊断与展示路径经 `redactPluginConfigSecrets` 掩码 `secret` 字段。
- **声明式 UI 槽位（仅前端消费）**：
  - `addUiCard` / `addUiAction`：投放到 `plugin-detail`（插件详情页）、`extensions-header`（扩展中心顶栏）或 `workbench-badge`（桌面端底栏徽章/快捷操作）。
  - `addUiTheme`：校验 `#RGB/#RRGGBB` 强调色并向桌面端主题预设注册。
  - 所有 UI 贡献均留在宿主与前端层，**严禁**写入模型系统提示词或运行账本。
- **插件脚手架与 TUI 命令**：`createPluginScaffold`（以及 TUI `/plugins new <id> [tool-command|personalize|model-hook|minimal] [global|project]`）在目标目录的 `plugins/<id>/` 生成带 `package.json`（含 `clawminions.configSchema`）与 `index.mjs` 的可运行模板。插件目录独占创建，同名并发请求仅一个成功；文件写入失败时回滚本次创建的目录，不覆盖已有插件。TUI 同时支持 `/plugins`（列表与贡献计数）、`/plugins <id>`（切换开关）、`/plugins info <id>`（查看元数据、能力、命令、脱敏配置与诊断）。

---

## 4. 端口实现约束（不变量）

- **`Capability`**：`execute(args, ctx)` 必须在信任边界自检参数并响应 `ctx.signal`；只读无副作用设 `readOnly: true` 以启用同轮并发。通过 `ctx.runtime` 组合调用，禁导具体 `Runtime` 类。
  - 端口绑定调用成员与当前 wake，操作发起者只能是 `ctx.minionId`，不能借用其他成员的授权，也不暴露宿主的 `sendFromUser`。不要缓存端口，过期后不能继续读写。
  - `list`、`get` 及变更操作返回的成员视图不含对话或压缩内容；只有本人和直属管理者可见 `lastError` 原文。此限制针对能力端口，不是进程沙箱；能接收宿主状态快照的插件仍需可信。
- **`ModelAdapter`**：`req.model` 是配置别名；必须返回 `role: 'assistant'` 与真实 `Usage`（云端未报缓存时保持 `undefined`，勿填 `0`）；可选实现 `contextWindowTokens?(alias)` 与 `outputReserveTokens?(alias)`；响应 `req.signal`。
- **`Runner`**：`run(ctx)` 不得原地修改 `ctx.history`；必须保证 `assistant.toolCalls` 与 `tool` 消息配对完整。每次请求前在安全边界调用 `ctx.drainMessages?.()` 纳入新消息；自行返回历史时保留已处理消息的 `source`，供持久化确认。
  - 普通文本只写入成员自身历史。`await ctx.invoke('send', args)` 只投递消息；`wait` 返回 `waiting: true` 后应交还控制权；正常结束本轮须先 `await ctx.invoke('sleep', {})` 再返回。不能用 Runner 返回值代替工具授权和正常结算。
- **`SnapshotAdapter`**：`capture(label?, signal?)`、`diff(id, signal?)`、`restore(id, signal?, paths?)` 仅操作工作区文件（须跳过 `.git`/`.claw`/`.clawminions`）；历史重置由上层 `Runtime.resetHistory` 负责。
- **交互命令执行端口**：`CliRuntimeBridge.runCommand` 是可选宿主能力；TUI 仅经此端口执行用户输入的 `!` 命令，不直接依赖工作区执行模块。未提供该端口的自定义 TUI Host 显示“Shell commands are unavailable”。

---

## 5. 最小插件模板与测试

```js
// ~/.clawminions/plugins/deploy-kit/index.mjs
export default {
  id: 'deploy-kit',
  name: 'Deploy Kit',
  version: '0.1.0',
  configSchema: {
    fields: [{ key: 'defaultEnv', type: 'select', label: 'Default Env', default: 'staging', options: ['staging', 'prod'] }],
  },
  setup(api) {
    api.addCapability({
      name: 'deploy.status',
      bundle: 'deploy',
      readOnly: true,
      description: 'Check deployment status',
      parameters: { type: 'object', properties: { env: { type: 'string' } }, additionalProperties: false },
      async execute(args, ctx) {
        ctx.signal.throwIfAborted();
        const env = args.env ?? api.getConfig().defaultEnv ?? 'staging';
        if (env !== 'staging' && env !== 'prod') throw new Error('env must be staging or prod');
        return { env, healthy: true };
      },
    });
    api.addCommand({
      name: 'deploy-check',
      description: 'Show active profile & default env',
      execute(_args, ctx) { ctx.notify(`workspace: ${ctx.workspace} (${String(api.getConfig().defaultEnv)})`); },
    });
    return () => { /* cleanup when the registry is released */ };
  },
};
```

测试参考 [`tests/runtime/mcp-and-skills-fixes.test.ts`](../../tests/runtime/mcp-and-skills-fixes.test.ts)（MCP 传输、手动技能、脚手架与重载关闭互斥）、[`tests/frontend/plugins.test.ts`](../../tests/frontend/plugins.test.ts)（注册事务、配置与脚手架、`setRunner` 显式睡眠与等待、监听器异常隔离、热重载）、[`tests/frontend/model-fetch.test.ts`](../../tests/frontend/model-fetch.test.ts)（传输链、SSE 与 CLI 禁用还原）与 [`desktop/bridge/plugins-bridge.test.mjs`](../../desktop/bridge/plugins-bridge.test.mjs)（扩展中心、LAN 脱敏与权限、桌面桥接与真实 SDK 端到端）。

---

## 6. MCP 与 `SKILL.md` 发现规则

- **MCP**：扫描 `<dir>/mcp.json` 与 `<dir>/mcp/*.json(c)`（支持 `{ mcpServers }` 或单服务对象，支持 `${ENV}` 插值；`tolerant` 模式汇总离线错误不阻断启动）。默认按服务名归入 `bundle` 且 `deferred: true`。
- **MCP 工具名冲突**：`mcp__<服务名>__<工具名>` 中，工具名除 ASCII 字母、数字、`_` 和 `-` 外的字符均替换为 `_`。同一服务所有分页统一查重（如 `a.b` 与 `a_b`）；不同服务因 `__` 分隔歧义重名时，按配置顺序保留先注册的服务。`tolerant` 模式关闭冲突服务并报告错误，不发布其任何工具；严格模式关闭全部连接并抛错。
- **MCP 传输**：stdio 接收 NDJSON 或 `Content-Length` 字节分帧，关闭时回收进程树。Streamable HTTP 支持 JSON 及多行 SSE 事件；匹配请求 ID 的响应一到即停止读流，不等待连接断开。stdio 单帧、HTTP JSON 响应与 SSE 单事件数据上限均为 16 MiB。初始化、通知与工具发现可随建连取消。
- **HTTP MCP 会话释放**：关闭时中止未完成的 HTTP 请求。仅当服务端返回过 `Mcp-Session-Id` 时，关闭连接才向原端点发送一次携带会话 ID 和配置请求头的 `DELETE`。超时取 `timeoutMs` 与 1 秒的较小值；服务端不支持（405）、超时或网络错误均不阻断清理。
- **Skills**：扫描 `<dir>/skills/<name>/SKILL.md` 或 `<dir>/skills/<name>.md`（跳过根目录 `README.md`），读取 frontmatter 的 `name`（默认文件或目录名）、`description`（必填，最多保留 1024 个字符）与 `disable-model-invocation`。启用且未标为 `disable-model-invocation: true` 的技能才进入模型索引、工具查询与候选提示；新会话存在此类技能时注册只读工具 `skill`（兼容 `skill.load` / `skill__load`），仅持有该工具的成员可见索引。用户仍可通过 `/skill:<name> <task>` 显式使用所有启用技能，包括仅限手动调用的技能。
