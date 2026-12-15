# ClawMinions Desktop (Tauri v2)

ClawMinions 桌面端前端，基于 **Tauri v2 + React 19 + TypeScript + Vite 6**，采用暖炭暗色主题、无边框自定义标题栏与颜文字头像，内置图形化模型配置中心（本机目录扫描、拉取上游 `/models`、可搜索下拉选择与批量勾选导入、高级参数折叠）、按目录分组的多会话侧栏、`/` 斜杠命令以及实时多成员 IM 协同界面；底层通过 [`bridge/server.mjs`](bridge/server.mjs) 挂载 `CliTuiHost` 与生产 CLI 通信。

---

## 一键打包成独立桌面版（推荐）

在仓库根目录直接运行：

```powershell
# 1. 标准打包（默认内置 Node 运行时，解压即用，无需目标电脑安装 Node.js）
pwsh ./desktop/scripts/build-desktop.ps1

# 2. 轻量打包（不内置 Node.exe，体积约 10MB，复用本机 Node.js）
pwsh ./desktop/scripts/build-desktop.ps1 -Slim

# 3. 同时生成 Windows NSIS 安装包（ClawMinions_*_x64-setup.exe）+ 绿色便携版
pwsh ./desktop/scripts/build-desktop.ps1 -Installer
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
- **压缩发行包**：`release/clawminions-desktop-v0.1.0-windows-x64.zip`（轻量模式 `-Slim` / `package:slim` 为 `clawminions-desktop-v0.1.0-windows-x64-slim.zip`，macOS/Linux 为 `.tar.gz`；传 `-NoArchive` 可跳过打包）
- **系统安装包**（传 `-Installer` 时）：`release/ClawMinions_0.1.0_x64-setup.exe`

---

## 使用步骤

1. **启动桌面端**
   - 直接双击 `release/clawminions-desktop-windows-x64/ClawMinions.exe`（或开发调试时在 `desktop/` 运行 `npm run tauri:dev`）。
2. **设置上下文压缩**
   - 点击底栏「压缩」或输入 `/compact` 打开设置。选择「当前项目」或「全局默认」，保存位置显示在面板底部。项目支持按字段继承，选择「全部继承全局」后保存即可清除项目覆盖。
   - 默认开启自动压缩。模型配置填写上下文窗口后，估算占用达到 90% 时尝试压缩。累计请求次数默认 0，填入正整数可独立触发。保存后从成员下一次唤醒开始生效。详见 [Compact](../docs/design/COMPACT.md)。

3. **配置模型**
   - 点击顶栏右上角 **「模型配置」**（或底部状态栏 `模型` 按钮）。
   - 查看本机目录（`~/.clawminions/models` 与 `<工作区>/.clawminions/models`）已有的配置，或点击 **「+ 添加配置」**。
   - 填写配置名称、接口格式（`OpenAI Chat` / `OpenAI Responses` / `Anthropic Messages` / `Google Gemini`）、Base URL 与 API Key，点击 **「获取模型列表」** 即可自动拉取上游可用模型，在下拉框中搜索选择或批量勾选导入。
   - 点击 **「保存并启用」** 即写入本机目录并实时生效。
4. **选择工作区、多会话管理与下达任务**
   - 点击顶栏项目目录按钮（或输入 `/workspace`）可弹出系统文件夹选择器切换任意项目目录；点击左上角菜单按钮（或输入 `/sessions`）可展开按目录分组的历史会话侧栏。切换会话时后台运行中的任务保持存活（侧栏实时标注运行状态），历史运行按批次快速回放并支持安全删除运行目录。
   - 在底部输入框输入任务目标，按 `Enter` 启动团队（`Shift+Enter` 换行）；输入 `/` 可呼出命令菜单（支持 `/model`、`/compact`、`/budget`、`/new`、`/resume`、`/stop`、`/workspace`、`/sessions`、`/crew`、`/group`、`/stats`、`/files`、`/preview`、`/trace`、`/plugins`、`/mcp`、`/skills`、`/reload`、`/demo`、`/help` 等）。
   - 左侧导航提供 **私聊（给我）**、**团队群聊**、统一 **成员列表**（含总包与各成员直聊，实时流式展示思考与可折叠工具调用卡片，含命令退出码、参数与结果预览）及 **统计账本**；点击右上角 **「产物」** 展开右侧抽屉查看 `预览 / 变更 / 追溯` 并可导出离线 HTML 甘特报告。
   - 点击底部 **「Demo」**（或输入 `/demo`）可随时切换至内置的交互演示（无需 API Key）。

---

## 开发调试命令

```powershell
# 1. 在仓库根目录构建核心产物（仅首次或改动 src/ 后需要）
npm run build

# 2. 启动 Tauri 热重载开发窗口
cd desktop
npm install
npm run tauri:dev

# 3. 仅在浏览器预览 UI（自动进入内置 Demo 模式）
cd desktop
npm run dev
```
