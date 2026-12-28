# 🏴‍☠️ ClawMinions

English | [简体中文](README.zh-CN.md)

**Tell your first mate what you need. It hauls a crew out of the sea.**

ClawMinions is a dynamic multi-agent collaboration harness. You are the captain and only need to brief the first mate (the leader). The first mate brings a crew aboard: who joins, what they do, which model they use and whom they can contact are all decided by the model on the spot. Members talk to each other directly and get on with their own work.

The goal: **fast, accurate, cheap**.

![Team collaboration view](docs/show3.png)

## Features

- **Model first**: basic tools and little interference, so the model designs its own team.
- **No fixed templates**: the team is formed for the task and can change along the way.
- **More than subagents**: members message each other, wait on each other, rework, and can contact you.
- **Permissions on demand**: the leader assigns each member its tools, contacts and writable paths.
- **Token-aware**: idle and waiting members consume no tokens.
- **Multiple models**: OpenAI Chat / Responses, Anthropic and Gemini protocols, mixable.
- **Multiple surfaces**: CLI, terminal UI, desktop app and a LAN mobile companion.

## Quick start

Requires Node.js 22 or later.

```bash
npm install -g clawminions
clawminions                             # interactive mode
clawminions "Build me a budgeting app"  # start with a goal
```

Model profiles live in `~/.clawminions/models/`; see [claw.config.example.json](claw.config.example.json). Desktop and Android builds are on [Releases](https://github.com/Dipsy233/ClawMinions/releases).

## Documentation

- [Communication logic](docs/交流逻辑.md) (Chinese): how members talk to each other
- [Developer docs](docs/README.md) (Chinese): architecture and module references
- [AGENTS.md](AGENTS.md) (Chinese): for AI agents working on this repo
- [Changelog](CHANGELOG.md) (Chinese)

## License

[MIT](LICENSE)
