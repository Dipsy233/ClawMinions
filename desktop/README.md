# ClawMinions Desktop (Tauri v2)

ClawMinions 桌面端前端，基于 **Tauri v2 + React 19 + TypeScript + Vite 6**，采用暖炭暗色主题与颜文字头像，内置图形化模型配置中心（本机目录扫描、拉取上游 `/models`、可搜索下拉选择、高级参数折叠）以及实时多成员协同界面。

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
- **压缩发行包**：`release/clawminions-desktop-v0.1.0-windows-x64.zip`
- **系统安装包**（传 `-Installer` 时）：`release/ClawMinions_0.1.0_x64-setup.exe`

---

## 使用步骤

1. **启动桌面端**
   - 直接双击 `release/clawminions-desktop-windows-x64/ClawMinions.exe`（或开发调试时在 `desktop/` 运行 `npm run tauri:dev`）。
2. **配置模型**
   - 点击顶栏右上角 **「模型配置」**（或底部状态栏 `模型` 按钮）。
   - 查看本机目录（`~/.clawminions/models` 与 `<工作区>/.clawminions/models`）已有的配置，或点击 **「+ 添加配置」**。
   - 填写配置名称、接口格式（`OpenAI Chat` / `OpenAI Responses` / `Anthropic Messages` / `Google Gemini`）、Base URL 与 API Key，点击 **「获取模型列表」** 即可自动拉取上游可用模型，在下拉框中搜索选择或批量勾选导入。
   - 点击 **「保存并启用」** 即写入本机目录并实时生效。
3. **选择工作区并下达任务**
   - 点击顶栏左上角目录名称可弹出系统文件夹选择器切换任意项目目录。
   - 在底部输入框输入任务目标，按 `Enter` 启动团队（`Shift+Enter` 换行）。
   - 运行中可在左侧「成员列表」查看 `总包`、`团队群聊`、各成员详情、`文件变更` 与 `统计`；点击右上角 **「产物」** 展开右侧抽屉查看 `预览 / 变更 / 追溯` 并可导出 HTML 甘特报告。
   - 点击底部 **「Demo」** 可随时切换至内置的 v6.2 六阶段交互演示（无需 API Key）。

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
