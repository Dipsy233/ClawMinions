# ClawMinions Desktop (Tauri v2)

ClawMinions 桌面端前端，基于 **Tauri v2 + React 19 + TypeScript + Vite 6**，采用高对比度深黑多色系（默认黑黄 `琥珀黄`，支持在偏好设置中实时切换 `活力橙` / `霓虹粉` / `翡翠绿`）、左侧 IM 竖向导航坞、无边框自定义标题栏与多色颜文字头像，内置图形化模型配置中心（本机目录扫描、拉取上游 `/models`、可搜索下拉选择与批量勾选导入、高级参数折叠）、按目录分组的多会话侧栏、`/` 斜杠命令以及实时多成员 IM 协同界面；底层由 [`bridge/server.mjs`](bridge/server.mjs) 长期 Host 管理工作区 Worker，Worker 通过公共 SDK 的 `openBackend` 直接连接共享后端，不经过 CLI。

---

## 一键打包成独立桌面版（推荐）

> **前置依赖**：首次执行完整桌面打包或构建内嵌的局域网扫码移动端网页前，请先在仓库根目录、`desktop/` 与 `mobile/` 完成依赖安装（`npm install && npm --prefix desktop install && npm --prefix mobile install`）；打包资源脚本会自动触发 `mobile` 网页构建并打入桌面资源目录。

在仓库根目录直接运行：

```powershell
# 1. 标准打包（默认内置 Node 运行时，解压即用，无需目标电脑安装 Node.js）
pwsh ./desktop/scripts/package/build-desktop.ps1

# 2. 轻量打包（不内置 Node.exe，体积约 10MB，复用本机 Node.js）
pwsh ./desktop/scripts/package/build-desktop.ps1 -Slim

# 3. 同时生成 Windows NSIS 安装包（ClawMinions_*_x64-setup.exe）+ 绿色便携版
pwsh ./desktop/scripts/package/build-desktop.ps1 -Installer
```

也可以在 `desktop/` 目录通过 npm 脚本调用：

```powershell
cd desktop
npm run package            # 绿色便携桌面版 + ZIP（内置 Node 运行时）
npm run package:slim       # 轻量便携版 + ZIP（复用系统 Node）
npm run package:installer  # 生成 NSIS 安装程序 + 绿色便携版
```

打包完成后产物位于仓库 `release/` 目录：
- **可直接双击运行目录**：`release/clawminions-desktop-windows-x64/ClawMinions.exe`
- **压缩发行包**：`release/clawminions-desktop-v0.4.0-windows-x64.zip`（轻量模式 `-Slim` / `package:slim` 为 `clawminions-desktop-v0.4.0-windows-x64-slim.zip`，macOS/Linux 为 `.tar.gz`；传 `-NoArchive` 可跳过打包）
- **系统安装包**（传 `-Installer` 时）：`release/ClawMinions_0.4.0_x64-setup.exe`

---

## 使用步骤

首次启动会显示可关闭的引导条，可直接选择工作区，关闭状态会记忆。新对话页在未配置模型时显示配置入口。后台断连时页面顶部统一显示连接状态与重连入口，恢复原会话失败时可重试或返回工作区；恢复完成前仍可编辑草稿，发送被暂停。执行失败单独提示，不会把正常后台连接标成掉线。

1. **启动桌面端**
   - 直接双击 `release/clawminions-desktop-windows-x64/ClawMinions.exe`（或开发调试时在 `desktop/` 运行 `npm run tauri:dev`）。
2. **设置上下文压缩**
   - 点击最左侧导航坞的 **「上下文压缩」** 图标或输入 `/compact config` 打开设置；也可直接输入 `/compact now` 或 `/compact @成员` 立即压缩指定成员上下文。选择「当前项目」或「全局默认」，点击作用域下方的说明可展开保存位置。项目支持按字段继承，选择「全部继承全局」后保存即可清除项目覆盖。
   - 默认开启自动压缩。模型配置填写上下文窗口后，估算占用达到 90% 时尝试压缩。累计请求次数默认 0，填入正整数可独立触发。保存后从成员下一次唤醒开始生效。详见 [Compact](../docs/design/COMPACT.md)。

