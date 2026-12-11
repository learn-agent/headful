---
name: headful
description: Read and operate a real web app in Chrome that a human has already logged in to, by driving the tab over the Chrome DevTools Protocol instead of taking screenshots and guessing coordinates. Use when a task needs the state of a logged-in site (dashboards, admin panels, internal tools, social sites, anything behind auth) — extracting data, filling forms, clicking through a flow, calling the app's own JSON API with the user's cookies, or capturing its network responses. Also reach for this when "browser automation", "CDP", "remote debugging port", "Puppeteer", "computer use on a web page", or "operate my browser" comes up for a site that requires login.
---

# headful

> Headless browsers lie about who they are. This one is you.

Drive a **separately launched, already-logged-in** Chrome instance over the
DevTools Protocol. You get the page's DOM and JS runtime directly: read with
`innerText`, act with `document.querySelector(...).click()`, and call the app's
own API with `fetch` — all with the user's real session cookies.

This is not a vision loop. Nothing is inferred from pixels. Screenshots exist
only so *you* can eyeball layout; **never parse a screenshot to find a button —
read the DOM instead.**

## Why this works (do not skip; it explains the constraints)

1. **Chrome 136+ blocks `--remote-debugging-port` on the default profile.**
   So the browser is launched with its own `--user-data-dir`. Your everyday
   Chrome is never touched and its cookies are never exposed.
2. **A human logs in once** in that isolated window (captcha, 2FA, OAuth — the
   parts automation is bad at). The session persists in the profile directory.
3. **That Chrome exposes `http://127.0.0.1:<port>/json/list`**, a JSON list of
   tabs, each with a `webSocketDebuggerUrl`.
4. **The WebSocket speaks CDP** — the same protocol the DevTools panel uses.
   `Runtime.evaluate` runs JS *inside the page origin*, which is why
   `fetch("/api/...")` is automatically authenticated.

`--remote-allow-origins='*'` is required or the WebSocket handshake is refused.

## First run

```bash
# 1. Launch the isolated browser (idempotent: reuses a running instance)
scripts/launch.sh https://example.com

# 2. Ask the human to log in by hand in that window. Do not attempt to
#    automate credentials, captcha or 2FA.

# 3. Confirm the session
node scripts/cdp.mjs --tab=example.com text
```

Profile lives at `~/.headful/<profile>`; delete it to log out.

## Picking an instance

Defaults: port `9222`, profile `default`, directory `~/.headful/default`.
A single global instance is the normal case — just run the commands.

When a project needs its own browser alongside the global one (different login,
or just no conflict), give it a port **and** a profile:

```bash
scripts/launch.sh https://app.example.com --port=9223 --profile=my-project
node scripts/cdp.mjs --port=9223 text
```

To stop repeating that, drop a `.headful.json` at the project root:

```json
{ "port": 9223, "profile": "my-project", "tab": "app.example.com" }
```

Both scripts walk up from `$PWD` to the nearest one, so every command in that
project picks it up with no flags. `$HOME/.headful.json` acts as a global default.

Resolution order per setting: **flag > environment (`CDP_PORT` / `CDP_PROFILE` /
`CDP_PROFILE_DIR`) > `.headful.json` > built-in default.**

Port conflicts are refused, not silently resolved:

- the port belongs to a **different** profile → error naming the owner;
- the profile is already running on **another** port → error naming that port;
- same profile, same port → reuse, just open a tab.

Check what is actually running before assuming:

```bash
scripts/launch.sh --status --port=9223   # profile, owner, live page tabs
```

### Sharing one profile across projects

Several projects can share the same profile and port — that is one browser, so
one login. It is safe as long as they take turns, but **pin the tab per
project**, because a shared browser accumulates tabs:

```json
{ "port": 9222, "profile": "default", "tab": "example.com/settings" }
{ "port": 9222, "profile": "default", "tab": "example.com/reports" }
```

Match on a path, not just the host. If a `--tab` value matches nothing the
command now fails and lists the open tabs (id + url) instead of silently
driving whichever tab came first. When two tabs have the same URL, address one
by its target id from `tabs`.

What sharing does **not** protect you from: a project navigating a tab
somewhere else, so the next project's substring no longer matches; and
account-level side effects (one identity, shared rate limits and history).

Use a separate `--profile` when you need a different login or a different
identity. That is the only isolation boundary for cookies.

## Commands

`node scripts/cdp.mjs [--port=9222] [--tab=<url-substring|target-id>] <command>`

The port/tab also come from `.headful.json` or the environment, so in a
configured project you can omit both.

