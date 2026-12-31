# 🏴‍☠️ ClawMinions

English | [简体中文](README.zh-CN.md)

**ClawMinions（虾兵蟹将）** is a tool for coordinating a team of AI agents. Tell the team leader your goal, and it assembles a team, divides up the work, and chooses models and tools for each member. Members can talk directly to one another, and the leader can adjust the team as work progresses.

## Desktop app

1. Download the desktop app from [GitHub Releases](https://github.com/Dipsy233/ClawMinions/releases) and open it.
2. Select your project folder and add a profile in Model Settings (模型配置). Name the profile, choose your provider’s protocol, and enter the base URL and API key. Select or type a model ID, then click **Save and Enable** (保存并启用).
3. Describe your task in the message box and press `Enter`.

Want to check progress or reply from your phone? Connect both devices to the same trusted local network. In the desktop app, open Phone Connection (手机连接) and enable LAN access. Scan the QR code with your phone, then tap **Connect** (连接工作台).

![Team collaboration in the ClawMinions desktop app](docs/show3.png)

## Command line

Install Node.js 22 or later, then run these commands in an interactive terminal in your project directory:

```bash
npm install -g clawminions
clawminions
```

Type `/exit` to return to the shell. For a fresh setup, copy `example.json` to `default.json` in `~/.clawminions/models/`. Set `protocol`, `baseUrl`, `apiKey` and `model` for your provider. Check the `model` fields under `models` too: they override the top-level model ID.

If you already have a profile, use it directly. `--model` takes the profile filename without its extension (`default` for `default.json`), not the provider’s model ID:

```bash
clawminions --model default "Build a searchable documentation homepage for this project"
```

## Development

Start with the [development documentation](docs/README.md) for the source map, module references, and validation commands.
