# ClawMinions

English | [简体中文](README.md)

**ClawMinions** is a lightweight, dynamically delegated multi-agent runtime and interactive CLI built with **TypeScript / Node.js 22+** (`v0.1.0`, **zero third-party runtime dependencies**).

Give a goal to the initial entry node (First Mate), and it decides at runtime whether to handle the task directly or assemble a crew—assigning model aliases, `writablePaths` write boundaries, and objective `AcceptanceGate` checks while executing concurrently via an event-driven mailbox.

---

## Core Features

- **Dynamic Crew Orchestration & Delegation**: No hardcoded role pipelines. Supports atomic team creation via `org.spawn_team` (shared static team `brief`, peer mesh links, and `waitFor` dependencies), recursive `delegable` capabilities, `standby` sleep, dependency aggregation (`waitFor` / `waitMode: "all" | "any"`), peer rework loops (`org.send` + `org.wait`), and `stepBack` to sleep at the helm.
- **Event-Driven & Cache-Friendly**: Minions wake only on mailbox messages and consume zero tokens while idle. Preserves static `messages[0]` system prefixes and fixed-stride wire folding for cloud KV prefix caching, tracks cloud-reported cache usage, and supports cache-weighted token budgets (`cachedInputTokens × 0.2`).
- **Zero-Copy Isolation & Lightweight Recovery**: Per-minion `writablePaths` boundaries and optimistic concurrency conflict detection (`WorkspaceTracker` CAS), atomic temp-file writes, optional `git-shadow` zero-duplicate-copy snapshots, and objective `AcceptanceGate` checks on `org.complete`.
- **Multi-Protocol Models & Modular Plugins**: Zero-dependency streaming SSE adapter natively supporting `openai-chat`, `openai-responses`, `anthropic-messages`, and `google-gemini` (mixable per alias, with custom `headers`, thinking parameters, opt-in pricing, and secret redaction), lazy `stdio` / HTTP MCP bridge, on-demand `SKILL.md` skills, and `ClawPlugin` hot-reloading (`/reload`).
- **Interactive TUI & Diagnostics**: Zero-dependency TUI (`inline` conversation stream + `--dashboard` 4-panel view, `/` commands, `@file` completion, `!cmd` shell shortcuts, `zh`/`en` × `ship`/`plain` packs, and themes), cross-process `resume`, and offline concurrency Gantt reports via `trace --html`.

---

## Quick Start

### Requirements

- **Node.js >= 22** (required for source runs or npm installation; standalone release packages bundle a runtime)

### Option A: Run from Source

```powershell
npm install
npm run check    # Typecheck + 113 unit tests
npm run build    # Compile dist/ and single-file bundle
npm run demo     # Run offline deterministic demo (no API key required)
```

### Option B: Install CLI Locally

**Via npm:**

```powershell
npm run build
npm install -g .
```

**Build standalone release bundle / executable:**

```powershell
# Full pipeline: check + build + standalone release archive + smoke test + SHA256SUMS
npm run dist
# Build and install into ~/.clawminions/bin (Windows also supports pwsh ./scripts/build.ps1 -Install)
npm run dist:install
```

---

## Configuration Directories

Without `--config`, ClawMinions automatically initializes and scans global `~/.clawminions/` (override via `CLAWMINIONS_DIR`) and project `<workspace>/.clawminions/` (project entries override global entries). All JSON configuration files support **JSONC** (`//`, `/* */` comments and trailing commas):

```text
~/.clawminions/ or <workspace>/.clawminions/
├── .env              # Optional environment variables (does not override existing env vars)
├── models/*.json(c)  # Model profiles (top-level defaults + per-alias overrides, /model switcher)
├── limits.json       # Shared token/turn/concurrency limits, timeouts, and snapshot policy
├── settings.json     # Active model profile and plugin / MCP / skill enablement state
├── plugins/          # Custom plugins (*.mjs/*.js or subdirectories)
├── mcp/              # MCP server configs (*.json(c) or mcp.json, supports ${ENV} interpolation)
└── skills/           # Skills (skills/<name>/SKILL.md, loaded on demand via skill.load or /skill:<name>)
```

> Legacy `claw.config.local.json` files are automatically migrated into `models/default.json` and `limits.json` on first startup. You can also pass `--config <path>` explicitly (see [claw.config.example.json](claw.config.example.json)) for deterministic single-file runs.

---

## Common Commands

```powershell
# Enter interactive standby TUI (/model /budget /plugins /mcp /skills /resume /trace, @file, !cmd)
clawminions

# Run a goal with a named model profile
clawminions --model default "Your task goal"

# Run with an explicit single-file config
clawminions --config claw.config.local.json --workspace . "Your task goal"

# Resume across processes (clarifications, stopped runs, or follow-up turns)
clawminions resume latest "Clarification answer or follow-up"

# Watch an active run or preview the TUI offline without API keys
clawminions watch latest
clawminions watch mock              # Inline stream view
clawminions watch mock --dashboard  # Full-screen 4-panel dashboard

# Export concurrency swimlane & KV cache trace report
clawminions trace latest --html report.html
```

---

## Documentation

- [Documentation Index](docs/README.md) (Chinese)
- [Developer Guide](docs/DEVELOPER_GUIDE.md)
- [Plugin & Extension Guide](docs/reference/PLUGINS_EXTENSIONS.md)
- [Implementation Contract](docs/IMPLEMENTATION_CONTRACT.md)
- [AGENTS.md](AGENTS.md)
- [CHANGELOG.md](CHANGELOG.md)
