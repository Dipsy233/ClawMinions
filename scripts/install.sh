#!/usr/bin/env sh
# Install ClawMinions (`claw` & `clawminions`) into ~/.clawminions/bin
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
CLAW_HOME="${CLAWMINIONS_DIR:-$HOME/.clawminions}"
BIN_DIR="$CLAW_HOME/bin"

mkdir -p "$BIN_DIR" "$CLAW_HOME/models" "$CLAW_HOME/plugins" "$CLAW_HOME/mcp" "$CLAW_HOME/skills"

BUNDLE_FILE="$REPO_ROOT/dist/bundle/claw.mjs"
if [ ! -f "$BUNDLE_FILE" ]; then
  (cd "$REPO_ROOT" && npm run build)
fi

cp "$BUNDLE_FILE" "$BIN_DIR/claw"
chmod +x "$BIN_DIR/claw"
ln -sf "$BIN_DIR/claw" "$BIN_DIR/clawminions"

echo "ClawMinions installed to $BIN_DIR"
echo "Global config directory: $CLAW_HOME"
echo "Ensure $BIN_DIR is on your PATH: export PATH=\"$BIN_DIR:\$PATH\""
