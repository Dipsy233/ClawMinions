# 插件、MCP 与 Skill 扩展参考

实现：[`src/plugins/index.ts`](../../src/plugins/index.ts)（清单与 Schema、发现、模块加载、注册表、配置与脚手架）、[`src/capabilities/mcp/index.ts`](../../src/capabilities/mcp/index.ts)、[`src/capabilities/skills/index.ts`](../../src/capabilities/skills/index.ts)。插件清单叶入口为 [`src/plugins/manifest.ts`](../../src/plugins/manifest.ts)；后台控制端口独立定义于纯类型入口 [`src/backend/contracts.ts`](../../src/backend/contracts.ts)，核心端口见 [`src/core/types/index.ts`](../../src/core/types/index.ts)，不在此复抄。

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

- **加载顺序**：双层目录扫描 `~/.clawminions/plugins/` 与 `<workspace>/.clawminions/plugins/`（工作区已显式授权时，同 `id` 项目覆盖全局；忽略 `*.d.ts` 与 `*.test.*`）→ `--config` 的 `plugins` 数组 → `--plugin <path>` → `mainOptions.plugins`。未授权项目插件保留发现记录但不导入，不遮蔽同名全局插件。
- **目录插件入口与清单元数据**：入口按 `package.json` 的 `clawminions.plugin` → `package.json` 的 `main` → `index.{mjs,js,cjs,ts}` → `plugin.{mjs,js,cjs,ts}` 查找；从 `package.json`（优先 `clawminions` 块）或插件导出对象解析 `name`、`version`、`description`、`author`、`homepage`、`tags` 与声明式 `configSchema`。自动发现的插件以目录名或去掉扩展名的文件名为 `id`，不受导出对象的 `id` 影响；显式指定的插件优先使用导出对象的 `id`，其次是解析后的 `name`，再回退到指定路径或内联编号。
- **导出形式（向后兼容）**：`export default setup`、`export default { name, setup, ...manifest }` 或命名导出 `plugin` / `setup`。同名能力与命令后加载覆盖先加载。
- **归属追踪与事务回滚**：`PluginRegistry` 为每项能力、命令、快照模式、钩子与 UI 贡献记录 `pluginId` 归属并输出 `PluginDescriptor`（含 `status`/`loadTimeMs`/`diagnostics`）。`setup()` 执行失败时自动**事务回滚**该插件已注册的所有槽位并记录结构化诊断；如覆盖了其他插件的同名能力或命令，回滚后恢复原有注册。
- **同 ID 替换**：同一注册表再次 `apply` 同一 `pluginId` 时，先等待旧实例的清理函数执行一次，再清除旧槽位并运行新 `setup`。清理异常记入 `dispose` 诊断，不阻断替换；新 `setup` 失败不恢复旧实例。
- **快照模式**：启动时只校验模式；每次创建会话时按该会话持有的注册表解析并初始化快照适配器。重载后若指定的自定义模式已不再注册，新会话报错，不会改用 `git-shadow`。
- **热重载与双层开关**：`/reload` 或 `/plugins <id>` 重载后的插件与 MCP 工具供新会话使用；已有会话的 `onEvent`、`onState` 和插件工具继续使用创建时的同一份注册表。最后一个引用旧实例的会话被移除或进程退出时，宿主才关闭旧 MCP 连接、调用旧插件注册表的 `dispose()`（按注册逆序执行清理函数）。启用插件时同步清理 global 与 project `settings.json` 的禁用项。会话回收规则见 [CLI_CONFIG.md](CLI_CONFIG.md)。
- **资源变更与关闭**：同一后端内，重载、开关、配置写入与插件命令按提交顺序串行执行；关闭资源协调器时拒绝新变更，取消在途 MCP 建连，等待已排队的操作和资源清理完成。

### 项目扩展的显式信任

