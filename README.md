# headful

> Headless browsers lie about who they are. This one is you.

用 Chrome DevTools 协议驱动一个**你手动登录好的**真实 Chrome 标签页。

零依赖：一个 `cdp.mjs`，没有 Playwright，没有 Puppeteer，没有任何 npm 包。

```
$ node scripts/cdp.mjs --tab=example.com text --max=200
Settings · Account · Billing
Your plan: Pro (renews 2026-01-04)
```

## 为什么需要它

很多人用「截图 + 视觉模型 + 点坐标」来做浏览器自动化（Computer Use 那一类）。
在有 DOM 的网页上，这是最慢也最脆的方案：每步一次模型推理，点错地方还不报错。

这套东西换了个思路：**不控制浏览器，直接接管一个已登录页面的 JS 运行时。**

四个事实叠在一起：

1. **Chrome 136+ 禁止在默认 profile 上开 `--remote-debugging-port`**（防止恶意
   程序偷用户日常浏览的 Cookie）。所以这里另起一个 Chrome 实例，用独立的
   `--user-data-dir`，跟你日常浏览器完全隔离。
2. **人在这个窗口里手动登录一次**。验证码、2FA、OAuth 跳转这些自动化最讨厌的
   环节全部交给人。登录态以 Cookie 落盘在这个 profile 目录里。
3. **这个 Chrome 在本机暴露一个 JSON 清单**：
   `http://127.0.0.1:9222/json/list`，列出所有 tag 和它们的 `webSocketDebuggerUrl`。
4. **那条 WebSocket 说的是 CDP** —— 就是 DevTools 面板自己在用的协议。
   `Runtime.evaluate` 在页面 origin 内执行 JS，所以 `fetch("/api/...")` **自带
   登录 Cookie**，根本不用去逆向 token。

于是「读页面」是 `document.body.innerText`，「点按钮」是 `el.click()`，
「抓接口」是直接在页面里 replay 一次请求。全部确定性，全部毫秒级。

|  | 截图 + 视觉 | headful |
|---|---|---|
| 读页面 | 截图 → 模型解析 | `innerText`，纯文本，精确 |
| 定位元素 | 猜坐标 | `querySelector`，找不到就报错 |
| 失败模式 | 静默点错 | 明确抛异常 |
| 延迟 | 每步一次推理 | 一次 WS 往返 |
| 登录 | 仍要人配合 | 一次登录，profile 常驻 |
| 调应用接口 | 抓包 + 重放 token | 页面内 `fetch`，自动带 Cookie |

## 安装

```bash
git clone <this-repo> ~/code/headful
cd ~/code/headful
./install.sh                       # 软链到 ~/.claude/skills/headful
./install.sh path/to/.claude/skills # 或链到某个项目里
```

`install.sh` 只是 `ln -s`，你也可以手动链：

```bash
ln -s /path/to/headful <project>/.claude/skills/headful
```

要求：**Node ≥ 22**（需要全局 `WebSocket` 和 `fetch`）或 **Bun**，以及本机的
Chrome / Chromium。macOS 上路径自动探测；其他平台用 `CHROME_BIN` 指定。

## 快速开始

```bash
# 1. 起一个独立 Chrome（已在跑就只是开个新标签页）
scripts/launch.sh https://example.com

# 2. 在那个窗口里手动登录

# 3. 验证
node scripts/cdp.mjs --tab=example.com text --max=500
```

## 多实例：每个项目一个 profile

默认值只有一份，全局直接用它就行：

| 设置 | 默认 |
|---|---|
| 端口 | `9222` |
| profile 名 | `default` |
| profile 目录 | `~/.headful/default` |

想让第二个项目（或第二个身份）**和全局实例同时开着**，给它换端口和目录：

```bash
scripts/launch.sh https://app.example.com --port=9223 --profile=my-project
node scripts/cdp.mjs --port=9223 text
```

一个 profile 目录只能被一个 Chrome 占用，所以**端口必须跟着 profile 一起换**。
两边都写死记不住，就在项目根目录放一个 `.headful.json`：

```json
{ "port": 9223, "profile": "my-project", "tab": "app.example.com" }
```

`launch.sh` 和 `cdp.mjs` 都会从当前目录往上找到最近的一个 `.headful.json`，
于是项目里所有命令都不用再带参数。放在 `$HOME` 就当全局默认。

**优先级**：命令行 flag > 环境变量（`CDP_PORT` / `CDP_PROFILE` /
`CDP_PROFILE_DIR`）> `.headful.json` > 内置默认。

端口冲突不会被静默吞掉：

- 端口被**另一个 profile** 占着 → 直接报错，告诉你占用者是谁；
- profile 已经在**别的端口**跑着 → 报错，并告诉你去哪个端口；
- 同一个 profile 同一个端口 → 只开一个新标签页，正常复用。

```bash
scripts/launch.sh --status --port=9223   # 谁在跑、什么 profile、开了哪些页
```

profile 目录删掉即登出。

### 多个项目共用一个 profile

多数情况下不需要分 profile：共用就是**一个浏览器、一次登录**，只要几个项目
轮着用就行。代价是标签页会越积越多，所以每个项目要把自己的 tab 钉死，而且
**substring 要带路径，不能只写域名**：

