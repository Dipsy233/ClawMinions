# 🦐🦀 ClawMinions（虾兵蟹将）

> **你只管给目标，剩下的交给总包去招兵买马、分权放权——拉起一群“小喽喽”把活干完。**

**ClawMinions（虾兵蟹将）** 是一个已有 **TypeScript / Node.js 22+ 可运行发行版（`v0.1.0`）** 的动态多智能体（Multi-Agent）编排框架。当前实现覆盖薄内核、动态递归分权、邮箱调度、OpenAI 兼容工具循环、按需延迟加载的零依赖 MCP 桥接、按需加载的 `SKILL.md` 技能体系、统一插件宿主（`ClawPlugin` / `CliRuntimeBridge`）、双层配置与扩展自动发现（`~/.clawminions` + 项目 `.clawminions`）、CLI 与零依赖交互式终端界面（TUI）、工作区、零拷贝 Git 快照、文件账本以及独立可执行包 / npm 分发体系；不包含内置 Web UI。

下文的理念与例子说明项目方向，不意味着所有远期设想均已落地。先运行可从 [MVP 快速开始](#mvp-quickstart) 入手；查源码从[开发指南](docs/DEVELOPER_GUIDE.md)和[文档导航](docs/README.md)入手。

它的核心出发点很简单：**不替模型做决定，不把团队写死。** 用户只面对一个初始 Agent（总包），由它理解需求、现场组建团队、设计协作方式，甚至把管理权与组队权继续下放出去，让整个组织像活水一样围绕目标自主运转与演化。

---

## 📜 名字由来：为什么叫「虾兵蟹将」？

这个名字藏着项目最核心的气质：

- **虾兵蟹将**：源自《西游记》，如今常用来代指“一群听命行事的小喽喽”。在这里，它既是“挥手招出一帮小喽喽帮你干活”的直观画面，也带着一层当下 AI 生态的谐趣——**“虾”和“蟹”**呼应着当下广受欢迎的各类 Agent（如 OpenClaw 的龙虾、Claude Code 等“有钳一族”），象征着成群结队、长着“钳子”能直接上手实干的 Agent 军团。
- **ClawMinions**：
  - **Claw（有钳类）**：呼应虾蟹意象，也代表具备工具抓取与动手执行能力的智能体。
  - **Minions（小喽喽 / 小黄人）**：灵感来自《神偷奶爸》里的小黄人——你不需要亲手拧每一颗螺丝，只要抛出大方向，就能拉出一群各有所长、热火朝天把事办成的小黄人。

---

## 💡 核心构想：甲方、总包与动态分权的乙方

市面上大多数多 Agent 框架，往往先由人类预设好固定的角色模板（如写死“产品 + 研发 + 测试”）、固定的流转路径，或者做成一个“全能主控 + 一群被动工具人”的僵化结构。

ClawMinions 想走的是另一条路——**借鉴现实中的「甲方 - 总包 - 乙方」协作，并把组织设计权彻底交给模型**：

1. **甲方（用户）只对接一个入口**
   你只需要向最开始的那个 Agent（总包）提出需求、对齐目标，不需要关心背后要拆成几个角色、怎么写提示词、谁该配什么工具。
2. **总包负责“从零搭班子”，且随时可变**
   需求明确后，总包根据任务性质自主决定要不要建队、建多大、有哪些角色、各自拿什么工具与算力、彼此如何沟通。任务推进到一半，如果发现最初的架构不合适，团队结构、人员配置和协作方式都可以随时调整、增删或重组。
3. **核心特质：可放权、可分权的动态组织（Delegation）**
   团队不是死板的“总包一言堂”，组织内部的权力同样可以由模型动态设计与下放——总包不仅能捏出“干活的角色”，也能捏出“管事的角色”，把一部分决策权、沟通权乃至**继续招人/调配团队的权力**放出去，以换取更高的执行速度与专业度。

> **举个例子（仅为帮助理解，框架本身绝不局限于此）：**
> 假设某次任务中，总包先搭出了一支包含项目负责人与执行人员的团队。如果中途任务变复杂、需要加人，按传统思路，负责人得先找总包申请，再由总包亲自去创建新角色；而在 ClawMinions 的构想里，总包完全可以为了效率与专业度，现场捏出一个“人事”角色，把评估用人需求与组建新成员的权力下放给它——此后项目负责人直接找“人事”提需求即可，不再事事回头打扰总包。
>
> 同样，是否需要专属的“对外对接人”替总包和甲方沟通、是否需要多级主管、是否干脆单兵解决不建团队，**都没有固定答案，全靠模型结合当下任务自由发挥**。

```mermaid
flowchart TB
    User["👤 甲方（用户）"]
    Prime["🧠 初始总包 Agent\n理解需求 · 设计组织 · 动态放权 · 交付把关"]

    subgraph Org["🦐🦀 动态演化的乙方组织（形态、层级与权限均由模型决定）"]
        Lead["管理 / 协调类角色\n（可获授部分调度、决策或对接权）"]
        SubMgr["专项职能角色\n（例如可获授扩编、验收等下放权力）"]
        Workers["一线执行小喽喽们\n（按需并发、随时增删）"]
    end

    User <-->|"只提需求与验收"| Prime
    Prime -->|"建队 · 授权 · 必要时介入调整"| Org
    Lead <-->|"按模型设计的协作关系自主流转"| SubMgr
    Lead <--> Workers
    SubMgr -.->|"依据下放权力动态调配"| Workers
```

---

## ⚡ 设计哲学：相信模型，功能优先

ClawMinions 在价值取向上旗帜鲜明地偏向**释放模型潜力**与**实用主义**：

### 1. 不给模型戴多余的镣铐
不过早用臃肿的规则、固化的工作流和密密麻麻的限制把模型框死。随着模型能力越来越强，框架应该做的是**提供好用的杠杆与自由度**，而不是替模型把每一步都规定好。

### 2. 功能性优先，拒绝“审批官僚”与过度安全设计
- **不做层层人工审批**：频繁弹窗、步步确认会严重拖垮多 Agent 的并行与自治体验。
- **不在业务层搞“防贼式”安全**：真正的隔离与防护（权限边界、沙箱、网络、备份）属于操作系统与基础设施的职责。框架内部对某个角色裁剪工具、限定可见信息或划定沟通范围，**唯一目的是降低认知噪音、节省 Token、让它更专注于自己的活**，而不是因为不信任模型。
- **乐观执行，兜底可退**：与其事前层层设卡，不如放手让小喽喽们先干起来，配合轻量级的回退与止损机制兜底——跑偏了能低成本撤回重来，而不是靠事前审批把效率卡死。

### 3. 以「快、准、省」作为长期迭代的北极星
- **快（Fast）**：少阻塞、能并发、可放权，尽量减少无谓的层级中转与人工等待。
- **准（Accurate）**：给对的人看对的上下文、拿对的工具，减少无关信息干扰；尽可能依赖客观结果而非空口自查。
- **省（Cheap）**：控制提示词与上下文膨胀（例如通过共享工作区、传递轻量引用替代反复粘贴大段正文），并支持按任务难度灵活搭配不同成本的模型算力。

---

## 🧱 顶层骨架：边界清晰，组织开放

当前 MVP 已通过 TypeScript 接口、运行状态与消息/工具协议明确了最小工程边界，以便实际运行与测试；这些接口不是永久标准，可以随实验演进。**保持开放的是模型选择的角色、团队与协作策略，而不是让实现没有契约。**

以下能力域已经有最小实现；表中的可替换部分仍是后续演进空间，并非全部已有适配器：

| 能力域 | 核心职责 | 刻意保持开放的部分 |
| :--- | :--- | :--- |
| **编排与演化层** | 承载初始总包，以及 Agent 动态创建、调整、裁撤其他 Agent 和**权限下放**的基础能力 | 团队结构形态、放权粒度、是否单兵或分层，均由模型动态决定 |
| **能力与工具层** | 以插件化方式提供外部能力（文件、终端、MCP、自定义工具等） | 具体工具集、能力封装方式与裁剪策略，按需插拔 |
| **协作与通信层** | 支撑多角色之间的信息传递、关系表达与上下文隔离，避免全员群聊造成噪音爆炸 | 通信原语、唤醒机制、消息格式与共享工作区约定，留待实测收敛 |
| **模型与算力层** | 屏蔽不同模型服务商的差异，让不同角色能灵活选用不同能力与成本的模型 | 厂商接入、模型分组或调度策略，不写死固定档位 |
| **兜底与观测层** | 提供轻量级回退（如快照/恢复）、异常止损，以及用于评估“快、准、省”的运行观测 | 具体的回滚介质、止损条件与指标面板，随实践按需扩展 |

核心工程原则只有一条：**内核尽量薄、边界尽量清、组件尽量可替换。** 让后续的每一次想法验证都能像换积木一样低成本试错。

---

## 🚫 我们刻意不做的事（Non-Goals）

为了避免项目偏离初衷、陷入过度设计，以下方向明确不在本框架的关注范围内：

- **不预设固定行业或固定角色模板**：不做“软件开发专用流水线”或“写论文专用模板”，角色与组织永远动态生成。
- **不做重型审批流与企业治理体系**：不引入多租户、复杂审批层级和繁琐的合规流程。
- **不把基础设施级安全硬塞进编排核心**：系统级隔离交由宿主机、容器或外部环境承担。
- **不过早冻结永久协议**：当前已有跑通 MVP 所需的最小类型、事件与工具清单；后续从真实问题迭代，而非先堆砌复杂框架。

---

## 🧪 演进方式：迭代测试，自然生长

ClawMinions 不会一次性按纸面文档“闭门造车”，而是采取**极简起步 + 真实任务驱动**的演进路线：

1. **先立最小骨架**：跑通“甲方给目标 → 总包建队与放权 → 团队协作产出”的最简闭环。
2. **用真实任务反复试错**：把日常复杂任务扔进去跑，重点观察模型的真实表现——什么时候分权更顺手？哪种沟通与上下文隔离方式最省 Token 且不掉链子？什么样的兜底机制最无感？
3. **沉淀最佳实践**：把经过真实场景验证、确实带来“快、准、省”收益的机制，逐步沉淀为可选模块或默认配置，同时始终保留对模型的开放性。

---

## 📚 相关文档

- [开发文档导航](docs/README.md)：推荐阅读顺序，区分当前实现与原始设计。
- [开发指南](docs/DEVELOPER_GUIDE.md)：完整文件地图、调用链、CLI/config、组织能力、账本、测试与扩展方式。
- [核心运行时](docs/reference/CORE.md) · [模型与工具循环](docs/reference/MODELS.md) · [工作区与快照](docs/reference/WORKSPACE_SNAPSHOTS.md) · [终端界面与交互](docs/reference/TUI.md)：按源码核对的模块参考。
- [当前实现契约](docs/IMPLEMENTATION_CONTRACT.md)：跨模块约定与验收命令。
- [变更日志](CHANGELOG.md)：按真实黑盒测试反馈迭代的版本变更记录（自 `0.0.3` 起按版本打 Tag）。
- [离线机制演示](experiments/README.md)：确定性离线机制实验（`npm run demo`，无 API Key；真实模型黑盒测试见下文独立测试仓库）。
- [MVP 从 0 搭建设计稿](docs/MVP_DESIGN.md)：保留的原始设计动机、目录建议与分阶段路线，包含未实现方向，不是现有功能清单。

---

*可运行 MVP 已落地；下一步需要在可丢弃工作区中，用真实目标和明确验收标准继续验证。现有离线/本地 HTTP 测试不等于真实模型的质量或性价比结论。*


---

<a id="mvp-quickstart"></a>

## 🚀 MVP 快速开始（TypeScript / Node.js 22+）

仓库现提供薄内核、OpenAI 兼容工具循环、可下放的组织/工作区/MCP 能力、CLI 与零依赖终端界面（TUI）、根 SDK 导出、透明账本和可选工作区快照。**不包含内置 Web UI。** 核心机制不预设任何业务角色或团队流程。

```powershell
npm install
npm run check
npm run build
npm run demo
```

`npm run demo` 在 `.claw/experiments/` 写入三组**离线脚本化**实验（单兵、动态建队、递归分权）的产物与账本；无需 API Key。这些只验证运行机制，**不代表真实模型已通过任务质量/性价比验收**。

### 安装、分发打包与配置目录（`~/.clawminions` + 项目 `.clawminions`）

软件提供与 `pi` 一致的两种分发与安装形态（均为零第三方运行时依赖）：

```powershell
# 形态 A：构建免安装可执行发行包（生成 release/clawminions-v0.1.0-windows-x64.zip 及 clawminions.exe）
npm run build:release
# 或一键安装到本地 ~/.clawminions/bin 并写入用户 PATH（macOS/Linux 使用 ./scripts/install.sh）：
pwsh ./scripts/install.ps1

# 形态 B：作为标准 npm 全局命令安装（命令名为 clawminions）
npm run build
npm install -g .
```

首次启动会自动初始化用户全局目录 `~/.clawminions/`（可通过 `CLAWMINIONS_DIR` 覆盖；若当前目录已有旧版 `claw.config.local.json`，会自动迁移至 `models/default.json` 与 `limits.json`）。在任意项目中若需项目专属配置，可在该项目下创建 `.clawminions/` 叠加覆盖：

```text
~/.clawminions/ (全局)  或  <项目目录>/.clawminions/ (项目局部覆盖)
├── .env              # 存放 API Key 环境变量（不覆盖已存在系统环境变量）
├── models/*.json     # 一个 JSON 代表一套模型组（可自由配置 1/2/3 个自定义命名与描述的模型），启动自动扫描，/model 一键切换
├── limits.json       # 独立共享的预算与运行上限配置（无需每套模型重复配置；同时向插件开放 onModelSwitch 联动接口）
├── settings.json     # 记录当前选中的模型组、插件/MCP/Skill 启停状态
├── plugins/          # 自定义插件目录（支持单文件 *.mjs/*.js 或子目录，支持注册工具、命令与 onModelSwitch 钩子）
├── mcp/              # 自定义 MCP 服务目录（支持单服务 *.json 或通用 mcp.json，支持 ${ENV} 插值）
└── skills/           # 自定义技能目录（skills/<name>/SKILL.md，启动仅扫标题简介零浪费，按需 skill.load 或 /skill:<name> 调用）
```

### 常用启动与交互命令

```powershell
# 在任意工作目录直接输入 clawminions（无参数）进入交互式待命界面：
# 界面内支持 /model 切换模型组、/budget 调预算、/plugins /mcp /skills 管理扩展、/resume 恢复历史、@引用文件、!跑终端命令
clawminions

# 直接带着目标启动，或通过 --model 指定某套模型组 JSON：
clawminions --model default "你的目标"

# 显式单文件配置模式（100% 兼容旧版及独立黑盒测试床，跳过 ~/.clawminions 目录扫描）：
node dist/cli/index.js --config claw.config.local.json "你的目标"

# 跨进程断点续跑（支持 waiting 澄清答复、stopped 提预算续跑、completed 活体组织多轮续写）：
clawminions resume latest "补充说明或新一轮目标"

# 旁路观察运行账本或免 API Key 体验内置 TUI 演示（默认 reef 配色，另有 pink / yellow / green）：
clawminions watch latest
clawminions watch mock              # 默认：单对话 + / 命令
clawminions watch mock --dashboard  # 全屏多面板看板

# 离线分析运行轨迹（输出终端并发泳道、Top 5 瓶颈步、KV 缓存骤降告警及可选单文件 HTML 甘特报告）：
clawminions trace latest --html report.html
```

配置中的 `apiKeyEnv` 指定读取哪个环境变量（自动加载当前工作区 `.env` 与 `~/.clawminions/.env`，不覆盖已有环境变量；本地无认证兼容服务可省略）。未传 `--config` 时，CLI 自动扫描 `~/.clawminions/` 与当前项目 `.clawminions/` 下的 `models/*.json`、`limits.json`、`settings.json`、`plugins/`、`mcp/` 与 `skills/`，仅对**当前选中的模型组**做凭据存在性检查（其他未激活 JSON 缺环境变量不阻断启动；零参数交互待命进入时更允许先用 `/model` 切换或 `/reload` 刷新后再发任务）；显式传入 `--config <path>` 时走确定性单文件模式，启动前检查该文件内全部模型别名的环境变量。Git 默认忽略 `claw.config.local.json`、`release/`、`*.tgz`、`.env` / `.env.*`（`.env.example` 例外）和 `.claw/`，勿把凭据写入公开示例。默认 `snapshot: "noop"`，此时不向模型提供快照工具；需要工作区回退时显式选择 `"git-shadow"`（或插件注册的自定义模式）或传 `--snapshot git-shadow`。MCP 工具默认以 `deferred: true` 能力包挂载，未激活前零 Schema Token 开销；`skills/` 下的 `SKILL.md` 仅向持有 `skill.load` 的成员展示名称与简介，正文按需读取。交互式 TTY 默认启用零依赖终端界面（详见[终端界面参考](docs/reference/TUI.md)）：支持无参数直接进入待命会话、多行粘贴折叠、`@文件` 补全、`!命令` 执行、运行期小队实时脉搏条、Markdown 排版以及 `/model`、`/budget`、`/stop`、`/new`、`/resume`、`/plugins`、`/mcp`、`/skills`、`/reload`、`/trace`、`/style`、`/language`、`/theme` 等完整斜杠命令；`--dashboard` 保留全屏多面板看板（`Tab` 切页）；传入 `--plain`、`--verbose` 或在非 TTY 子进程环境下自动退化为静默纯文本输出（仅输出澄清提问、最终交付正文和 3 行摘要），带时间戳的可读事件流始终落盘至 `.claw/runs/<runId>/run.log`（可用 `--log <path>` 额外同步）；`--help` / `--version` 不访问模型。

### 真实黑盒测试环境（独立仓库 `clawminionstest`）

白盒单测与 `npm run demo` 只验证代码与机制，**不代表真实模型在真实任务中的表现**。日常真实模型验证在独立于本仓库的配套黑盒测试项目（例如同级目录 `../clawminionstest`）中进行，不耦合本仓库内部源码：

- **声明式 YAML 驱动**：每个测试用例通过类 Docker 风格的 YAML（如 `configs/cases/001-doc-repair.yaml`）声明 `case` 编号、`run` 轮次（支持 `auto` 递增）、`sandbox` 模拟环境与 `prompt` 提示词引用，并可继承 `configs/default.yaml`。
- **外部黑盒拉起与自动复原**：脚本直接以子进程调用编译后的 `ClawMinions` CLI，在独立 Git 基线的 `sandbox/` 中运行真实模型；结束后自动收集 `.claw` 原生账本、生成 `diff.patch`、将**模型修改后的完整环境**存档至 `cases/<case>/results/<run-id>/workspace/`，并将原 `sandbox/` 字节级复原至基线。
- **版本化复盘与横向对比**：每次运行自动读取被测 `ClawMinions` 的 `package.json` 版本号与 Git 分支/Commit/Tag，写入 `process.md`、`stats.json` 与 `run.yaml`，支持按版本对比耗时、成员数、模型请求数与 Token 消耗。

```powershell
# 在独立黑盒测试仓库中运行单个用例
cd ..\clawminionstest
pwsh ./scripts/run.ps1 configs/cases/001-doc-repair.yaml

# 临时指向某 worktree/分支做 A/B 回归对比（无需改 YAML）
pwsh ./scripts/run.ps1 configs/cases/001-doc-repair.yaml -Project E:/0down/ClawMinions/tmp/<branch>

# 按版本汇总对比所有历史测试轮次
node ./scripts/project/list-runs.mjs
```

### 行为与边界

- 所有 Minion 使用同一种数据类型与运行机制，可独立选择用户在配置中自定义的模型别名（底层模型名、思考等级与专有请求参数均收敛在别名配置内，Agent 仅按别名职责调度）。初始 Minion 持有已装配能力；子成员只能获得其创建者可转授的子集，支持按需激活的延迟能力包（`bundle` / `cap.activate`）。
- 通信需先连通（支持 ID 或唯一存活名称解析，以及 `org.send` 的 `toIds` 多播和 `yield: true` 汇报后即刻休眠）。支持 `org.spawn_team` 单次原子批量建队、前向互连、`start: "standby"` 0-Token 待命、`waitFor` / `org.wait`（支持 `all`/`any` 等待模式）、`manager` 移交与 `stepBack: true` 退居二线。有消息才唤醒，同一成员不会重入；空闲不调用模型。未交付且全员休眠时，有限次唤醒初始成员接管，通知里附带各成员状态和最后一句回复，然后明确止损。
- `OpenAIAdapter` 默认启用 SSE 流式请求（支持 `stream: false` 与 JSON 回退），并内置可重置的分片空闲超时自愈（`streamIdleTimeoutMs`，默认 `90s`）。遇到 408/409/425/429/5xx（含 524）、连接错误、流静默假死或单次超时会有限重试（默认 2 次，指数退避，`Retry-After` 超过 `maxRetryDelayMs` 时直接失败）；凭据错误、普通 4xx、额度/账单类错误和无效响应不重试。重试本身也可能产生费用。
- 成员唤醒失败（重试耗尽）时，已完成的步骤和收到的消息保留在它的历史里，成员进入 `failed` 并休眠，直到收到新消息；失败通知发给它的直接上级（上级已退役时向上找，最终是初始成员）；上游错误消息在落盘与通知前自动掩码常见 API Key / Bearer 凭据，且单步输出超长截断（`finish_reason=length`）保留已耗 Token 记账并先触发一次分块重试自愈。上级可发消息让它重试、用 `org.configure` 换模型或热重配 `waitFor`/`contacts`，或用 `org.retire` 裁撤（支持 `recursive: true` 一键递归裁撤整棵后代子树），裁撤会返回未处理和处理中的消息以便转派。
- `org.ask_user` 暂停并在终端接收答复，被暂停打断的成员在答复后会收到继续工作的提醒；非交互输入遇到澄清会以等待状态退出（退出码 2），随后可通过 `clawminions resume <runDir|state.json|latest> "<answer>"` 跨进程恢复（完整保留 `waitStates` 与提问方等待态）。`org.complete` 才是最终交付，且若配置了客观验收门禁（`AcceptanceGate`：`requiredFiles` / `forbiddenPatterns` / `protectedPaths` / `command`），会先自动校验通过后才允许交付。
- `maxMinions` / `maxConcurrent` / `maxTurns` / `maxTokens` / `warnTokens` / `maxDeadlockWakeups` 可配置（CLI 支持 `--max-tokens N` 覆盖）；其中 `maxMinions` 限制整个运行期间的创建次数，退役不会补充额度。预算阈值将服务商命中的 KV 前缀缓存（`cachedInputTokens`）按 `0.2x` 权重折算（账本 `usage.totalTokens` 保持 100% 原始精确统计）。达到 `warnTokens`（默认 `maxTokens` 的 80%）时提醒交付负责人收尾并在 wire 尾部动态展示实时剩额；达到 `maxTokens` 后不再发起新的模型请求或唤醒，已在进行的这一步做完后停止。超出量以当时在途的请求为限，不是账单硬限额。
- 工作区提供 6 个能力（`read` / `write` / `edit` / `list` / `search` / `shell`），连续只读调用同轮并发执行，写/组织调用作为顺序屏障。文件读取带 1-based 行号并支持行区间；`workspace.write` / `workspace.edit` 采用同目录临时文件原子替换（`edit` 支持批量 `edits[]` 与 CRLF/LF 保留，上限 16 MiB）；写入/编辑支持按成员声明零拷贝虚拟写边界（`writablePaths`）及跨成员乐观并发冲突检测（CAS）；`workspace.shell` 在 Windows 下优先 Git Bash、其次 PowerShell（UTF-8）、最后回退 `cmd.exe`。**能力可见性与 `writablePaths` 均不是 OS 沙箱**，请在适合任务的宿主环境执行；Shell/网络外部副作用无法靠文件快照撤销。
- 每次 CLI 运行写入独立目录 `.claw/runs/<runId>/`（`events.jsonl`、`run.log`、`state.json`、`summary.json`，每条记录带 runId），`.claw/latest.json` 指向最近一次，可用 `clawminions trace` 做离线泳道与 KV 缓存分析。`state.json` 可读组织/状态、等待拓扑、排队消息、dead letter 与文件归属，并可由 `clawminions resume` 恢复。`summary.json` 汇总耗时、并发、模型请求数（按成员/模型）、重试次数、请求字节数、Token（含 `cachedInputTokens` / `reasoningTokens`）与配置价格估算（支持 `cachedInputCostPerMillion` 缓存折扣单价）。
- `git-shadow` 不生成普通提交、不改分支或用户索引；工作区恰为 Git 根且检测可用时直接利用 Git 对象库与私有 tree 零重复拷贝抓拍/恢复（非 Git 目录自动回退本地文件备份），默认自动淘汰超出上限的旧快照并响应 `AbortSignal`。diff 是 A/M/D 摘要，不是完整 patch。恢复会撤销快照范围内新增文件并重置 CAS 冲突状态，排除项与外部副作用不回退；`targetId` 只选择要清理的成员历史，不隔离共享文件。先在可丢弃工作区验证再用于重要文件。

开发时以[开发指南](docs/DEVELOPER_GUIDE.md)为统一入口；其中记录真实默认值（例如工作区库默认输出 16000 字符、Shell 120000 ms，配置示例显式为 12000 / 30000）、测试覆盖和未实现边界。继续扩展前请先查[实现契约](docs/IMPLEMENTATION_CONTRACT.md)，真实模型验收按[实验床](experiments/README.md)记录，不把设想当现状。