3. **配置模型与切换配色**
   - 点击最左侧导航坞的 **「模型配置」** 图标（或底部状态栏当前模型按钮）。
   - 查看本机目录（`~/.clawminions/models` 与 `<工作区>/.clawminions/models`）已有的配置，或点击 **「+ 添加配置」**。
   - 填写配置名称、接口格式（`OpenAI Chat` / `OpenAI Responses` / `Anthropic Messages` / `Google Gemini`）、Base URL 与 API Key，点击 **「获取模型列表」** 即可自动拉取上游可用模型，在下拉框中搜索选择或批量勾选导入。
   - 点击 **「保存并启用」** 即写入本机目录并实时生效。模型“测试连接”验证模型列表接口可达，不会发起推理。
   - 打开导航坞 **「偏好与提示音」→「外观与排版」** 可切换深色、浅色与跟随系统，调整强调色及界面、代码字号，修改即时保存。
4. **选择工作区、多会话管理与下达任务**
   - 点击顶栏项目目录按钮（或输入 `/workspace`）选择项目。最左侧导航坞的 **「历史会话与工作区」** 图标（`/sessions`）切换按目录分组的会话栏，可切换、置顶、删除或通过 `.clawrun.json` 归档导入/导出会话。项目按最近活跃时间排序，点击项目名可折叠整组。会话默认显示前 5 条，点「显示更多」每次再看 5 条，「收起」恢复默认；已加载的置顶、当前、后台运行会话不受条数限制。宽窗默认展开，窄窗以浮层打开，按 `Esc` 或点击外部关闭。切换同一工作区内的会话时，运行中的任务仍在后台执行。
   - 在底部输入框输入任务目标，按 `Enter` 启动团队（`Shift+Enter` 换行）；输入 `/` 可呼出命令菜单（支持 `/model`、`/compact`、`/retry`、`/budget`、`/new`、`/resume`、`/stop`、`/workspace`、`/sessions`、`/crew`、`/group`、`/stats`、`/files`、`/preview`、`/trace`、`/plugins`、`/mcp`、`/skills`、`/reload`、`/prefs`、`/update`、`/help` 等）。
    - 跨工作区切换不再重启后台 Host，其他工作区正在运行的会话以及已配对的局域网移动端连接均可无感保持并行。
   - 成员列表（`/crew` 聚焦）默认显示在聊天顶部，可在 **偏好与提示音 → 外观与排版 → 成员列表位置** 选择「左侧」恢复纵向列表；聊天区域较窄时会临时回到顶部，空间恢复后自动回到左侧。头像外圈表示上下文占用，右下角圆点表示状态：活动时为空心环并有旋转高光（绿为运行或输出、橙为重试），静止时为实心点（绿为完成、蓝为排队、紫为等待、红为失败、灰为空闲或离开）。未读数在顶部布局的头像右上角或左侧布局的行尾，左下角橙点表示草稿。悬停或键盘聚焦头像可查看详情。按 `Alt+1` 查看 **我的消息**，`Alt+2` 进入 **团队群聊**，`Alt+3` 至 `Alt+9` 进入领队和其他成员的对话。
   - 「我的消息」汇总你与成员间的消息和关键事件；当成员向你发消息或请示时会自动播放轻提示音（可在左侧导航坞 **「偏好与提示音」**（`/prefs`）的「对话与通知」中静音或配置默认 `@` 自动跟随）。群聊可按成员筛选，点击头像或姓名进入成员对话，查看该成员参与的协作，并可对单个成员执行停止、原地重试（仅运行时确认有可重试的中断时显示按钮，也可用 `/retry [@成员]`）或立即压缩上下文。输入 `@`、点击输入区的收件人或悬停消息后点击回复，可指定消息发给谁。悬停消息里的收件人标签可看成员当前状态，点击进入私聊。
   - 群聊和成员对话默认以一行小字实时展示思考和工具调用，点击单项可展开查看推理内容、命令参数、输出与退出码，也可点击右上角 **过程** 隐藏；成员未发送的模型文本只在该成员的过程视图中显示，标为「私有草稿 · 未发送」。成员向你显式发送的消息进入「我的消息」；「已结束」指本轮运行结束，不代表额外发出了一条消息。`Ctrl+F`（macOS 使用 `⌘F`）搜索当前对话，显示命中数并支持上下条跳转与正文高亮；可叠加成员和消息类型过滤，关闭搜索后恢复阅读位置。连续完成的过程自动聚合，搜索时逐条展示。
   - 收到问题后，点击顶栏待回复提示即可跳到「我的消息」。可以直接输入回复，也可以选中选项后补充说明。同一问题在「我的消息」、群聊和提问成员的对话间共享答复草稿。普通草稿和收件人按工作区、运行及对话分别保留，关闭应用后清空。
