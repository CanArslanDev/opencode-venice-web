# opencode-venice-web

**Use your venice.ai *web* subscription - the unlimited one - from OpenCode (or any OpenAI-compatible agent), without spending a cent of API credits.**

Venice's API is metered: a Pro account includes only **$1/month** of API spend and the docs are explicit that "a paid subscription does not include free or unlimited API usage". The venice.ai **web app** is the opposite: text chat on the web models is unlimited on Pro and above.

This project runs a tiny local proxy that talks to the *web app's own* endpoints (`clerk.venice.ai` for the session, `outerface.venice.ai` for inference) using the cookie your browser already has, and exposes the result as a normal OpenAI-compatible endpoint on `127.0.0.1`. Point OpenCode at it and the free web models become the backend.

```
OpenCode ──HTTP──> 127.0.0.1:3456  ──HTTPS + your session cookie──>  outerface.venice.ai
   │                 (this proxy)                                            │
   └── tools ────────────/v1/chat/completions ────────────────────────────────┘
                     venice.ai web models, unlimited
```

- No API key, no credits, no password stored: only the browser's long-lived Clerk `__client` cookie (or Venice's own session cookie after a wallet sign-in).
- 25 free web models (DeepSeek, Qwen, GLM, Gemma, Nemotron, Aion, TEE-hosted variants), each sent to the Venice route that really runs it.
- Tool calling works: OpenCode's `read`/`write`/`edit`/`shell`/`glob`/`grep` tools are emulated through a JSON envelope (see [docs/PROTOCOL.md](docs/PROTOCOL.md)).
- Images work on the 12 models that take them: attach a screenshot in OpenCode and the model sees it, also while it works through tool calls.
- Zero runtime dependencies. Node 22+ and the system `curl` (preinstalled on macOS and most Linux distributions).

<a href="https://www.star-history.com/?repos=canarslandev%2Fopencode-venice-web&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=canarslandev/opencode-venice-web&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=canarslandev/opencode-venice-web&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=canarslandev/opencode-venice-web&type=date&legend=top-left" />
 </picture>
</a>

---

## Quick start

```sh
git clone https://github.com/CanArslanDev/opencode-venice-web.git
cd opencode-venice-web
./install.sh --default
```

That installs the code to `~/.local/share/opencode-venice-web`, adds the `venice-web` provider to `~/.config/opencode/opencode.json`, starts a background service (launchd or systemd), and signs in by reading the `venice.ai` cookie from Brave/Chrome/Edge/Chromium/Firefox.

