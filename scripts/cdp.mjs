#!/usr/bin/env node
/**
 * headful — drive a real, already-logged-in Chrome tab over the
 * Chrome DevTools Protocol.
 *
 * Zero dependencies. Needs Node >= 22 (global WebSocket + fetch) or Bun.
 *
 * Library use:
 *   import { connect } from "./cdp.mjs";
 *   const cdp = await connect({ tab: "example.com" });
 *   console.log(await cdp.evaluate("document.title"));
 *   cdp.close();
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/* ---------------------------------------------------------------- config */

/** First `.headful.json` found walking up from $PWD, or {}. */
export function projectConfig() {
  let dir = process.cwd();
  for (;;) {
    const file = join(dir, ".headful.json");
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf8")) ?? {};
      } catch {
        return {};
      }
    }
    const up = dirname(dir);
    if (up === dir) return {};
    dir = up;
  }
}

/* ------------------------------------------------------------------ args */

const VALUED_OPTS = new Set([
  "port",
  "tab",
  "out",
  "width",
  "height",
  "timeout",
  "wait",
  "max",
]);

export function parseArgs(argv) {
  const config = projectConfig();
  const opts = {
    // flag > environment > .headful.json > default
    port: process.env.CDP_PORT || (config.port != null ? String(config.port) : "") || "9222",
    tab: process.env.CDP_TAB_MATCH || (config.tab != null ? String(config.tab) : "") || "",
    flags: {},
  };
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    let name = arg.slice(2);
    let value;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    } else if (VALUED_OPTS.has(name) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
      value = argv[++i];
    }

    if (value === undefined) {
      opts.flags[name] = true;
    } else if (name === "port") {
      opts.port = value;
    } else if (name === "tab") {
      opts.tab = value;
    } else {
      opts.flags[name] = value;
    }
  }

  return { opts, positionals };
}

/* ------------------------------------------------------------------- cdp */

export class CDP {
  #ws;
  #nextId = 1;
  #pending = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!msg.id) return; // protocol events are ignored on purpose
      const slot = this.#pending.get(msg.id);
      if (!slot) return;
      this.#pending.delete(msg.id);
      if (msg.error) {
        const extra = msg.error.data ? `: ${msg.error.data}` : "";
        slot.reject(new Error(`${msg.error.message}${extra}`));
      } else {
        slot.resolve(msg.result);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`cannot open WebSocket: ${wsUrl}`)), {
        once: true,
      });
    });
    return new CDP(ws);
  }

  send(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  get ws() {
    return this.#ws;
  }

  /**
   * Run JS in the page and return its value. The result must be
   * JSON-serialisable; DOM nodes are not.
   */
  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (exceptionDetails) {
      const detail =
        exceptionDetails.exception?.description ||
        exceptionDetails.text ||
        "evaluation failed";
      throw new Error(detail);
    }
    return result.value;
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      /* already gone */
    }
  }
}

const endpoint = (port) => `http://127.0.0.1:${port}`;

export async function listTargets(port = "9222") {
  let res;
  try {
    res = await fetch(`${endpoint(port)}/json/list`);
  } catch {
    throw new Error(
      `nothing is listening on 127.0.0.1:${port} — start Chrome with scripts/launch.sh first`,
    );
  }
  if (!res.ok) throw new Error(`DevTools endpoint returned HTTP ${res.status}`);
  return res.json();
}

export function pickPage(targets, match = "") {
  const pages = targets.filter(
    (t) => t.type === "page" && !t.url.startsWith("devtools://"),
  );

  if (!match) {
    if (!pages.length) throw new Error("that Chrome instance has no page tab open");
    return pages[0];
  }

  // An exact target id wins, so two tabs with the same URL stay addressable.
  const byId = pages.find((t) => t.id === match);
  if (byId) return byId;

  const hits = pages.filter(
    (t) => t.url.includes(match) || (t.title || "").includes(match),
  );

  // A miss used to fall through to pages[0], which silently drove whatever
  // tab happened to be first — the worst failure mode when several projects
  // share one browser. Fail loudly and show what is actually open.
  if (!hits.length) {
    const open = pages.map((t) => `  ${t.id}  ${t.url}`).join("\n") || "  (none)";
    throw new Error(
      `no tab matches "${match}". Open tabs:\n${open}\n` +
        `Use --tab=<url substring> or --tab=<target id>, or open the page first.`,
    );
  }

  if (hits.length > 1) {
    process.stderr.write(
      `warning: ${hits.length} tabs match "${match}" — using ${hits[0].url}\n`,
    );
  }

  return hits[0];
}