5. **查看产物与统计**
   - 点击底栏 Token 用量进入 **统计账本**。在团队概览中按住画布空白处或卡片拖动可平移，单击卡片查看资料。
   - 点击右上角 **产物** 查看预览、变更与追溯，支持导出离线 HTML 甘特报告。点击 **专注阅读** 放大当前内容，按 Esc 或点击 **还原侧栏** 返回。拖动分隔线或使用方向键、Home/End 调整宽度，双击还原。宽度会记忆，窄窗口下打开产物会暂时隐藏左栏；点击遮罩或按 Esc 收起。文件可按目录/成员过滤并反向搜索聊天记录；代码可复制、跳行及展开，预览支持刷新与明确错误提示。
   - 点击最左侧导航坞的 **「运行与重试设置」**（`/budget`）可调整单次请求超时、流式空闲超时、最大重试次数、退避延迟以及预算/并发上限并持久化至 `limits.json`；底栏常驻输出速率（`tok/s`）、耗时和 Token 用量。闪电图标表示输出速率，入库图标表示累计输入缓存命中率，悬停可看最近一次命中率；未上报时隐藏缓存项。
   - 导航坞左下角提供「命令与帮助」及「版本信息与更新」（启动时自动检测 GitHub Releases 新版本）。

---

## 键盘操作

`Ctrl/⌘+K` 打开命令面板，`Ctrl/⌘+Shift+F` 搜索跨工作区会话；`Ctrl/⌘+B` 切换会话栏，`Ctrl/⌘+J` 切换产物，`Ctrl/⌘+L` 聚焦输入，`Ctrl/⌘+,` 打开运行设置。弹窗支持 Tab 焦点循环、Esc 关闭及返回触发控件；有未保存更改时先确认。

## 开发调试命令

```powershell
# 1. 首次准备：在根目录、desktop/、mobile/ 安装依赖，并构建核心产物与局域网扫码移动网页（改动 src/ 或 mobile/ 后重跑对应 build）
npm install
npm --prefix desktop install
npm --prefix mobile install
npm run build
npm --prefix mobile run build

# 2. 启动 Tauri 热重载开发窗口
cd desktop
npm run tauri:dev

# 3. 仅在浏览器预览 UI（显示桥接不可用空态，不可发送任务）
cd desktop
npm run dev
```

普通浏览器不连接本机桥接，只显示空工作台与「桥接不可用」提示；可预览界面和修改本地偏好，运行任务请打开桌面端。

浏览器自动回归在仓库根目录执行 `npm --prefix desktop run test:e2e`，或在 `desktop/` 执行 `npm run test:e2e`（首次安装 Chromium：`npx playwright install chromium`；可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指向本机已有的 Chromium），包含模拟 IPC 的连接恢复场景。它不替代原生窗口、系统文件选择器、真实后台子进程与模型请求的人工验收。

开发时可用旧名 `--cli-entry <path>` / `CLAW_CLI_ENTRY` 或 `CLAWMINIONS_SDK_PATH` 指定 SDK 模块；该 ESM 模块必须导出 `openBackend`，仅导出 CLI `main` 的入口不再支持。完整加载顺序与 Worker 生命周期见[桌面参考](../docs/reference/DESKTOP.md#worker-sdk-与生命周期契约)。