- **默认拒绝执行**：自动发现的项目插件及项目 MCP（stdio 与 HTTP 均包括）在工作区获本机用户授权前不执行、不建连；启动与每次资源重载在执行边界复查。资源列表保留禁用状态和信任命令诊断；普通插件/MCP 开关、创建脚手架、项目配置中的 `trusted` 字段均不能授权。`globalDir` 是宿主主动选定的全局来源，即使其实际路径位于当前工作区内也维持全局行为；项目目录扫描仍受信任门禁。
- **授权方式**：`clawminions trust` 只读状态；审核代码与 MCP 配置后使用 `clawminions trust --allow [--workspace PATH]`；`--revoke` 撤销。命令不启动会话、不加载项目 `.env` 或扩展、不要求模型配置。详细参数见 [CLI_CONFIG.md](CLI_CONFIG.md)。授权后重启后端或执行资源重载才加载扩展；撤销后也须重载/重启以停止后续加载。**已有会话仍持有原插件注册表与 MCP 连接**，需要关闭会话或重启后端才能回收。
- **本机存储与身份**：批准记录位于固定 `~/.clawminions/workspace-trust/<sha256(realpath(workspace))>.json`，与项目配置、Git 内容及 `CLAWMINIONS_DIR` 无关；默认 home 在模块初始化时捕获。不存在、损坏、不匹配的记录均视为未授权；存储目录的实际路径位于工作区内时拒绝使用（如直接把 HOME 作为工作区），应选择实际项目目录，不放宽存储约束；这不影响宿主全局来源的加载。工作区别名共享授权，移动/重新克隆到其他实际路径需重新授权。记录授权整个路径下的未来项目扩展变更，**不是内容签名或代码沙箱**；已授权代码拥有宿主进程权限，须信任该路径的后续写入者。
- **宿主 API**：SDK 导出 `getWorkspaceTrustDir`、`readWorkspaceTrust`、`setWorkspaceTrust` 与 `WorkspaceTrustOptions` / `WorkspaceTrustState`。宿主可显式指定项目外的 `trustDir`（如测试隔离），该选项不从项目配置或 `.env` 读取；不要将授权接口暴露给不可信项目代码或模型工具。生产初始化与重载统一经过 `loadTrustedDotEnvFiles`：`workspace/.env` 与 `cwd/.env` 各需其实际目录自身授权，实际文件按 realpath 去重；宿主主动选定的 `globalDir/.env` 是全局来源，即使与前两者是同一实际文件也优先按全局来源加载，但这只授权该 dotenv 文件、不升级整个工作区。未批准项目文件完全不读入宿主环境（而非仅拦截部分变量名），资源状态提供跳过警告。父进程环境和宿主主动选定的全局 `.env` 保持主动信任；显式 `--config` 不豁免本地 `.env` 信任，也不新增全局 `.env` 扫描。保留键过滤只是附加约束，完整规则见 [CLI_CONFIG.md](CLI_CONFIG.md)。公开 `loadDotEnvFile` 仍为调用方主动使用的低层 API，不能用于自动加载未可信项目文件；撤销授权不清除已进入 `process.env` 的值，须重启。
- **范围**：显式 `--config`、`--plugin` 与 SDK 主动提供的插件/MCP 配置仍代表调用方授权，不受自动发现门禁影响；调用方需自行审核。Skill 文本发现、模型配置、普通插件配置数据并不因此成为隔离沙箱，此机制仅防止未批准项目扩展在启动/重载时自动执行。

---

## 3. 插件个性化配置、声明式 UI 与脚手架

- **双层配置存储**：`~/.clawminions/plugin-configs/<id>.json`（global）与 `<workspace>/.clawminions/plugin-configs/<id>.json`（project），合并优先级 `schema defaults < global < project`。`pluginId` 经 `assertSafePluginId` 严格校验（`^[a-z0-9][a-z0-9_-]{0,63}$`）以防路径穿越。
- **配置 Schema 与热更新**：支持 `string`、`number`（`min`/`max`/`step`）、`boolean`、`select`、`multiselect`、`string[]`、`json` 7 种字段及 `group`/`required`/`secret`/`placeholder`/`options` 属性。保存配置经 `validatePluginConfigValues` 校验并原子落盘；若插件注册了 `api.onConfigChange` 则原地热通知并刷新 `PluginDescriptor`，否则自动触发重载。诊断与展示路径经 `redactPluginConfigSecrets` 掩码 `secret` 字段。
- **声明式 UI 槽位（仅前端消费）**：
  - `addUiCard` / `addUiAction`：投放到 `plugin-detail`（插件详情页）、`extensions-header`（扩展中心顶栏）或 `workbench-badge`（桌面端底栏徽章/快捷操作）。
  - `addUiTheme`：注册表接受 `#RGB`、`#RGBA`、`#RRGGBB`、`#RRGGBBAA` 格式的强调色。
  - `contributeUi` 按 `kind` 使用与上述三个方法相同的[归一化规则](../../src/plugins/ui-contributions.ts)。同一插件重复提交相同 `kind` 与 `id` 的贡献时原位替换。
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
- **后台控制端口**：`BackendBridge` 与插件 API 分属独立公开入口；`CliRuntimeBridge` 为保留的兼容类型别名，`CliTuiHost` 仍接收同一精确端口类型。插件与后台契约之间仅允许类型引用，不通过后台组合根加载实现。
- **交互命令执行端口**：`BackendBridge.runCommand` 是可选宿主能力；TUI 仅经此端口执行用户输入的 `!` 命令，不直接依赖工作区执行模块。未提供该端口的自定义 TUI Host 显示“Shell commands are unavailable”。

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