export async function connect({ port = "9222", tab = "" } = {}) {
  const target = pickPage(await listTargets(port), tab);
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  return cdp;
}

/* --------------------------------------------------------- page snippets */

// Shared helpers injected into every snippet. Kept as a string so it can be
// concatenated into one Runtime.evaluate call (one round trip each).
const HELPERS = `
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break; }
      let sel = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === node.tagName);
        if (same.length > 1) sel += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(sel);
      node = node.parentElement;
    }
    return parts.join(" > ");
  };
  const describe = (el) => ({
    selector: cssPath(el),
    tag: el.tagName.toLowerCase(),
    text: (el.innerText || el.value || el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 120),
    visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
  });
  const clickable = (el) =>
    el.matches("a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[onclick]") ||
    getComputedStyle(el).cursor === "pointer";
`;

function clickSource(selector) {
  const sel = JSON.stringify(selector);
  return `(() => {
    ${HELPERS}
    const el = document.querySelector(${sel});
    if (!el) return { ok: false, error: "no element matches " + ${sel} };
    el.scrollIntoView({ block: "center", inline: "center" });
    el.focus();
    el.click();
    return { ok: true, ...describe(el) };
  })()`;
}

function clickTextSource(text, exact = false) {
  const needle = JSON.stringify(text);
  return `(() => {
    ${HELPERS}
    const needle = ${needle};
    const norm = (s) => (s || "").trim().replace(/\\s+/g, " ");
    const hits = [...document.querySelectorAll("body *")].filter((el) => {
      const label = norm(el.innerText || el.value);
      if (!label) return false;
      if (${exact ? "label !== needle" : "!label.includes(needle)"}) return false;
      return clickable(el);
    });
    if (!hits.length) return { ok: false, error: "no clickable element matching " + JSON.stringify(needle) };
    const el = hits.sort((a, b) => norm(a.innerText).length - norm(b.innerText).length)[0];
    el.scrollIntoView({ block: "center" });
    el.click();
    return { ok: true, matches: hits.length, ...describe(el) };
  })()`;
}

function fillSource(selector, value) {
  const sel = JSON.stringify(selector);
  const val = JSON.stringify(value);
  return `(() => {
    const el = document.querySelector(${sel});
    if (!el) return { ok: false, error: "no element matches " + ${sel} };
    el.focus();
    const value = ${val};
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto =
        el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, value); else el.value = value;
    } else if (el.isContentEditable) {
      el.textContent = value;
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: el.value ?? el.textContent };
  })()`;
}

function pressSource(key, selector) {
  const sel = selector ? JSON.stringify(selector) : null;
  return `(() => {
    const el = ${sel ? `document.querySelector(${sel})` : "document.activeElement"} || document.body;
    el.focus();
    const opts = { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keypress", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    return { ok: true, key: ${JSON.stringify(key)}, target: el.tagName.toLowerCase() };
  })()`;
}

function findSource(text, limit) {
  const needle = JSON.stringify(text);
  return `(() => {
    ${HELPERS}
    const needle = ${needle};
    const norm = (s) => (s || "").trim().replace(/\\s+/g, " ");
    const hits = [];
    for (const el of document.querySelectorAll("body *")) {
      const own = [...el.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent)
        .join("");
      const label = norm(el.innerText || "");
      if (!label.includes(needle) && !norm(own).includes(needle)) continue;
      // keep the deepest element that still mentions the needle
      if ([...el.children].some((c) => norm(c.innerText).includes(needle))) continue;
      hits.push({ ...describe(el), clickable: clickable(el) });
      if (hits.length >= ${limit}) break;
    }
    return { query: needle, matches: hits };
  })()`;
}

function waitForSource(selector, text, timeout) {
  const sel = selector ? JSON.stringify(selector) : "null";
  const needle = text ? JSON.stringify(text) : "null";
  return `new Promise((resolve) => {
    ${HELPERS}
    const sel = ${sel};
    const needle = ${needle};
    const start = Date.now();
    const check = () => {
      const el = sel ? document.querySelector(sel) : null;
      const foundText = needle ? document.body.innerText.includes(needle) : true;
      if ((sel ? !!el : true) && foundText) {
        return resolve({ ok: true, ms: Date.now() - start, ...(el ? describe(el) : {}) });
      }
      if (Date.now() - start > ${timeout}) {
        return resolve({ ok: false, ms: Date.now() - start, error: "timed out after ${timeout}ms" });
      }
      setTimeout(check, 150);
    };
    check();
  })`;
}

