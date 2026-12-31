export const help = `ClawMinions — dynamic minion teams (Node.js 22+)

Usage: clawminions [options] [--] ["goal"]
       clawminions resume [runDir|state.json|latest] [options] [--] ["answer or follow-up"]
       clawminions watch [runDir|latest] [--workspace path] [--skin orange|pink|yellow|green|path] [--avatar preset] [--dashboard] [--ascii|--unicode]
       clawminions trace [runDir|latest] [--workspace path] [--html report.html]
       clawminions update [--check] [--force]
       clawminions trust [--allow|--revoke] [--workspace path]

Interactive standby:
  Run "clawminions" with no goal in any folder to enter interactive TUI mode.
  Inside TUI, use /attach, /paste, /model, /budget, /plugins, /mcp, /skills, /resume, /new, /stop, /reload, /trace, /update, /help.

Configuration directories (auto-scanned when --config is not specified):
  Global:  ~/.clawminions/{models,plugins,mcp,skills} + compact.json + limits.json + settings.json + .env
  Project: <workspace>/.clawminions/{models,plugins,mcp,skills} + compact.json + limits.json + settings.json
  Project plugins and MCP require explicit local approval: clawminions trust --allow

Options (both "--opt value" and "--opt=value" are accepted; "--" ends option parsing):
  --model profile    Select model profile ID from models/<profile>.json
  --config path      Explicit single-file JSON config (bypasses ~/.clawminions directory scan)
  --workspace path   Shared artifact directory (default: current directory)
  --snapshot mode    Workspace rollback mode (default: limits.json or noop)
  --max-tokens N     Override limits.maxTokens for this run (0 = unlimited; >0 sets 80% warnTokens)
  --skin theme|path  TUI theme ('orange' | 'pink' | 'yellow' | 'green') or custom JSON skin file (default: yellow)
  --avatar preset    TUI avatar preset ('kaomoji' | 'none'; default: kaomoji)
  --dashboard        Use the full-screen panel layout instead of the default inline conversation
  --ascii / --unicode Force TUI character set (auto-detected by default)
  --no-bell          Disable terminal bell on clarification/waiting pause
  --attach path      Attach a local image (PNG/JPEG/GIF/WebP) or staged attachment:// URI (image or text; repeatable)
  --plugin path      Load an extension plugin module (repeatable)
  --log path         Also write human-readable event log to path (always written to .clawminions/runs/<runId>/run.log)
  --dump panel       (watch) Print inline, chat, tree, stats, diff, or receipt from the run ledger and exit
  --html path        (trace) Write self-contained HTML swimlane report to path
  --check            (update) Only check for updates without downloading
  --force            (update) Reinstall the latest release even if already up to date
  --plain            Disable TUI even on interactive TTY (keep quiet CLI output)
  --verbose          Mirror event log to stderr in real time (disables TUI)
  --version, -v      Print version and exit
  --help, -h         Print this help without accessing models
`;