Add `--with-nul-plugin` if you also use other providers from OpenCode (see [NUL bytes](#nul-bytes-and-400-invalid-request)).

Then **restart OpenCode** and pick a model such as `venice-web/deepseek-v4-1-flash-free`. To use MCP servers with OpenCode 2, see [MCP tools](#mcp-tools).

Or without cloning:

```sh
curl -fsSL https://raw.githubusercontent.com/CanArslanDev/opencode-venice-web/main/install.sh | sh -s -- --default
```

> The `raw.githubusercontent.com` shortcut only works while the repository is **public**. For a private repo, use the `git clone` flow above (or any mirror you control).

Prefer doing it by hand? Three commands:

```sh
npm install -g .        # or run everything from the checkout with `node src/...`
venice-web-login        # reads the cookie from your browser
venice-web-sync --default   # writes the OpenCode provider
venice-web             # starts the proxy on 127.0.0.1:3456
```

Check everything is wired up:

```sh
node src/doctor.mjs      # or venice-web-doctor
curl -s 127.0.0.1:3456/health
```

### MCP tools

With OpenCode 1 there is nothing to do: it lists MCP tools directly and `venice-web` models call them like any other tool. OpenCode 2 puts them behind its Code Mode, which confuses these models and is hidden from them, so a connected server is never called. There are two ways around that.

**The `venice-mcp` agent.** `venice-web-sync` (and so `install.sh`) adds it when OpenCode 2 is installed. Run the sync once after updating from 0.3.0 or after installing OpenCode 2. Select it as the primary agent, together with a `venice-web` model:

```sh
opencode run --agent venice-mcp -m venice-web/deepseek-v4-1-flash-free "Use Context7 to look up Node.js file permissions"
```

It is an ordinary agent without Code Mode: OpenCode lists the MCP tools directly and runs the calls under your global permission rules. Rules you gave only to `build` or `plan` do not apply to it, so repeat the ones you need. OpenCode's own `automation_*`, `generate_*` and `opencode_*` tools stay hidden in it, so an MCP server needs another name than those. Your other agents and defaults stay as they are, and once you change `venice-mcp` in `opencode.json` the sync leaves it alone.

**One server at a time.** Set `"codemode": false` on a server under `mcp` in `opencode.json`. OpenCode 2 then lists the tools of that server directly, for every agent and every model.

If a tool does not show up, check the server in `/mcps` and run `/reload` after changing the config. Names, descriptions and results of MCP tools go to Venice like the rest of the conversation. A long tool list would leave little room for the conversation on models that read about 32k tokens, so there the proxy sends MCP tools by name and purpose only, and the model gets the definition of a tool before its first call to it runs ([docs/PROTOCOL.md](docs/PROTOCOL.md) §4).

### Updating

```sh
node ~/.local/share/opencode-venice-web/src/update.mjs          # install the newest release, restart the service
node ~/.local/share/opencode-venice-web/src/update.mjs --check  # only say whether there is one
```

It installs the highest `v<version>` release tag over the install directory and restarts the background service; the session is kept, so no new login is needed. `./install.sh --update` does the same. In a git checkout, `node src/update.mjs` fast-forwards the checkout to that release instead, so its branch and history stay; one with local changes or commits of its own is left as it is. Either way the release is checked before anything is replaced. When a release changes the model list, run `node ~/.local/share/opencode-venice-web/src/sync.mjs` afterwards so OpenCode sees it.

**Automatic updates.** The background service does this by itself: once a day it lists the release tags (`git ls-remote` on GitHub), and when there is a newer one it installs it in a separate process and restarts into it. It only restarts after a full minute in which no request of any OpenCode session ran, so a session is never cut mid-answer, and it only takes a release that is this project at the tag's version and that loads (a release that would crash at start is never copied over a working install). `venice-web-doctor` and `/health` show the running version and the last check. To get a notice instead (log, `/health`, doctor), install with `./install.sh --no-auto-update` or set `VENICE_WEB_UPDATE=notify`; `off` stops looking. A proxy started by hand, and a git checkout, are never updated automatically.

---

## How it works

| Step | Endpoint | Notes |
| --- | --- | --- |
| Session cookie | `venice.ai` cookie jar | long-lived Clerk `__client` (email/Google sign-in) or `__venice-auth.session-token` (wallet sign-in), read straight out of the browser |
| Session JWT | `POST clerk.venice.ai/v1/client/sessions/<id>/tokens` | ~60 s lifetime, refreshed by the proxy, single-flight; wallet sessions authenticate by cookie alone and skip this step |
| Client attestation | `POST outerface.venice.ai/api/app/user/client_attestation/mint` | short-lived token, cached 5 minutes |
| Inference | `POST outerface.venice.ai/api/inference/chat/agents/ad-hoc` | newline-delimited SSE; the three models Venice's agent runs |
| Inference | `POST outerface.venice.ai/api/inference/chat` | one JSON object per line; every other model |
| Tool calls | emulated | the web endpoint does not accept OpenAI `tools` |

The proxy exposes:

| Route | Purpose |
| --- | --- |
| `GET /health` | liveness + signed-in account |
| `GET /v1/models` | the free web catalogue |
| `POST /v1/chat/completions` | streaming and non-streaming chat, with tool emulation |
| `POST /reload` | read the session file again and drop the cached token (a new login is noticed without it) |

Full details, including the exact request/response shapes and the tool-emulation protocol, are in [docs/PROTOCOL.md](docs/PROTOCOL.md).

---

## Models

Only models the web catalogue marks as free (`usesCredits: false`) are exposed - picking a credit-billed model through this proxy would silently spend your API balance, so they are left out on purpose.

| Family | Model ids |
| --- | --- |
| DeepSeek | `deepseek-v4-1-flash-free`, `deepseek-ai-DeepSeek-V3.2` |
| Qwen | `qwen-3-8-27b`, `qwen3-6-27b`, `qwen3-5-35b-a3b`, `qwen3-coder-480b-a35b-instruct-turbo`, `qwen3-vl-235b-a22b` |
| GLM | `zai-org-glm-5.2`, `zai-org-glm-4.7-app`, `olafangensan-glm-4.7-flash-heretic` |
| Nemotron | `nvidia-nemotron-3-ultra-550b-a55b`, `nvidia-nemotron-3-5-lightning-30b-a3b` |
| Gemma | `google-gemma-4-31b-it`, `google-gemma-4-26b-a4b-it` |
| Venice | `venice-uncensored-1-2`, `venice-uncensored-role-play` |
| Aion | `aion-labs-aion-3-0`, `aion-labs-aion-3-0-mini` |
| TEE / E2EE hosted | `e2ee-qwen3-8-27b`, `e2ee-qwen3-6-35b-a3b`, `e2ee-gemma-4-26b-a4b-uncensored-p`, `e2ee-qwen-2-5-7b-p`, `e2ee-qwen3-vl-30b-a3b-p` |

`deepseek-v4-1-flash-free` runs on Venice's agent route and reads the longest prompts (240k tokens measured). Every other model runs on the classic chat route, the only one that really serves it, and most of them read only the last ~32k tokens of a conversation there (`zai-org-glm-5.2`: 240k or more, `qwen-3-8-27b`: 130k). The sync gives OpenCode those measured limits; `docs/PROTOCOL.md` §2d has the table.

Ten of them take images (`deepseek-v4-1-flash-free`, the Qwen 3.x chat and VL models, both Gemma models, `venice-uncensored-1-2`, `e2ee-qwen3-8-27b` and `e2ee-qwen3-vl-30b-a3b-p`): each one read a test picture correctly under its own name, so the sync marks them with image input and OpenCode lets you attach pictures. For the others Venice would answer an image with a different model, so they are marked text-only. Rerun `venice-web-sync` after updating if OpenCode says a model does not support images.

The list lives in [`src/lib/models.mjs`](src/lib/models.mjs), together with what each model was measured to read and whether it sees images: Venice's own catalogue claims far more (21 of 23 models read less than half of the context it lists), so a model is added only after it was measured (`docs/PROTOCOL.md` §2d).

**When Venice changes a model.** The proxy reads Venice's live catalogue with your session when it starts and every 6 hours. A model that starts to use credits or disappears from it is refused with a clear error instead of being sent, so a change on Venice's side never spends credits, even before a new release. A model that leaves the agent route's list moves to the classic route. Run `venice-web-sync` afterwards so OpenCode stops offering what was refused; `venice-web-doctor` shows what the catalogue changed and lists new free models that are not measured yet. If the catalogue cannot be read, the built-in list applies.

---

## Image generation and editing

The proxy also answers OpenAI's image routes with the free web image models:

```sh
# generate (default model z-image-turbo; size and n are optional)
curl -s 127.0.0.1:3456/v1/images/generations -H 'content-type: application/json' \
  -d '{"prompt":"a red bicycle against a blue wall","size":"1024x1024"}' \
  | python3 -c 'import sys,json,base64; open("out.png","wb").write(base64.b64decode(json.load(sys.stdin)["data"][0]["b64_json"]))'

# edit (multipart, like the OpenAI SDK sends it)
curl -s 127.0.0.1:3456/v1/images/edits -F image=@photo.png -F 'prompt=make the sky stormy'
```

| | models |
| --- | --- |
| generate | `z-image-turbo` (default), `chroma`, `wai-illu` (anime) |
| edit | `firered-image-edit` (default), `qwen-edit-uncensored` |

- The prompt is used as written; the answer's `revised_prompt` is what the model actually got.
- Sizes from 256 to 2048 per side are accepted. Each model rounds to its own resolution and keeps the aspect ratio (`1792x1024` comes back as 1344x768).
- `n` up to 4 runs that many generations in parallel. Only `chroma` gives a different picture each time; `z-image-turbo` and `wai-illu` return the same picture for the same prompt.
- Edits take PNG, JPEG, WebP or GIF as a file or a base64 data URL; image URLs are not downloaded. `mask` is not supported: describe the change in the prompt.
- `response_format: "url"` returns a `data:` URL, because the proxy stores nothing.
- OpenAI model names (`dall-e-3`, `gpt-image-1`) get the default model.

## Commands

| Command | What it does |
| --- | --- |
| `node src/proxy.mjs` | run the proxy in the foreground |
| `node src/login.mjs` | (re)read the browser cookie and store the session |
| `node src/login.mjs --browser brave` | pick a browser explicitly (brave, chrome, edge, chromium, firefox) |
| `node src/login.mjs --cookie "__client=…" --ua "Mozilla/5.0 …"` | manual mode for unsupported browsers (wallet sign-in: pass `__venice-auth.session-token=…` instead) |
| `node src/sync.mjs` | add/update the OpenCode provider, and the `venice-mcp` agent when OpenCode 2 is installed |
| `node src/sync.mjs --agent-only` | add only the `venice-mcp` agent, also when the sync does not find OpenCode 2 (the desktop app without the command line) |
| `node src/sync.mjs --default` | also set `model` and `small_model` |
| `node src/sync.mjs --base-url <url>` | point OpenCode at a proxy on another machine (kept on later syncs) |
| `node src/sync.mjs --remove` | remove the provider and the agent again (an agent you changed or made the default stays) |
| `node src/doctor.mjs` | diagnose node/session/proxy/config |
| `node src/update.mjs` | install the newest release and restart the service (from the install directory) |
| `node src/update.mjs --check` | only report whether a newer release exists |
| `npm test` | unit tests for the parser and translator |
| `node test/smoke.mjs` | end-to-end smoke test against a running proxy |
| `node scripts/smoke-mcp.mjs` | the same for MCP: OpenCode 2, a test server and a real model (from a checkout) |

`install.sh` also understands `--uninstall` (`--purge` deletes the stored session too).

---

## Configuration

All environment variables are optional; the defaults are what the installer uses.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VENICE_WEB_CONFIG_DIR` | `~/.config/opencode/venice-web` | session file and logs |
| `VENICE_WEB_SESSION` | `<config dir>/session.json` | session file path |
| `VENICE_WEB_PORT` | `3456` | proxy port |
| `VENICE_WEB_HOST` | `127.0.0.1` | proxy bind address |
| `VENICE_WEB_DEBUG` | off | write every raw model reply to `<config dir>/debug.log` |
| `VENICE_WEB_DUMP` | off | dump the last translated upstream request |
| `VENICE_WEB_TRANSPORT` | `auto` | client for the inference host: `auto` (curl when installed), `curl`, `fetch` |
| `VENICE_WEB_CHAT_ROUTE` | per model | forces one chat route for every model: `agent` or `classic`. Unset, `deepseek-v4-1-flash-free` (the free model Venice's agent runs) takes the agent route and every other model the classic route, the only one that really serves them (`docs/PROTOCOL.md` §2d) |
| `VENICE_WEB_CURL` | `curl` | curl binary to use |
| `VENICE_WEB_CURL_TLS_ARGS` | auto | extra TLS flags for curl, space separated; auto is `--tlsv1.3` for an OpenSSL build (Linux) and nothing otherwise, empty sends none |
| `VENICE_WEB_TIMEOUT` | `900000` | per-request upstream timeout (ms) |
| `VENICE_WEB_CF_RETRIES` | `2` | how often a request that Cloudflare answers with its challenge page is sent again |
| `VENICE_WEB_CF_RETRY_DELAY` | `750` | wait before the first of those retries (ms); it grows with each one |
| `VENICE_WEB_PROVIDER_ID` | `venice-web` | provider name `sync` writes into the OpenCode config |
| `VENICE_WEB_UPDATE` | `auto` | new releases, looked for once a day: `auto` installs one (installed service only) and restarts after a quiet minute, `notify` only reports it, `off` never looks |
| `VENICE_WEB_UPDATE_REPO` | this project on GitHub | where releases (`v<version>` tags) come from |
| `VENICE_WEB_JUDGE` | on | `0` turns off the judge that checks whether a turn may end |
| `VENICE_WEB_JUDGE_MODEL` | `deepseek-v4-1-flash-free` | model for the judge (empty: the request's own model) |
| `VENICE_WEB_JUDGE_TIMEOUT` | `45000` | judge timeout (ms); a late judge keeps the reply |
| `VENICE_WEB_MIDDLEFACE` | `0.1.1128` | `x-venice-middleface-version` header |
| `VENICE_WEB_CLERK_VERSION` | pinned | Clerk frontend API version query |
| `OPENCODE_CONFIG` | `~/.config/opencode/opencode.json` | config file `sync.mjs` patches |

---

## Security and privacy

- The session file (`~/.config/opencode/venice-web/session.json`, mode `600`) holds your Clerk cookie - treat it like a login token, keep it out of git.
- Only `clerk.venice.ai` and `outerface.venice.ai` are contacted (inference through the system `curl`; its headers go through a private `0600` file that is deleted as soon as curl has read it, so the token never appears in the process list); the proxy is bound to loopback by default. Anything that can reach it can use your Venice account, so do not expose the port publicly without thinking about it.
- No password is stored (unlike password-based proxies). Logging out of venice.ai in the browser invalidates the cookie; `/out` from the browser plus a fresh login fixes it.
- Requests leave your machine exactly as the web app would send them: same user agent, same headers, no extra telemetry.
- Once a day the proxy lists this project's release tags on GitHub (`git ls-remote`, nothing about you is sent; GitHub sees your IP address). The installed service then installs a newer release by itself (see [Updating](#updating)); that means it runs whatever is tagged as a release on this repository, checked only to be this project at the tag's version. If you prefer to review releases first, use `--no-auto-update` / `VENICE_WEB_UPDATE=notify`, or `off` to never contact GitHub.

---

## Limitations (read these)

- **Not the official API.** The web endpoints are undocumented and may change. `middleface` version headers are pinned to what the current web client sends.
- **Tool calls are emulated.** The web endpoint ignores OpenAI `tools`, so the model answers with a JSON envelope that the proxy turns into `tool_calls`. This is reliable in practice (see [docs/PROTOCOL.md](docs/PROTOCOL.md) for the measured technique) but it is a prompt contract, not a native feature: `tool_choice: required` is advisory, and with tools in the request the answer arrives buffered rather than token-by-token (reasoning still streams live).
- **Sampling controls on the classic route only.** `temperature`, `top_p` and `max_tokens` are applied for the models on the classic route; the agent route (both DeepSeek V4.1 Flash models and GLM 5.3 Flash) ignores them.
- **Short memory on most classic-route models.** The classic route reads only the end of a long conversation, about 32k tokens on most models, system prompt and tools included. The sync tells OpenCode the measured limit so it compacts in time; for long sessions pick `deepseek-v4-1-flash-free`, `zai-org-glm-5.2` or `qwen-3-8-27b`.
- **Classic route rewrites `^4[`.** Venice turns a caret, a number and a bracket in a model's output into `^1^[` there, which breaks regexes like `^4[0-9][0-9]$`. The proxy logs it but cannot undo it; the agent-route models are not affected.
- **Unlimited, not infinite.** Venice's fair-use and Cloudflare bot checks apply. A Cloudflare challenge surfaces as HTTP 401 with a "refresh the cookies" message.
- **Images: what is sent.** The images of your latest message go to the model as images, on every step of the work they start. Images from earlier messages stay in the history as `[image]` and are not sent again. Only pictures inside the request (data URLs, which is what OpenCode sends) are used, up to 10 per message; the proxy never downloads an image from a URL.
- **Web session, not API route.** Anything that needs the official API surface (embeddings, video, `/responses`) still has to use `api.venice.ai` with an API key. Both can coexist in OpenCode - the installer only *adds* a provider (and, for OpenCode 2, an agent).

### NUL bytes and `400 Invalid request parameters`

Reading a binary file with `grep -a`, `cat` or `tail` puts NUL bytes into a tool result, from there into the stored conversation, and from there into every later request. The web inference endpoint tolerates NUL bytes in most places but rejects them inside `systemPrompt` with `String must not contain null bytes`, which breaks that session for good.

The proxy handles this on its own, so `venice-web` needs no plugin:

* a request body with a raw control byte is repaired before parsing,
* every string in the outgoing payload is scrubbed (NUL becomes a space) and logged.

Installing `--with-nul-plugin` adds a small OpenCode plugin (`packaging/opencode-nul-sanitizer.ts`, copied to `~/.config/opencode/plugins/`) that does the same for **every other provider** you use from OpenCode. It is redundant for `venice-web` but the official Venice API has the same limit, so it is worth having if you switch providers per session. Use `/fix-nuls` style history cleanups as usual.

---

## Troubleshooting

Start with `node src/doctor.mjs`. The full list - Cloudflare challenges, expired sessions, "tools do not work", a turn with no output, port conflicts, service logs - is in [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

Common ones:

```sh
node src/login.mjs                       # everything auth related
node src/sync.mjs                        # provider missing from /models
tail -f ~/.config/opencode/venice-web/proxy.log   # see each request and tool call
launchctl kickstart -k gui/$(id -u)/ai.opencode.venice-web   # macOS: restart the service
systemctl --user restart ai.opencode.venice-web               # Linux
```

## Claude Code skill: orchestrate OpenCode workers

`skills/opencode-orchestrator/` is a [Claude Code](https://claude.com/claude-code) skill that turns Claude into the **orchestrator** of OpenCode workers. Claude plans and splits the work into small tasks, hands each one to an `opencode run` worker (for example a free `venice-web/*` model through this proxy), and then verifies every result itself (tests, type checks, diffs) before it reports. A worker's "DONE" is treated as a claim, not a fact.

Install it once for your user, then start a new Claude Code session:

```sh
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/opencode-orchestrator" ~/.claude/skills/opencode-orchestrator   # updates with git pull
# or copy it: cp -R skills/opencode-orchestrator ~/.claude/skills/
```

Use it from any git repository:

```
/opencode-orchestrator add input validation to the signup form and test it
```

Without a task it continues the backlog in `.orchestrator/STATUS.md` (or asks what to do). Claude asks for the worker model at the start of the session; set it yourself with `export ORCH_MODEL=venice-web/deepseek-v4-1-flash-free`.

What the scripts guard against (each of these cost hours in real sessions):

| Script | What it does |
| --- | --- |
| `preflight.sh` | checks that `opencode`, `perl`, `node` and `git` exist, that the installed `opencode run` accepts every flag the scripts use (an unknown flag makes it print its help and **exit 0 without running**), and that the model is listed |
| `oc-run.sh` | one worker run: stdin closed (an open stdin pipe makes `opencode run` hang before the model is called), hard time limit, `--dir <repo>`, JSON event log; prints the session id, the number of real tool calls, tool errors and the final text |
| `code.sh` | a coding task that must change a list of files; compares content hashes before and after and nudges the **same session** when a promised file did not change |
| `ask.sh` | a research task that must end with a report file; nudges the same session until the file exists |
| `gate.sh` | after every group: running workers, the repository's own checks (`.orchestrator/gate.local.sh`, else `npm test`), changed files, leftover `zz-*` temp files |

Per repository, two optional files live in `.orchestrator/`: `gate.local.sh` (what proves the work there: tests, type checks, build) and `STATUS.md` (state and backlog between sessions, from `templates/STATUS.md`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORCH_MODEL` | - (required) | worker model, `provider/model` |
| `ORCH_ROOT` | git top level | repository the workers run in |
| `ORCH_LIMIT` | `1500` | seconds per worker run before it is killed |
| `ORCH_RUNS` | `$TMPDIR/opencode-orchestrator/<repo>` | prompt files and JSON run logs |
| `ORCH_AUTO` | `0` | `1` passes `--auto` (approve everything not explicitly denied); off by default, so workers stay inside the repository |

The skill never commits or pushes, never reads credentials, and tells every worker the same. It needs `opencode`, `perl`, `node` and `git` on `PATH`.

---

## Related work

- [`despin/venice-ai-chat-proxy`](https://github.com/despin/venice-ai-chat-proxy) - password login, requires `wreq-js` for Chrome TLS fingerprints.
- [`weizsw/magpie-venice-web`](https://github.com/weizsw/magpie-venice-web) - the same idea as a Magpie plugin. Note that OpenCode v2 no longer loads the v1 plugin hook shape, so it does not drop into OpenCode unchanged.
- [`Parsa-Nasiri/venice-free-ai-chat`](https://github.com/Parsa-Nasiri/venice-free-ai-chat) - anonymous access with per-IP daily caps instead of an account session.

This project differs by: no runtime dependencies, cookie-only auth, an explicit tool-emulation protocol with reliability safeguards, and an OpenCode installer.

---

## License

[MIT](LICENSE). Not affiliated with Venice.ai.
