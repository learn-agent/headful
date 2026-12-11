#!/usr/bin/env bash
# Symlink this repo into a skills directory so any agent can find it.
#
#   ./install.sh                      -> ~/.claude/skills/headful
#   ./install.sh path/to/skills       -> path/to/skills/headful
#   ./install.sh path/to/skills name  -> path/to/skills/name
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${1:-$HOME/.claude/skills}"
NAME="${2:-headful}"
LINK="$TARGET_DIR/$NAME"

mkdir -p "$TARGET_DIR"

if [[ -e "$LINK" && ! -L "$LINK" ]]; then
  echo "error: $LINK exists and is not a symlink — move it away first" >&2
  exit 1
fi

ln -sfn "$ROOT" "$LINK"
chmod +x "$ROOT/scripts/launch.sh" "$ROOT/scripts/cdp.mjs" 2>/dev/null || true

echo "linked $LINK -> $ROOT"
echo
echo "next:"
echo "  $LINK/scripts/launch.sh https://example.com   # log in once"
echo "  node $LINK/scripts/cdp.mjs text"
