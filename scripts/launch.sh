#!/usr/bin/env bash
# headful — launch a dedicated Chrome instance with the DevTools protocol on.
#
# Chrome 136+ refuses to expose --remote-debugging-port on the default profile
# (a defence against cookie theft by malicious software), so this always uses
# an isolated --user-data-dir. Log in to your site once in that window; the
# session is stored on disk and reused next time.
#
#   scripts/launch.sh [url]
#   scripts/launch.sh [url] --port=9223 --profile=my-project
#   scripts/launch.sh --status [--port=9223]
#
# Resolution order for each setting (first one wins):
#   1. command line flag   --port / --profile / --profile-dir
#   2. environment         CDP_PORT / CDP_PROFILE / CDP_PROFILE_DIR
#   3. project config      nearest .headful.json walking up from $PWD
#   4. default             9222 / "default" / ~/.headful/<profile>
#
# Env:
#   CHROME_BIN       path to the Chrome binary
set -euo pipefail

DEFAULT_PORT=9222
DEFAULT_PROFILE=default

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ------------------------------------------------------------------- usage

usage() {
  cat <<'EOF'
Launch an isolated Chrome with the DevTools protocol on.

Usage: launch.sh [url] [options]

Options:
  --port=<n>           debugging port                    (default 9222)
  --profile=<name>     profile name, used to build the path
                                                         (default "default")
  --profile-dir=<dir>  profile directory, overrides --profile
                                                         (default ~/.headful/<profile>)
  --status             show whether the port is alive and list its tabs
  -h, --help           this message

Precedence: flag > environment (CDP_PORT / CDP_PROFILE / CDP_PROFILE_DIR)
            > .headful.json found by walking up from the current directory
            > built-in default.

Examples:
  launch.sh https://example.com                    # global default, :9222
  launch.sh --port=9223 --profile=my-project      # second instance, no clash
  cat .headful.json                                # pin it per project
  { "port": 9223, "profile": "my-project" }
EOF
}

# ------------------------------------------------------------------ arguments

URL=""
PORT=""
PROFILE=""
PROFILE_DIR=""
STATUS=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port=*) PORT="${1#*=}"; shift ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --profile-dir=*) PROFILE_DIR="${1#*=}"; shift ;;
    --profile-dir) PROFILE_DIR="${2:-}"; shift 2 ;;
    --status) STATUS=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    -*) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
    *) URL="$1"; shift ;;
  esac
done

# Backwards-compatible: `launch.sh --status` used to be parsed as a URL.
if [[ "$URL" == "--status" ]]; then
  STATUS=1
  URL=""
fi

# ------------------------------------------------------------- project config

# Walks up from $PWD and prints "port\nprofile\nprofileDir" from the first
# .headful.json it finds. Missing/malformed files yield empty lines.
read_project_config() {
  node -e '
    const { existsSync, readFileSync } = require("node:fs");
    const { join, dirname } = require("node:path");
    const out = { port: "", profile: "", profileDir: "" };
    let dir = process.cwd();
    for (;;) {
      const file = join(dir, ".headful.json");
      if (existsSync(file)) {
        try {
          const cfg = JSON.parse(readFileSync(file, "utf8"));
          if (cfg.port !== undefined && cfg.port !== null) out.port = String(cfg.port);
          if (cfg.profile !== undefined && cfg.profile !== null) out.profile = String(cfg.profile);
          if (cfg.profileDir !== undefined && cfg.profileDir !== null) out.profileDir = String(cfg.profileDir);
        } catch { /* malformed config is ignored on purpose */ }
        break;
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    process.stdout.write(`${out.port}\n${out.profile}\n${out.profileDir}\n`);
  ' 2>/dev/null || true
}

CFG_PORT=""
CFG_PROFILE=""
CFG_DIR=""
{
  read -r CFG_PORT || true
  read -r CFG_PROFILE || true
  read -r CFG_DIR || true
} < <(read_project_config)

# ------------------------------------------------------------------ resolution

PORT="${PORT:-${CDP_PORT:-${CFG_PORT:-$DEFAULT_PORT}}}"
PROFILE="${PROFILE:-${CDP_PROFILE:-${CFG_PROFILE:-$DEFAULT_PROFILE}}}"
PROFILE_DIR="${PROFILE_DIR:-${CDP_PROFILE_DIR:-$CFG_DIR}}"

# Expand a leading ~ in a config-supplied path.
case "$PROFILE_DIR" in
  "~/"*) PROFILE_DIR="$HOME/${PROFILE_DIR#\~/}" ;;
  "~") PROFILE_DIR="$HOME" ;;
esac

[[ -n "$PROFILE_DIR" ]] || PROFILE_DIR="$HOME/.headful/$PROFILE"

if ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
  echo "error: port must be a number, got '$PORT'" >&2
  exit 2
fi

ENDPOINT="http://127.0.0.1:${PORT}"
LOCK="$PROFILE_DIR/headful.lock"

# ---------------------------------------------------------------- chrome lookup