| Command | What it does |
|---|---|
| `tabs` | list page tabs as `id  url  title` |
| `text [--max=N]` | visible text — the default way to read a page |
| `dom` / `html <selector>` | full HTML / one element's `outerHTML` |
| `find <text> [--max=N]` | elements containing text, with CSS selectors |
| `eval <js>` / `eval -` | run JS in the page (`-` reads stdin) |
| `evalfile <f>` / `evalsave <f> <out.json>` | run a JS file / save its JSON result |
| `net <out.json> [--wait=ms]` | reload and record the app's JSON responses |
| `shot [f] [--full]` | screenshot, for your own eyes only |
| `goto <url> [--wait=ms]` | navigate |
| `click <selector>` | click an element |
| `click-text <text> [--exact]` | click the smallest element containing text |
| `fill <selector> <value>` / `fill <sel> -` | set a field (React-safe, fires `input`+`change`) |
| `press <key> [selector]` | dispatch a key, e.g. `press Enter` |
| `wait-for <selector> [--timeout=ms]` | wait until it exists; `--text=<s>` waits for text |
| `wait <ms>` | sleep |
| `--port` / `--tab` / `--out` | endpoint, tab selection, output file |

Exit code is non-zero on failure and the message goes to stderr.

## Working method

**Read before acting.** `text` first to see what is on the page, `find` to
locate the control, then act with a selector.

```
node scripts/cdp.mjs --tab=example.com text --max=4000
node scripts/cdp.mjs --tab=example.com find "Save changes"
node scripts/cdp.mjs --tab=example.com click "#save"
node scripts/cdp.mjs --tab=example.com --out=/tmp/after.png shot
```

**Prefer the API over the UI.** If the page already fetched what you need,
replay it in the page — same cookies, no token handling:

```bash
node scripts/cdp.mjs --tab=example.com eval 'fetch("/api/me").then(r => r.json())'
```

To discover an endpoint, record the app's own traffic:

```bash
node scripts/cdp.mjs --tab=example.com net /tmp/net.json
# then grep /tmp/net.json for the JSON you want
```

**Prefer selectors that survive.** `#id`, `[data-testid=...]`, `[name=...]`,
`[aria-label=...]` beat `div > div:nth-child(3)`. When only text exists, use
`click-text` with `--exact`.

**Batch work into one script.** Each CLI call is a fresh connection; for a
multi-step flow write a JS file and run it with `evalfile`, or import the
library:

```js
import { connect } from "/path/to/headful/scripts/cdp.mjs";
const cdp = await connect({ tab: "example.com" });
await cdp.evaluate('document.querySelector("#row-3 a").click()');
console.log(await cdp.evaluate("document.body.innerText"));
cdp.close();
```

## Rules

- **Never automate the login.** Launch, then hand over to the human. Credentials,
  captcha and 2FA are theirs.
- **Never point this at the user's default profile.** The isolated profile is
  the safety boundary; without it a malicious page could read every session.
- **Leave the browser running** when done. The logged-in profile is the asset.
- **Never paste cookies, tokens or session headers into logs, files or chat.**
  Prefer reading `innerText` or replayed `fetch` results.
- **Ask before anything destructive or expensive** on the site (delete, publish,
  pay, send). This drives a real account.
- If a selector does not match, `find` it — do not fall back to clicking by
  coordinates.
- **Pin the tab before touching it.** Pass `--tab` (or set `tab` in
  `.headful.json`) rather than letting the first page win; in a shared browser
  that eventually means driving the wrong site.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `nothing is listening on 127.0.0.1:<port>` | Chrome is not running: `scripts/launch.sh`; or you are on the wrong port |
| `no tab matches "X"` | the tab is closed or the substring is wrong — the error lists the open tabs with their ids |
| `:PORT is already served by a different profile` | port clash, change `--port` or stop that instance |
| `profile 'X' is already running on :NNNN` | that profile is live elsewhere; use `--port=NNNN` instead of starting a second one |
| Connected, but it is the wrong browser | another profile owns that port — `launch.sh --status --port=N` shows the owner; pin the project with `.headful.json` |
| `cannot open WebSocket` | missing `--remote-allow-origins='*'` |
| DevTools port refuses to open | Chrome 136+ on the default profile — must use `--user-data-dir` |
| Page shows a login screen | session expired: log in again in that window |
| `find` returns nothing | content is in an iframe (`frames` are not traversed) or shadow DOM |
| Click does nothing | element is covered or disabled; check `text`/`dom`, or click the real `<a>`/`<button>` ancestor |
| Wrong tab | pass `--tab=<url-substring>` |