```json
{ "port": 9222, "profile": "default", "tab": "example.com/settings" }
{ "port": 9222, "profile": "default", "tab": "example.com/reports" }
```

`--tab` 匹配不上时现在会直接失败并列出当前所有标签页（id + url），不再静默
退回第一个 tab。两个 tab 的 URL 完全一样时，用 `tabs` 打印出来的 target id
指定其中一个。

共用挡不住的两件事：上一个项目把 tab 导航去了别处，下一个项目的 substring
就对不上了；以及账号级副作用——同一个身份，共用限流和历史。

需要**另一个登录态**或另一个身份时才分 profile，那是 Cookie 唯一的隔离边界。

## 命令

| 命令 | 作用 |
|---|---|
| `tabs` | 列出标签页 |
| `text [--max=N]` | 页面可见文本（默认读页方式） |
| `dom` / `html <sel>` | 整页 HTML / 单个元素 `outerHTML` |
| `find <text> [--max=N]` | 找含该文本的元素，返回 CSS 选择器 |
| `eval <js>` / `eval -` | 在页面里执行 JS（`-` 从 stdin 读） |
| `evalfile <f>` / `evalsave <f> <out.json>` | 执行 JS 文件 / 保存其 JSON 结果 |
| `net <out.json> [--wait=ms]` | 刷新页面并录制应用发出的 JSON 响应 |
| `shot [f] [--full]` | 截图（只给你自己看，不要拿去解析） |
| `goto <url> [--wait=ms]` | 跳转 |
| `click <sel>` | 点元素 |
| `click-text <text> [--exact]` | 点含该文本的最小可点元素 |
| `fill <sel> <value>` | 填表单（React 兼容，会触发 `input` + `change`） |
| `press <key> [sel]` | 发按键，如 `press Enter` |
| `wait-for <sel> [--timeout=ms]` | 等元素出现；`--text=<s>` 等文本出现 |
| `wait <ms>` | 等待 |

通用选项：`--port`（默认 9222，也可由 `.headful.json` / `CDP_PORT` 提供）、
`--tab=<url 子串>`、`--out=<file>`。

## 常用套路

**先读再动**

```bash
node scripts/cdp.mjs --tab=example.com text --max=4000
node scripts/cdp.mjs --tab=example.com find "Save changes"
node scripts/cdp.mjs --tab=example.com click "#save"
```

**能调接口就别点界面** —— 页面内 `fetch` 复用登录态：

```bash
node scripts/cdp.mjs --tab=example.com eval 'fetch("/api/me").then(r => r.json())'
```

**不知道接口叫什么** —— 录制应用自己的流量：

```bash
node scripts/cdp.mjs --tab=example.com net /tmp/net.json
grep -o '"url": *"[^"]*"' /tmp/net.json | sort -u
```

**多步流程写成一个脚本**（一次连接，比串命令快得多）：

```js
import { connect } from "./scripts/cdp.mjs";

const cdp = await connect({ tab: "example.com" });
await cdp.evaluate('document.querySelector("#row-3 a").click()');
console.log(await cdp.evaluate("document.body.innerText"));
cdp.close();
```

## 使用纪律

- **不要自动化登录**。启动浏览器，然后交给人。凭据、验证码、2FA 是他们的。
- **不要指向默认 profile**。独立 profile 就是安全边界。
- **用完别关浏览器**。登录态是资产。
- **不要把 Cookie / token 写进日志或聊天**。优先读 `innerText` 或 replay `fetch`
  的结果。
- **删除、发布、付款、发消息这类操作先问人**。这是真账号。

## 作为 skill 使用

`SKILL.md` 是给 agent 看的：触发条件、工作方法、纪律、排错表。把整个目录软链进
skills 目录后，Claude Code / 其他支持 skill 的 agent 会自动在合适的任务里加载它。

## 排错

| 现象 | 原因 |
|---|---|
| `nothing is listening on 127.0.0.1:9222` | Chrome 没起：跑 `scripts/launch.sh`；或端口不对，见下一条 |
| 连上了但不是你以为的那个浏览器 | 端口被另一个 profile 占用：`launch.sh --status --port=N` 看 owner，或给项目配 `.headful.json` |
| `:PORT is already served by a different profile` | 端口冲突，换 `--port`，或停掉那个实例 |
| `profile 'X' is already running on :NNNN` | 同一 profile 已在别的端口跑，去那个端口，别开第二个 |
| `cannot open WebSocket` | 少了 `--remote-allow-origins='*'` |
| 调试端口怎么都开不了 | Chrome 136+ 默认 profile 限制，必须用 `--user-data-dir` |
| 页面显示登录页 | 会话过期，在那个窗口重新登录 |
| `find` 什么都找不到 | 内容在 iframe 或 shadow DOM 里（当前不穿透） |
| 点了没反应 | 被遮挡或 disabled，先 `text`/`dom` 看清楚，或点真正的 `<a>`/`<button>` 祖先 |
| 选错标签页 | 用 `--tab=<url 子串>`，带上路径；`no tab matches` 的报错里会列出所有 tab |
| `no tab matches "X"` | tab 被关了或子串写错，按报错列出的 id/url 重选 |

## License

MIT