/* --------------------------------------------------------------- plumbing */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function print(value) {
  if (value === undefined) return console.log("undefined");
  if (typeof value === "string") return console.log(value);
  console.log(JSON.stringify(value, null, 2));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function help() {
  console.log(`headful — drive a logged-in Chrome tab over the DevTools Protocol

Usage: node scripts/cdp.mjs [options] <command> [args]

Options
  --port=<n>       debugging port                     (default 9222, env CDP_PORT)
  --tab=<text|id>  tab URL/title substring, or exact target id
                                                      (env CDP_TAB_MATCH)
  --out=<file>     write output to a file instead of stdout

Read
  tabs                          list page tabs (id, url, title)
  text [--max=<n>]              visible text of the page
  dom                           full HTML
  html <selector>               outerHTML of one element
  find <text>                   elements containing text, with selectors
  eval <js> | eval -            run JS in the page ( - reads stdin )
  evalfile <file>               run a JS file in the page
  evalsave <file> <out.json>    run a JS file, write the JSON result
  net <out.json> [--wait=<ms>]  reload and record JSON responses
  shot [file] [--full]          screenshot
                  [--width=<n>] [--height=<n>]

Act
  goto <url> [--wait=<ms>]      navigate and wait
  click <selector>              click an element
  click-text <text>             click the smallest element containing text
                                  add --exact for an exact match
  fill <selector> <value>       set a field value ( - reads stdin )
  press <key> [selector]        dispatch a key, e.g. press Enter
  wait-for <selector>           wait until it exists
                  [--timeout=<ms>]
  wait <ms>                     sleep

Env
  CDP_PORT  default port   CDP_TAB_MATCH  default tab match

Config
  The nearest .headful.json found walking up from $PWD may set
  { "port": 9223, "tab": "example.com" }.
  Precedence: flag > environment > config > default.`);
}

/* ------------------------------------------------------------------- main */

async function main() {
  const { opts, positionals } = parseArgs(process.argv.slice(2));
  const [command, ...args] = positionals;
  const flag = (name) => opts.flags[name];

  if (!command || command === "help" || flag("help")) return help();

  if (command === "tabs") {
    const targets = await listTargets(opts.port);
    const pages = targets.filter((t) => t.type === "page");
    if (!pages.length) return console.log("(no page tabs)");
    for (const t of pages) console.log(`${t.id}\t${t.url}\t${t.title}`);
    return;
  }

  const cdp = await connect({ port: opts.port, tab: opts.tab });

  try {
    switch (command) {
      case "goto": {
        if (!args[0]) throw new Error("goto needs a URL");
        await cdp.send("Page.navigate", { url: args[0] });
        await sleep(Number(flag("wait") ?? 3000));
        console.log(await cdp.evaluate("location.href"));
        break;
      }

      case "text": {
        const text = await cdp.evaluate("document.body.innerText");
        const max = Number(flag("max") ?? String(text).length);
        const body = String(text).slice(0, max);
        if (flag("out")) {
          await writeFile(flag("out"), body);
          console.log(`wrote ${flag("out")} (${body.length} chars)`);
        } else {
          console.log(body);
        }
        break;
      }

      case "dom": {
        const html = await cdp.evaluate("document.documentElement.outerHTML");
        const file = flag("out") ?? args[0];
        if (file) {
          await writeFile(file, html);
          console.log(`wrote ${file} (${html.length} chars)`);
        } else {
          console.log(html);
        }
        break;
      }

      case "html": {
        if (!args[0]) throw new Error("html needs a selector");
        print(await cdp.evaluate(`document.querySelector(${JSON.stringify(args[0])})?.outerHTML ?? null`));
        break;
      }

      case "find": {
        if (!args.length) throw new Error("find needs some text");
        print(await cdp.evaluate(findSource(args.join(" "), Number(flag("max") ?? 8))));
        break;
      }

      case "eval": {
        const source = !args.length || args[0] === "-" ? await readStdin() : args.join(" ");
        print(await cdp.evaluate(source));
        break;
      }

      case "evalfile": {
        if (!args[0]) throw new Error("evalfile needs a path");
        print(await cdp.evaluate(await readFile(args[0], "utf8")));
        break;
      }

      case "evalsave": {
        if (args.length < 2) throw new Error("evalsave needs <script> <out.json>");
        const value = await cdp.evaluate(await readFile(args[0], "utf8"));
        await writeFile(args[1], JSON.stringify(value, null, 2));
        console.log(`wrote ${args[1]}`);
        break;
      }

      case "shot": {
        const file = flag("out") ?? args[0] ?? "screenshot.png";
        const width = Number(flag("width") ?? 1440);
        let height = Number(flag("height") ?? 900);
        const full = !!flag("full");
        if (full) {
          const scrollHeight = await cdp.evaluate(
            "Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)",
          );
          height = Math.min(Number(scrollHeight) || height, 8000);
        }
        try {
          await cdp.send("Emulation.setDeviceMetricsOverride", {
            width,
            height,
            deviceScaleFactor: 1,
            mobile: false,
          });
          const { data } = await cdp.send("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: full,
          });
          await writeFile(file, Buffer.from(data, "base64"));
        } finally {
          await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
        }
        console.log(`wrote ${file} (${width}x${height})`);
        break;
      }

      case "click": {
        if (!args[0]) throw new Error("click needs a selector");
        print(await cdp.evaluate(clickSource(args[0])));
        break;
      }

      case "click-text": {
        if (!args.length) throw new Error("click-text needs some text");
        print(await cdp.evaluate(clickTextSource(args.join(" "), !!flag("exact"))));
        break;
      }

      case "fill": {
        if (args.length < 2) throw new Error("fill needs <selector> <value>");
        const selector = args[0];
        let value = args.slice(1).join(" ");
        if (value === "-") value = (await readStdin()).replace(/\n$/, "");
        print(await cdp.evaluate(fillSource(selector, value)));
        break;
      }

      case "press": {
        print(await cdp.evaluate(pressSource(args[0] ?? "Enter", args[1])));
        break;
      }

      case "wait-for": {
        if (!args.length) throw new Error("wait-for needs a selector or --text");
        const timeout = Number(flag("timeout") ?? 10000);
        if (flag("text")) {
          print(await cdp.evaluate(waitForSource(null, String(flag("text")), timeout)));
        } else {
          print(await cdp.evaluate(waitForSource(args[0], null, timeout)));
        }
        break;
      }

      case "wait": {
        await sleep(Number(args[0] ?? 1000));
        break;
      }

      case "net": {
        const out = flag("out") ?? args[0];
        if (!out) throw new Error("net needs an output file");
        // Install the hook before any page script runs, then reload, so the
        // app's own JSON calls are captured.
        const hook = `
          (() => {
            if (window.__cdpCaptured) return;
            window.__cdpCaptured = [];
            const push = (url, body) => {
              if (typeof body !== "string") return;
              window.__cdpCaptured.push({ url: String(url), body: body.slice(0, 20000) });
            };
            const origFetch = window.fetch;
            window.fetch = async (...fetchArgs) => {
              const res = await origFetch(...fetchArgs);
              try {
                const text = await res.clone().text();
                if (/json/i.test(res.headers.get("content-type") || "") || text.trim().startsWith("{") || text.trim().startsWith("[")) {
                  push(fetchArgs[0] instanceof Request ? fetchArgs[0].url : fetchArgs[0], text);
                }
              } catch {}
              return res;
            };
            const OrigXHR = window.XMLHttpRequest;
            window.XMLHttpRequest = function () {
              const xhr = new OrigXHR();
              xhr.addEventListener("load", () => push(xhr.responseURL, xhr.responseText));
              return xhr;
            };
          })();
        `;
        await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: hook });
        await cdp.send("Page.reload", { ignoreCache: true });
        await sleep(Number(flag("wait") ?? 6000));

        let captured = [];
        for (let attempt = 0; attempt < 20; attempt++) {
          try {
            captured = (await cdp.evaluate("window.__cdpCaptured || []")) ?? [];
            if (captured.length) break;
          } catch {
            /* page still navigating */
          }
          await sleep(500);
        }
        await writeFile(out, JSON.stringify(captured, null, 2));
        console.log(`wrote ${out} (${captured.length} responses)`);
        break;
      }

      default:
        throw new Error(`unknown command: ${command}`);
    }
  } finally {
    cdp.close();
  }
}

/* Only run the CLI when this file is the entry point, so it stays importable
 * as a library — including through a symlink. */
async function isEntryPoint() {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    const [self, target] = await Promise.all([
      realpath(fileURLToPath(import.meta.url)),
      realpath(invoked),
    ]);
    return self === target;
  } catch {
    return false;
  }
}

if (await isEntryPoint()) {
  main().catch((error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
}