find_chrome() {
  local candidates=(
    "${CHROME_BIN:-}"
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
    "$(command -v google-chrome || true)"
    "$(command -v google-chrome-stable || true)"
    "$(command -v chromium || true)"
    "$(command -v chromium-browser || true)"
  )
  local candidate
  for candidate in "${candidates[@]}"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

alive() {
  curl -fsS "${ENDPOINT}/json/version" >/dev/null 2>&1
}

read_lock_port() {
  [[ -f "$LOCK" ]] || return 0
  node -e '
    try {
      const raw = require("node:fs").readFileSync(process.argv[1], "utf8");
      const port = JSON.parse(raw).port;
      if (port !== undefined && port !== null) process.stdout.write(String(port));
    } catch {}
  ' "$LOCK" 2>/dev/null || true
}

# Which profile owns the process listening on $PORT, if we can tell.
# Empty output means "unknown" (lsof missing, or not permitted) — not "none".
port_owner_profile() {
  command -v lsof >/dev/null 2>&1 || return 0
  local pid cmd
  pid="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n1)" || true
  [[ -n "${pid:-}" ]] || return 0
  cmd="$(ps -ww -o command= -p "$pid" 2>/dev/null)" || return 0
  printf '%s' "$cmd" | grep -o -- '--user-data-dir=[^ ]*' | head -n1 | sed 's/^--user-data-dir=//' || true
}

same_dir() {
  local left right
  left="$(cd "$1" 2>/dev/null && pwd -P)" || return 1
  right="$(cd "$2" 2>/dev/null && pwd -P)" || return 1
  [[ "$left" == "$right" ]]
}

print_tabs() {
  curl -fsS "${ENDPOINT}/json/list" | node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => (raw += chunk));
    process.stdin.on("end", () => {
      try {
        for (const target of JSON.parse(raw)) {
          if (target.type === "page") console.log("  " + target.url);
        }
      } catch {}
    });
  ' || true
}

print_status() {
  echo "profile : $PROFILE_DIR"
  echo "devtools: $ENDPOINT"
  if alive; then
    local owner
    owner="$(port_owner_profile)"
    [[ -z "$owner" ]] || echo "owner   : $owner"
    echo "state   : running"
    echo "tabs    :"
    print_tabs
  else
    echo "state   : not running"
    return 1
  fi
}

print_connect_hint() {
  echo "connect : node ${SCRIPT_DIR}/cdp.mjs --port=${PORT}"
}

# ---------------------------------------------------------------- status only

if [[ "$STATUS" -eq 1 ]]; then
  print_status
  exit $?
fi

# --------------------------------------------------------------- already alive

if alive; then
  # The port answers — but is it *this* profile? Driving a different browser
  # by mistake is the one failure mode worth working hard to prevent.
  OWNER="$(port_owner_profile)"
  if [[ -n "$OWNER" ]] && ! same_dir "$OWNER" "$PROFILE_DIR"; then
    echo "error: :${PORT} is already served by a different profile:" >&2
    echo "         ${OWNER}" >&2
    echo "       pick another --port, or stop that instance first" >&2
    exit 1
  fi

  LOCK_PORT="$(read_lock_port)"
  if [[ -n "$LOCK_PORT" && "$LOCK_PORT" != "$PORT" ]]; then
    echo "error: profile '${PROFILE}' is already running on :${LOCK_PORT}, not :${PORT}" >&2
    echo "       use --port=${LOCK_PORT}, or stop that instance first" >&2
    exit 1
  fi

  if [[ -z "$OWNER" ]]; then
    echo "warning: :${PORT} is already in use by a Chrome that headful did not" >&2
    echo "         start (no owner visible); assuming it is this profile." >&2
  fi

  echo "Chrome already on :${PORT} — opening a tab for ${URL:-about:blank}"
  curl -fsS -X PUT "${ENDPOINT}/json/new?${URL:-about:blank}" >/dev/null 2>&1 \
    || curl -fsS "${ENDPOINT}/json/new?${URL:-about:blank}" >/dev/null 2>&1 \
    || true
  print_connect_hint
  exit 0
fi

# The requested port is free, but this profile may be running somewhere else.
LOCK_PORT="$(read_lock_port)"
if [[ -n "$LOCK_PORT" && "$LOCK_PORT" != "$PORT" ]] \
  && curl -fsS "http://127.0.0.1:${LOCK_PORT}/json/version" >/dev/null 2>&1; then
  echo "error: profile '${PROFILE}' is already running on :${LOCK_PORT}" >&2
  echo "       use --port=${LOCK_PORT}, or stop that instance first" >&2
  exit 1
fi

# --------------------------------------------------------------------- launch

BINARY="$(find_chrome)" || {
  echo "error: no Chrome binary found — set CHROME_BIN" >&2
  exit 1
}

mkdir -p "$PROFILE_DIR"
# Recorded before exec so the next run can tell which profile owns the port.
printf '{"port":%s,"pid":%s}\n' "$PORT" "$$" > "$LOCK"

echo "profile : $PROFILE_DIR"
echo "devtools: $ENDPOINT"
print_connect_hint

exec "$BINARY" \
  --remote-debugging-port="$PORT" \
  --remote-allow-origins='*' \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  --disable-features=Translate \
  --window-size=1440,960 \
  "${URL:-about:blank}"
