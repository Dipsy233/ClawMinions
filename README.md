# ClawMinions

[![npm version](https://img.shields.io/npm/v/clawminions.svg)](https://www.npmjs.com/package/clawminions)
[![CI](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml/badge.svg)](https://github.com/Dipsy233/ClawMinions/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English | [简体中文](README.zh-CN.md)

**ClawMinions** is a lightweight, dynamically delegated multi-agent orchestration runtime and interactive CLI built with **TypeScript / Node.js 22+** (`v0.2.0`, **zero third-party runtime dependencies**).

Give a goal to the initial entry node (Root Minion / First Mate), and it decides at runtime whether to handle the task directly or assemble a crew—assigning model aliases, `writablePaths` write boundaries, and objective `AcceptanceGate` checks while executing concurrently via an event-driven mailbox.

---

## Core Features

- **Dynamic Crew Orchestration & Delegation**: No hardcoded role pipelines or single-agent pass-through wrappers. Supports atomic crew creation via `spawn_team` (shared `brief`, team or individual `seedFiles`, `sharedCapabilities` plus per-member grants, peer links, and `waitFor` dependencies), recursive `delegable` capabilities, `standby` sleep, dependency aggregation (`waitFor` / `waitMode: "all" | "any"`), peer rework loops (`send` + `wait`), and `stepBack` to sleep at the helm. A member granted `"user"` contact can reply directly via `send({ to: "user", content })` without routing back through the entry point, and the run converges naturally once all members settle `idle`.
- **Event-Driven & Low-Overhead Scheduling**: Minions wake only on mailbox messages and consume zero tokens while idle. Preserves static `messages[0]` system prefixes and fixed-stride wire folding for cloud KV prefix caching; **cache hit rates and cost estimates strictly reflect cloud API usage metrics**, with optional cache-weighted token budgets (`cachedInputTokens × 0.2`).
- **Zero-Copy Isolation & Lightweight Recovery**: Per-minion `writablePaths` boundaries and optimistic concurrency conflict detection (`WorkspaceTracker` CAS), atomic temp-file writes with fuzzy edit fallback, optional `git-shadow` zero-duplicate-copy snapshots, and programmatic `AcceptanceGate` checks.
- **Multi-Protocol Models & Modular Plugins**: Zero-dependency streaming SSE adapter natively supporting `openai-chat`, `openai-responses`, `anthropic-messages`, and `google-gemini` (mixable per alias inside a single `models` profile, with live thinking/text streaming deltas, custom `headers`, thinking parameters, opt-in pricing, and secret redaction), lazy `stdio` / HTTP MCP bridge, on-demand `SKILL.md` skills, and `ClawPlugin` hot-reloading (`/reload`).
- **Out-of-the-Box TUI, Desktop App & Diagnostics**: Zero-dependency interactive TUI (`inline` conversation stream + `--dashboard` 4-panel view, `/` commands, `@file` completion, `!command` shell shortcuts, multi-line paste folding, `en`/`zh` × `ship`/`plain` packs, and themes), optional **Tauri v2 + React 19 Desktop App** ([desktop/README.md](desktop/README.md)) with visual model profile manager, multi-session background runs & directory-grouped sessions rail, 4-room IM chat UI with collapsible live thinking/tool trace cards, slash commands, live file diff/preview drawer, and built-in demo, cross-process `resume`, and offline concurrency Gantt reports via `trace --html`.

```mermaid
flowchart TB
    User["👤 User (Goal · Clarifications · Final Acceptance)"]
    Root["🧠 Initial Coordinator (Root Minion)\nTriage · Solo or Crew · Dynamic Delegation · Fallback Supervision"]

    subgraph Org["Dynamic Multi-Agent Runtime (Concurrent · Sleep-by-Default · Mailbox-Driven)"]
        Lead["Sub-Lead / Manager\n(Optional delegation & delivery authority)"]
        Workers["Frontline Workers\n(Parallel execution scoped by writablePaths & AcceptanceGate)"]
    end

    User <-->|"Goal & Clarifications"| Root
    Root -->|"Spawn · Delegate · Hand Off"| Org
    Lead <-->|"Mailbox / waitFor Aggregation"| Workers
```

---

## Quick Start

### Requirements

- **Node.js >= 22** (required for source runs or npm installation; standalone release packages bundle a runtime)

### Option A: Install via npm (Recommended)

```powershell
# Install globally from npm
npm install -g clawminions

# Or run directly without global installation
npx clawminions

# Or install globally from a local clone
npm run build
npm install -g .
```

### Option B: Run & Develop from Source

```powershell
npm install
npm run check    # Run TypeScript typecheck + 252 unit tests
npm run build    # Compile dist/ and single-file bundle
npm run demo     # Run offline deterministic demo (no API key required; writes to .clawminions/experiments/)
```

### Option C: Build Standalone Distributable Package

```powershell
# Full pipeline: check + build + standalone release archive + smoke test + SHA256SUMS
npm run dist
# Build and install into ~/.clawminions/bin (Windows also supports pwsh ./scripts/package/build.ps1 -Install):
npm run dist:install
```

---

## Configuration & Extension Directories

Without `--config`, ClawMinions automatically initializes and scans global `~/.clawminions/` (override via `CLAWMINIONS_DIR`) and project `<workspace>/.clawminions/` (project entries override global entries with the same ID). All JSON config files support **JSONC** (`//`, `/* */` comments and trailing commas):

```text
~/.clawminions/ or <workspace>/.clawminions/
├── .env              # Optional environment variables (never overrides existing env vars)
├── models/*.json(c)  # Model profiles (top-level defaults + per-alias overrides, mixed protocols, /model switcher)
├── compact.json      # Automatic context summaries (90% by default, request count trigger off)
├── limits.json       # Optional token/turn/step caps (0 = unlimited by default), concurrency, timeouts, and snapshot policy
├── settings.json     # Active model profile and plugin / MCP / skill enablement state
├── plugins/          # Custom plugins (*.mjs/*.js or subdirectories with tools, commands, and hooks)
├── mcp/              # MCP server configs (*.json(c) or mcp.json, supports ${ENV} interpolation)
└── skills/           # Skills (skills/<name>/SKILL.md, loaded on demand via skill or /skill:<name>)
```

> Legacy `claw.config.local.json` files are automatically migrated into `models/default.json` and `limits.json` on first run. For scripted or deterministic runs, you can also pass `--config <path>` explicitly (see [claw.config.example.json](claw.config.example.json)) to skip directory auto-discovery.

---

## Common Commands & Interactive Usage

```powershell
# Enter interactive standby TUI (/model /budget /plugins /mcp /skills /resume /trace, @file, !cmd)
clawminions

# Run a goal with a named model profile
clawminions --model default "Your task goal"

# Run with an explicit single-file config (ideal for scripts or isolated runs)
clawminions --config claw.config.local.json --workspace . "Your task goal"

# Resume across processes (clarifications, budget-stopped runs, or follow-up turns)
clawminions resume latest "Clarification answer or follow-up goal"

# Watch an active run or preview the TUI offline without API keys
clawminions watch latest
clawminions watch mock              # Default inline conversation view
clawminions watch mock --dashboard  # Full-screen 4-panel dashboard

# Export concurrency swimlane & KV cache trace report
clawminions trace latest --html report.html
```

### Key CLI Flags

| Flag | Description |
| :--- | :--- |
| `--model <profile>` | Select model profile from `models/<profile>.json(c)` |
| `--config <path>` | Explicit single-file config mode (bypasses `~/.clawminions/` scan) |
| `--workspace <path>` | Set workspace root directory (defaults to current directory) |
| `--snapshot noop\|git-shadow` | Snapshot mode (default `noop`; enable `git-shadow` for rollback support) |
| `--max-tokens <N>` | Override cache-weighted token budget cap for this run (`0` = unlimited) |
| `--dashboard` / `--plain` / `--verbose` | Switch to 4-panel dashboard, plain text output, or live event stream to `stderr` |
| `--skin <theme\|path>` / `--avatar <preset>` | Select TUI theme (`reef` / `pink` / `yellow` / `green` / JSON path) and avatar preset |

Inside the interactive TUI, type `/` to open the command palette (`/model`, `/budget`, `/stop`, `/new`, `/resume`, `/plugins`, `/mcp`, `/skills`, `/reload`, `/trace`, `/style` (`ship` / `plain`), `/language` (`en` / `zh`), `/theme`, etc.).

Each run records structured events (`events.jsonl`), human-readable logs (`run.log`), checkpoint state (`state.json`), and aggregated metrics (`summary.json`) under `<workspace>/.clawminions/runs/<runId>/`.

---

## Current Scope & Limitations

- **CLI / TUI, Tauri Desktop App & TypeScript SDK**: Core package ships CLI/TUI and TypeScript SDK, paired with a standalone **Tauri v2 desktop frontend** under [`desktop/`](desktop/README.md) (communicating with `CliTuiHost` over NDJSON; no standalone hosted browser Web UI server or remote multi-tenant scheduler, while offline concurrency swimlane reports are provided via `trace --html`).
- **Soft Orchestration Boundaries, Not an OS Sandbox**: Capability grants and `writablePaths` reduce context noise and prevent concurrent write conflicts, but do not replace OS or container isolation; `shell` and external network side effects cannot be rolled back by file snapshots.
- **4 Native Protocols + Plugin Extensibility**: `OpenAIAdapter` natively supports `openai-chat` (default), `openai-responses`, `anthropic-messages`, and `google-gemini` over HTTP/SSE; custom protocols or external CLI runners can be wired via `ClawPlugin` (`ModelAdapter` / `Runner`).

---

## Documentation

- [Documentation Index](docs/README.md) (Chinese)
- [Developer Guide](docs/DEVELOPER_GUIDE.md): Source file map, config defaults, event/ledger schema, and extension architecture.
- [Plugin & Extension Guide](docs/reference/PLUGINS_EXTENSIONS.md): `ClawPluginAPI` reference, modular templates, and plugin testing.
- [Module References](docs/reference/CORE.md): [Core Runtime](docs/reference/CORE.md) · [Models & Tool Loop](docs/reference/MODELS.md) · [Workspace & Snapshots](docs/reference/WORKSPACE_SNAPSHOTS.md) · [TUI](docs/reference/TUI.md).
- [Implementation Contract](docs/IMPLEMENTATION_CONTRACT.md): Cross-module invariants and verification commands.
- [Offline Demos](experiments/README.md): Deterministic offline mechanism checks (`npm run demo`).
- [Desktop App Guide](desktop/README.md): Tauri v2 + React 19 desktop frontend build, packaging, and usage.
- [Mobile App Guide](mobile/README.md): Capacitor 7 + React 19 LAN companion mobile app structure and Android build.
- [CHANGELOG.md](CHANGELOG.md): Release history.
- [LICENSE](LICENSE): MIT License.
