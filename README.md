# 🏴‍☠️ ClawMinions

English | [简体中文](README.zh-CN.md)

**ClawMinions（虾兵蟹将）** is a tool for coordinating a team of AI agents. Tell the team leader your goal, and it assembles a team, divides up the work, and chooses models and tools for each member. Members can talk directly to one another, and the leader can adjust the team as work progresses.

## Desktop app

1. Download the desktop app from [GitHub Releases](https://github.com/Dipsy233/ClawMinions/releases) and open it.
2. Select your project folder and open Model Settings. Enter your provider’s base URL and API key, choose a model, then click **Save and Enable**.
3. Describe your task in the message box and press `Enter`.

Want to check progress or reply from your phone? Connect both devices to the same trusted local network. In the desktop app, open Phone Connection, enable LAN access, then scan the QR code with your phone.

![Team collaboration in the ClawMinions desktop app](docs/show3.png)

## Command line

Install Node.js 22 or later, then run these commands in your project directory:

```bash
npm install -g clawminions
clawminions
```

On first launch, copy the generated `~/.clawminions/models/example.json` to `default.json` in the same directory. Set your base URL, API key, and model IDs in the copy, then run:

```bash
clawminions --model default "Build a searchable documentation homepage for this project"
```

## Development

Start with the [development documentation](docs/README.md) for the source map, module references, and validation commands.
