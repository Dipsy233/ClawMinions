#!/usr/bin/env sh
# Install ClawMinions (`clawminions`) into ~/.clawminions/bin and initialize ~/.clawminions directories
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
CLAW_HOME="${CLAWMINIONS_DIR:-$HOME/.clawminions}"
BIN_DIR="$CLAW_HOME/bin"
STAGE_DIR="${STAGE_DIR:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --stage-dir=*)
      STAGE_DIR="${1#--stage-dir=}"
      shift
      ;;
    --stage-dir)
      STAGE_DIR="${2:-}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

if [ -z "$STAGE_DIR" ]; then
  OS_NAME="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$OS_NAME" in
    darwin*) PLATFORM_TAG="darwin" ;;
    *) PLATFORM_TAG="linux" ;;
  esac
  ARCH_RAW="$(uname -m)"
  case "$ARCH_RAW" in
    arm64|aarch64) ARCH_TAG="arm64" ;;
    *) ARCH_TAG="x64" ;;
  esac
  STAGE_DIR="$REPO_ROOT/release/clawminions-$PLATFORM_TAG-$ARCH_TAG"
fi

mkdir -p "$BIN_DIR" "$CLAW_HOME/models" "$CLAW_HOME/plugins" "$CLAW_HOME/mcp" "$CLAW_HOME/skills"

if [ -x "$STAGE_DIR/clawminions" ]; then
  cp -R "$STAGE_DIR/." "$BIN_DIR/"
  chmod +x "$BIN_DIR/clawminions"
else
  BUNDLE_FILE="$REPO_ROOT/dist/bundle/clawminions.mjs"
  if [ ! -f "$BUNDLE_FILE" ]; then
    (cd "$REPO_ROOT" && npm run build)
  fi
  cp "$BUNDLE_FILE" "$BIN_DIR/clawminions.mjs"
  cat > "$BIN_DIR/clawminions" <<'EOF'
#!/usr/bin/env sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
exec node "$DIR/clawminions.mjs" "$@"
EOF
  chmod +x "$BIN_DIR/clawminions"
fi

echo "ClawMinions installed to $BIN_DIR"
echo "Global config directory: $CLAW_HOME"
echo "Ensure $BIN_DIR is on your PATH: export PATH=\"$BIN_DIR:\$PATH\""
