# 🏴‍☠️ ClawMinions

[English](README.md) | 简体中文

**ClawMinions（虾兵蟹将）** 是一个多智能体协作工具。你只需把目标告诉领队，它就会组建团队、安排分工，并为每个成员选择模型和工具。成员之间可以直接沟通，领队也能根据进展调整团队。

## 桌面端

1. 从 [GitHub Releases](https://github.com/Dipsy233/ClawMinions/releases) 下载并打开桌面应用。
2. 选择项目文件夹，在「模型配置」中添加配置。填写配置名称，选择接口协议，填入服务商的接口地址和 API Key，选择或手动输入模型 ID，点击「保存并启用」。
3. 在输入框中描述任务，按 `Enter` 发送。

想在手机上查看进度或回复消息？让手机和电脑连上同一个可信局域网，在桌面端打开「手机连接」并开启局域网访问。用手机扫码后，点击「连接工作台」。

![ClawMinions 桌面端的团队协作界面](docs/show3.png)

## 命令行

安装 Node.js 22 或更高版本，然后在项目目录打开交互式终端，运行：

```bash
npm install -g clawminions
clawminions
```

输入 `/exit` 退出交互界面。首次配置时，在 `~/.clawminions/models/` 下将 `example.json` 复制为 `default.json`，按服务商要求填写 `protocol`、`baseUrl`、`apiKey` 和 `model`。注意检查 `models` 下各项的 `model` 字段，它们会覆盖顶层模型 ID。

已有配置可直接使用。`--model` 接受的是不带扩展名的配置文件名（如 `default.json` 对应 `default`），不是服务商的模型 ID：

```bash
clawminions --model default "给这个项目做一个带搜索功能的文档首页"
```

## 开发

源码地图、模块参考与验证命令见[开发文档导航](docs/README.md)。