信任边界回归见 [`tests/config/workspace-trust.test.ts`](../../tests/config/workspace-trust.test.ts) 与 [`tests/cli/workspace-trust.test.ts`](../../tests/cli/workspace-trust.test.ts)（默认拒绝、realpath、项目内存储拒绝、全局同名保留、`.env` 来源批准/宿主主动全局来源/HOME 工作区/软链接去重/未知启动键、CLI 只读与执行/重载阻断）。其余测试参考 [`tests/integration/mcp-and-skills-fixes.test.ts`](../../tests/integration/mcp-and-skills-fixes.test.ts)（MCP 传输、手动技能、脚手架与重载关闭互斥）、[`tests/plugins/plugins.test.ts`](../../tests/plugins/plugins.test.ts)（注册事务、配置与脚手架、`setRunner` 显式睡眠与等待、监听器异常隔离、热重载）、[`tests/plugins/model-fetch.test.ts`](../../tests/plugins/model-fetch.test.ts)（传输链、SSE 与 CLI 禁用还原）与 [`desktop/tests/integration/plugins-bridge.test.mjs`](../../desktop/tests/integration/plugins-bridge.test.mjs)（扩展中心、LAN 脱敏与权限、桌面桥接与真实 SDK 端到端）。

---

## 6. MCP 与 `SKILL.md` 发现规则

- **MCP**：扫描 `<dir>/mcp.json` 与 `<dir>/mcp/*.json(c)`（支持 `{ mcpServers }` 或单服务对象，支持 `${ENV}` 插值；`tolerant` 模式汇总离线错误不阻断启动）。项目服务须先获得上述工作区授权，未授权同名项目服务不遮蔽全局服务；获准后同名项目服务覆盖全局。默认按服务名归入 `bundle` 且 `deferred: true`。
- **MCP 工具名冲突**：`mcp__<服务名>__<工具名>` 中，工具名除 ASCII 字母、数字、`_` 和 `-` 外的字符均替换为 `_`。每个服务的 `tools/list` 最多读取 20 页，已读取的工具跨页统一查重（如 `a.b` 与 `a_b`）；不同服务因 `__` 分隔歧义重名时，按配置顺序保留先注册的服务。`tolerant` 模式关闭冲突服务并报告错误，不发布其任何工具；严格模式关闭全部连接并抛错。
- **MCP 传输**：stdio 接收 NDJSON 或 `Content-Length` 字节分帧，关闭时回收进程树。Streamable HTTP 支持 JSON 及多行 SSE 事件；匹配请求 ID 的响应一到即停止读流，不等待连接断开。stdio 单帧、HTTP JSON 响应与 SSE 单事件数据上限均为 16 MiB。初始化、通知与工具发现可随建连取消。
- **HTTP MCP 会话释放**：关闭时中止未完成的 HTTP 请求。仅当服务端返回过 `Mcp-Session-Id` 时，关闭连接才向原端点发送一次携带会话 ID 和配置请求头的 `DELETE`。超时取 `timeoutMs` 与 1 秒的较小值；服务端不支持（405）、超时或网络错误均不阻断清理。
- **Skills**：扫描 `<dir>/skills/<name>/SKILL.md` 或 `<dir>/skills/<name>.md`（跳过根目录 `README.md`），读取 frontmatter 的 `name`（默认文件或目录名）、`description`（必填，最多保留 1024 个字符）与 `disable-model-invocation`。启用且未标为 `disable-model-invocation: true` 的技能才进入模型索引、工具查询与候选提示；新会话存在此类技能时注册只读工具 `skill`（兼容 `skill.load` / `skill__load`），仅持有该工具的成员可见索引。用户仍可通过 `/skill:<name> <task>` 显式使用所有启用技能，包括仅限手动调用的技能。
