# 共享层（`src/shared/`）参考

`src/shared/` 是**跨模块复用的零副作用工具与前端无关数据层**。它既不属于内核（`src/core/` 只做调度与授权），也不属于任何单一前端，是 `config` / `adapters` / `tui` / `desktop` 共同依赖的最小公共底座。

实现：[`src/shared/`](../../src/shared/view/index.ts)，视图层公开入口 [`src/shared/view/index.ts`](../../src/shared/view/index.ts)。

---

## 1. 为什么存在这一层

早期 `src/tui/` 同时承担"终端前端"和"运行状态数据模型"两个职责，导致 Tauri 桌面端只能通过 `@claw-tui/model/view-model` 这类**深路径**引用终端前端内部文件。终端前端因此成为事实上的共享层：改一次 TUI 内部结构，桌面端就编译失败。

现在边界是单向的：

```text
src/core/  →  src/shared/  →  src/tui/  →  src/cli/
                            ↘  desktop/（经 @claw-view 别名）
```

- `src/shared/` **禁止**导入 `src/tui/`、`src/cli/`、`src/adapters/`、`src/capabilities/`。唯一例外是 `jsonc.ts` 对 `core/types` 的**类型**导入（`JsonObject` 属于纯边界类型，无运行时副作用）。
- `src/shared/view/` **禁止**出现终端转义码、DOM、`process.stdout` 或任何渲染逻辑。
- 前端只允许从 `src/shared/view/index.ts` 这一个 barrel 导入，不得引用 `src/shared/view/*` 深路径。

---

## 2. 文件职责

| 文件 | 职责 |
| :--- | :--- |
| [`jsonc.ts`](../../src/shared/jsonc.ts) | JSONC 解析（`//`、`/* */` 注释与尾逗号），被所有配置读取路径复用 |
| [`workspace-paths.ts`](../../src/shared/workspace-paths.ts) | `.clawminions/` 目录布局的唯一事实来源（runs / snapshots / ui.json / style tip / 旧 `.claw` 兼容路径） |
| [`run-locator.ts`](../../src/shared/run-locator.ts) | 由 `<workspace>` 定位最新或指定 `runId` 的运行目录 |
| [`plugin-entry.ts`](../../src/shared/plugin-entry.ts) | 插件目录 → 入口文件解析（`*.mjs`/`*.js` 或目录内 `index`/`package.json`） |
| [`view/index.ts`](../../src/shared/view/index.ts) | 视图层公开 barrel，前端唯一导入点 |
| [`view/view-model.ts`](../../src/shared/view/view-model.ts) | `RunView`/`Member`/`ConvItem`/`Phrase` 等纯数据结构与派生判定（费用是否已知、缓存是否命中） |
| [`view/raw-event.ts`](../../src/shared/view/raw-event.ts) | `RawEvent`/`RawUsage`/`Prices`：运行时事件与计价的输入形态 |
| [`view/reduce.ts`](../../src/shared/view/reduce.ts) | 事件归约入口，按域分派到 `reduce-lifecycle`/`-model`/`-tools`/`-org` |
| [`view/reduce-context.ts`](../../src/shared/view/reduce-context.ts) | 归约上下文（工具调用索引、去重与节流状态） |
| [`view/reduce-utils.ts`](../../src/shared/view/reduce-utils.ts) | 成员创建、授权解析、工具参数摘要、错误分类等共享归约工具 |
| [`view/reduce-lifecycle.ts`](../../src/shared/view/reduce-lifecycle.ts) | `runtime.*` / `minion.*` 生命周期事件归约 |
| [`view/reduce-model.ts`](../../src/shared/view/reduce-model.ts) | `model.*` 事件、流式 delta 与费用/缓存同步 |
| [`view/reduce-tools.ts`](../../src/shared/view/reduce-tools.ts) | `tool.*` 事件与原地更新 |
| [`view/reduce-org.ts`](../../src/shared/view/reduce-org.ts) | 组织拓扑、等待链与用户联系事件归约 |
| [`view/state.ts`](../../src/shared/view/state.ts) | `state.json` 水合（跨进程 `resume`/`watch` 复用） |
| [`view/store.ts`](../../src/shared/view/store.ts) | `Store`：节流订阅容器（默认 50–60ms），终端与桌面端共用 |

---

## 3. 消费方对照

| 消费方 | 使用方式 |
| :--- | :--- |
| `src/config/`、`src/adapters/snapshot/` | 直接导入 `jsonc` / `workspace-paths` / `run-locator` |
| `src/tui/` | 通过 `../shared/view/index.js` 导入视图层；`src/tui/index.ts` 保留同名 re-export 以兼容既有 SDK 消费者 |
| `desktop/` | 通过 `@claw-view` 别名（`desktop/tsconfig.json` 与 `desktop/vite.config.ts` 均指向 `src/shared/view/index.ts`） |

**验证边界是否被破坏**：

```powershell
# shared 不应出现对前端/适配器/能力的反向依赖（core/types 的类型导入除外）
rg "from '\.\./(tui|cli|adapters|capabilities)" src/shared

# 桌面端不应再引用终端前端的深路径
rg "@claw-tui/(model|adapter|state)" desktop/src
```

两条命令都应无输出。
