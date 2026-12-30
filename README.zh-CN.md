# ClawMinions

[English](README.md) | 简体中文

**ClawMinions（虾兵蟹将）** 是一个多智能体协作工具。你只需把目标告诉领队，它就会组建团队、安排分工，并为每个成员选择模型和工具。成员之间可以直接沟通，领队也能根据进展调整团队。

## 桌面端

1. 从 [GitHub Releases](https://github.com/Dipsy233/ClawMinions/releases) 下载并打开桌面应用。想先看看团队如何协作，可以输入 `/demo` 体验演示，无需 API Key。
2. 选择项目文件夹，打开「模型配置」，填写服务商的接口地址和 API Key，选择模型，点击「保存并启用」。
3. 在输入框中描述任务，按 `Enter` 发送。

想在手机上查看进度或回复消息？让手机和电脑连上同一个可信局域网，在桌面端打开「手机连接」，开启局域网访问后用手机扫码即可。

![ClawMinions 桌面端的团队协作界面](docs/show3.png)

*交互示例截图；图中的品牌标识已更新。*

## 命令行

安装 Node.js 22 或更高版本，然后在项目目录中运行：

```bash
npm install -g clawminions
clawminions
```

首次运行时，将生成的 `~/.clawminions/models/example.json` 复制为同目录下的 `default.json`。在副本中填好接口地址、API Key 和模型 ID，然后运行：

```bash
clawminions --model default "给这个项目做一个带搜索功能的文档首页"
```
