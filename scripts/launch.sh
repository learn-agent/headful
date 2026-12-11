#!/usr/bin/env bash
# headful — launch a dedicated Chrome instance with the DevTools protocol on.
#
# Chrome 136+ refuses to expose --remote-debugging-port on the default profile
# (a defence against cookie theft by malicious software), so this always uses
# an isolated --user-data-dir. Log in to your site once in that window; the
# session is stored on disk and reused next time.
#
#   scripts/launch.sh [url]
#   scripts/launch.sh --status
#
# Env:
#   CDP_PORT         debugging port        (default 9222)
#   CDP_PROFILE      profile name          (default "default")
#   CDP_PROFILE_DIR  profile directory     (default ~/.headful/<profile>)
#   CHROME_BIN       path to the Chrome binary
set -euo pipefail

PORT="${CDP_PORT:-9222}"
PROFILE="${CDP_PROFILE_DIR:-$HOME/.headful/${CDP_PROFILE:-default}}"
URL="${1:-about:blank}"
ENDPOINT="http://127.0.0.1:${PORT}"

if [[ "$URL" == "--status" ]]; then
  if curl -fsS "${ENDPOINT}/json/version" >/dev/null 2>&1; then
    echo "running on :${PORT} — profile ${PROFILE}"
    curl -fsS "${ENDPOINT}/json/list" \
      | tr ',' '\n' \
      | grep -o '"url":"[^"]*"' \
      | sed 's/"url":"/  /; s/"$//' || true
  else
    echo "not running on :${PORT}"
    exit 1
  fi
  exit 0
fi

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

if curl -fsS "${ENDPOINT}/json/version" >/dev/null 2>&1; then
  echo "Chrome already on :${PORT} — opening a tab for ${URL}"
  curl -fsS -X PUT "${ENDPOINT}/json/new?${URL}" >/dev/null 2>&1 \
    || curl -fsS "${ENDPOINT}/json/new?${URL}" >/dev/null 2>&1 \
    || true
  exit 0
fi

BINARY="$(find_chrome)" || {
  echo "error: no Chrome binary found — set CHROME_BIN" >&2
  exit 1
}

mkdir -p "$PROFILE"
echo "profile : $PROFILE"
echo "devtools: $ENDPOINT"

exec "$BINARY" \
  --remote-debugging-port="$PORT" \
  --remote-allow-origins='*' \
  --user-data-dir="$PROFILE" \
  --no-first-run \
  --no-default-browser-check \
  --disable-features=Translate \
  --window-size=1440,960 \
  "$URL"
