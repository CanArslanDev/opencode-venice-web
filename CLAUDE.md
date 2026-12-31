# CLAUDE.md

Project notes for agents (and humans) working in this repository.

## What this is

A dependency-free Node proxy that turns a venice.ai **web** session into a local OpenAI-compatible endpoint, so OpenCode can use the unlimited web models instead of the metered API. `docs/PROTOCOL.md` documents the reverse-engineered upstream; read it before touching `src/lib/venice.mjs` or `src/lib/emulate.mjs`.

## Layout

```
install.sh                    installer (macOS launchd + Linux systemd), --uninstall/--purge
src/proxy.mjs                 HTTP server entry point
src/login.mjs                 browser-cookie login CLI
src/sync.mjs                  writes the OpenCode provider into opencode.json
src/doctor.mjs                diagnostics
src/lib/config.mjs            paths, endpoints, tunables (all env-overridable)
src/lib/models.mjs            free web model catalogue, per-model chat route and measured prompt windows
src/lib/catalogue.mjs         Venice's live catalogue: refuses models that became paid or left, moves agent models it dropped
src/lib/venice.mjs            session file, Clerk JWT (wallet cookie fallback), attestation, upstream fetch
src/lib/curl.mjs              curl transport for the inference host (Cloudflare blocks Node's fetch there)
src/lib/classic.mjs           classic chat route (every model the agent route does not run): request conversion, line-JSON stream reader (pure)
src/lib/imagegen.mjs          image generation/editing: agent instructions, image event reader (pure)
src/lib/emulate.mjs           tool-call emulation: prompt, envelope parser, SSE reader, translation, retry heuristics
src/lib/server.mjs            routing + live chunk translation (reasoning, keepalive) + retry logic
src/lib/opencode.mjs          OpenCode 2: the `venice-mcp` agent that `sync` writes, and whether OpenCode 2 is installed
src/lib/cookies.mjs           browser cookie reading: Chromium decryption (macOS Keychain / Linux secret-tool), plain Firefox cookies
src/lib/update.mjs            update: newest release tag, candidate checks (project, version, loads), file copy or checkout fast-forward, service restart; daily release watch, automatic install, idle gate
src/update.mjs                update CLI (--check, --no-restart)
src/lib/lenient-json.mjs      structural JSON reader for broken envelopes (pure)
src/lib/sanitize.mjs          NUL byte scrubbing + lenient JSON control character repair
src/lib/log.mjs               request log, warnings, debug.log writer
test/emulate.test.mjs         unit tests (node --test)
test/lenient-json.test.mjs    unit tests for the structural JSON reader
test/sanitize.test.mjs        NUL scrubbing and control character repair
test/fixtures/real-replies.mjs  real broken model replies (anonymised); every shape must keep parsing
test/curl.test.mjs            curl transport: helpers, TLS flags, and real curl against a local HTTPS server
test/imagegen.test.mjs        image generation/editing: validation, instructions, event reader
test/classic.test.mjs         classic route: request conversion, stream reader, served-model and compaction detection
test/sync.test.mjs            sync: which proxy address is written or kept, the `venice-mcp` agent per OpenCode version (runs the script on a temp config with a fake `opencode`)
test/catalogue.test.mjs       live catalogue: parsing, refusals, route moves, /v1/models, sync against a fake proxy
test/cookies.test.mjs         Firefox profile discovery and cookie reading on a temp HOME
test/update.test.mjs          update: release tag choice, candidate checks, git checkouts (moved, refused, never by the daily check), install into a temp dir
test/tokens.test.mjs          prompt token estimate: images by pixel size, never base64 as text
test/images.test.mjs          image input: data URLs, which images are sent, placement, multipart encoding
test/server-loop.test.mjs     Venice tool-loop detection in collectStream (fake SSE)
test/tool-lookup.test.mjs     long tool lists: which definitions are left out, when they are handed out, what reaches the client (fake upstream)
test/session-file.test.mjs    a login while the proxy runs: used at once, never written over (fake Clerk)
test/cancel.test.mjs          a client that leaves: the Venice request stops, nothing follows it (fake curl, local HTTP server)
test/request-errors.test.mjs  400s for malformed requests and unreadable images, tool_choice enforcement (incl. a local HTTP server)
test/smoke.mjs                end-to-end check against a running proxy
scripts/stress/               multilingual OpenCode stress tasks with their own verification (not in npm test)
scripts/smoke-mcp.mjs         live MCP check: OpenCode 2, a private MCP server, a real model (not in npm test)
docs/PROTOCOL.md              upstream protocol + why tools are emulated + measurements
docs/TROUBLESHOOTING.md       user-facing problem solving
skills/opencode-orchestrator/ Claude Code skill: Claude orchestrates `opencode run` workers (generic, no machine-specific data)
packaging/                    launchd plist / systemd unit templates (__NODE__ __PROXY__ __LOG__)
```

## Commands

```sh
npm test                       # unit tests, no network
node test/smoke.mjs            # needs a running, signed-in proxy
node src/login.mjs             # refresh cookies (browser must be signed in)
node src/update.mjs --check    # is there a newer release tag? (run from the install dir)
VENICE_WEB_PORT=4000 node src/proxy.mjs
VENICE_WEB_DEBUG=1 node src/proxy.mjs   # writes debug.log with raw model replies
VENICE_WEB_DUMP=/tmp/req.json node src/proxy.mjs
```

## Invariants

1. **Zero runtime dependencies.** `node_modules` must stay empty; `package.json` has no `dependencies`. The system `curl` binary is the transport for the inference host; that is a system tool, not a package. No headless browser.
2. **Only two hosts** may be contacted through `veneziaFetch`: `clerk.venice.ai` and `outerface.venice.ai` (`assertDestination`). The one exception is `fetchWalletIdentity()`, which reads `venice.ai/api/auth/session` directly — login runs before a session file exists. Outside `veneziaFetch`, the release watch (`src/lib/update.mjs`) runs `git ls-remote`/`git clone`/`git fetch` against `updateRepo` on GitHub; nothing else leaves the machine.
3. **Only the session cookie(s)** (`__client`, or `__venice-auth.session-token` for wallet sign-in) are sent upstream, never `cf_clearance`.
4. **English** everywhere in code, logs, docs, commit messages.
5. **Node 22+**, ESM, no build step, no TypeScript.
6. Session file stays mode `600`; never commit it.
7. `src/lib/emulate.mjs` stays pure (no I/O) so it is unit-testable.

## Gotchas that cost real debugging time

* OpenCode v2 plugins must `export default { id, setup|effect }` - the v1 "function returning hooks" shape (as used by `magpie-venice-web`) is **not** loaded. Hence this is a proxy, not a plugin.
* The web endpoint ignores OpenAI `tools`; `clientTools` exists (`{name, description, inputSchema}`) but the model prefers Venice's own server tools. Tool calling is therefore emulated through a JSON envelope. Details and measured trade-offs: `docs/PROTOCOL.md` §4.
* OpenCode's Code Mode system prompt says "the tools listed below cannot be called directly" - models read this as "tools are broken" and stop calling them. The proxy therefore filters `execute`/`search` out of the advertised tools and states plainly that the tools *are* called directly.
* OpenCode 2 puts **MCP tools behind `execute`** too, so with that filter a Venice model never sees them. `sync` writes a `venice-mcp` agent that denies `execute` (`src/lib/opencode.mjs`). Write it only in OpenCode 1's shape (`agent`/`permission`): both versions read the same `opencode.json`, OpenCode 2 converts that shape, and OpenCode 1 does not start at all with OpenCode 2's `permissions` list in the file.
* A tool list longer than a fifth of the model's window is shortened to names for MCP tools, and the model can fetch definitions with `mcp_describe`, a tool that exists only between the model and the proxy. Most models do not, they **guess**. So a call runs only when the model has the definition in front of it: `takeLookups()` also takes out every other call to a tool of the shortened list, and the definition is handed out first. Do not let a guess through because its argument names fit: `amount: 5` for a tool that counts in cents fits too (12 of 32 first calls right, 64 of 64 with the definition). When asking again fails or brings nothing better, `read()` in `openaiChunks()` goes on with the other calls it held back, and the reply names the one that is missing. `docs/PROTOCOL.md` §4.
* Models imitate their own history: if an assistant turn is plain text, the next turn is plain text too. Assistant history is re-serialised into envelope form for that reason.
* Models emit **several** envelopes per message, or prose plus an envelope. `JSON.parse` of the whole text loses the calls - `extractEnvelopes()` exists for this.
* The format reminder appended as the *last user message* is the single biggest reliability lever (`1/4 → 4/4` in testing). A system reminder in the same place is much weaker.
* `response.output_text.delta` carries reasoning too; distinguish via `item.type` of the `output_index`.
* The model also emits *invalid* JSON: raw file content after `"arguments":` with literal line breaks, trailing commas, arguments as a bare string. `parseLoose()` / `repairArguments()` / `salvageCalls()` handle it; keep the repair ladder when touching `extractEnvelopes()`, and keep `test/emulate.test.mjs`'s real capture fixture passing.
* The model also *stops mid-task*: it writes what it is about to do with `tool_calls:[]` after a tool result and the session looks finished. **Never detect this by matching words** (an earlier Turkish/English word list caught 0 of 13 real stops and cannot work in other languages). The envelope's `status` (`continue`/`done`/`ask`) and the judge (`buildJudgeRequest()` / `parseJudgeVerdict()` in emulate.mjs, `askJudge()` in server.mjs) decide; reminders still go as a **user** message (system prompt reminders are ~4x weaker). Re-serialised history must keep its `status`, or the model stops writing it. The judge also catches finished work reported without its result (`missing_result`); that retry is allowed to replace the first answer (`replaceAnswer`), every other retry is not. Measurements: `docs/PROTOCOL.md` §4.7.
* Broken envelopes are repaired by structure (`readLenient()`), never by guessing at the text; calls are checked against the tool's JSON schema (`inspectCalls()`) and sent back to the model when they cannot run. Add every new broken shape to `test/fixtures/real-replies.mjs`.
* The model sometimes answers `{"content":"","tool_calls":[]}`. That becomes an assistant turn with **no parts**, `finish: stop`, no error: the client shows nothing and the session looks frozen. `isEmptyAnswer()` / `shouldRetry()` / `preferAnswer()` / `applyFallback()` in `src/lib/emulate.mjs` exist for exactly this; never forward empty content.
* NUL bytes in the payload make Venice answer `400 String must not contain null bytes` (only when they land in `systemPrompt`, but that is enough to kill a session). `src/lib/sanitize.mjs` scrubs them; do not remove that step, and keep the body-repair before `JSON.parse` (JSON forbids raw control characters in strings).
* **Automatic updates never restart the service through launchctl/systemctl from inside the proxy**: `launchctl bootout` there kills the caller before its `bootstrap` runs and the service stays down. The proxy installs in a child process (`installInBackground()`), waits for a quiet minute across all sessions (`idleGate()`, health checks excluded), then exits; launchd `KeepAlive` / systemd `Restart=always` start the new code. It only does this as the installed service (`runningAsService()`: `VENICE_WEB_SERVICE=1` from the templates, or launchd's `XPC_SERVICE_NAME` / the unit's cgroup for older installs), and `checkLoads()` imports a candidate's server module in a separate process before anything is copied.
* The session file is not the proxy's alone: `login.mjs` replaces it while the proxy runs. Get the session from `loadSession()` once per upstream request (it looks at the file) and pass it to every call of that request: a second call may return another login, and the chat then goes out with the cookie of one account and the token of the other. `saveSession()` never writes over a login.
* To notice that a client left, listen for `close` on the **response**. `aborted` on the request never fires once the body was read, and `close` on the request fires right after the body was read, on every request. An error under an aborted `signal` has to leave `openaiChunks()`; a `catch` that goes on would start the next attempt for nobody.
* Clerk rotates `__client` on use - always read `set-cookie` and persist. Wallet sign-in has no Clerk session at all (Clerk answers `sessions: []` with `__client_uat` `0`); its credential is `__venice-auth.session-token`, sent cookie-only with **no** `Authorization` header (any Bearer is read as a Clerk JWT and answered `401 "Expired Clerk session"`). Details and measurements: `docs/PROTOCOL.md` §1.
* `/agents/ad-hoc` runs **Venice's own agent loop** inside one response. A native tool call (instead of the envelope) makes Venice answer "Tool not found" and re-run the model, up to 10 times, invisibly; the model then claims its tools are broken and stops without a result. The thinking mode is what triggers it (reasoning on: about half the requests from the 4th-5th tool batch; off: 0 of 59). `collectStream()` stops at the first `in_progress` that names a tool (every attempt, the last one too), retries with `NATIVE_CALL_REMINDER` and `reasoningMode: 'disabled'` (`retryRequest()`), discards any reply written after a hidden step that has no valid tool call (`writtenAfterNativeCall()`), and, when every attempt looped, gives the classic route one last try (`shouldTryClassicRoute()`: only while the prompt fits the model's measured `classicWindow`, since that route silently drops the start of a longer one) before ending the turn with `NATIVE_LOOP_GAVE_UP`. That text goes into the history, so it must never say the tools are broken. `docs/PROTOCOL.md` §4.7.
* Images travel as **bytes in the request**, multipart (`request` + `media.<id>`), with an `input_image` part naming the id; nothing is uploaded and no id has to exist upstream. The image parts must sit in the **last** user message (`withImagesLast()`): earlier, the model calls Venice's `view_media` into the envelope and never sees the picture (0/5 vs 5/5). Only the latest user message's images are sent. `docs/PROTOCOL.md` §2b.
* Image generation goes through Venice's own agent (`/agents/venice?paidImagesMode=block`), which rewrites prompts and picks models unless told exactly what to call (`generationInstruction()`). Several requests in one tool call come back identical, so `n` is `n` parallel calls. The agent only runs `z-image-turbo`, `chroma` and `wai-illu` of the free image models; it swaps the others silently, so a model goes into `IMAGE_MODELS` only after a run shows `requests[].model_id` matching. `docs/PROTOCOL.md` §5b.
* Cloudflare blocks Node's own HTTP client on `outerface.venice.ai/api/inference/*` (403 "Attention Required!" HTML). The system curl gets through, but only over HTTP/1.1, with the user agent passed via `-A` (header order matters) and **without** `accept: text/event-stream`. `src/lib/curl.mjs` encodes all three; read `docs/PROTOCOL.md` §1 before changing any of them.
* On Linux the same rule also rejects the stock **OpenSSL** ClientHello (Ubuntu curl: 0/5), while `--tlsv1.3` passes (10/10); macOS curl passes as is and rejects `--tlsv1.3`. `tlsArgsFor()` picks the flag from `curl --version`. Headers go through a `0600` temp file (`writeHeaderFile()`), never `/dev/fd/3`: Node's extra stdio pipes are sockets and Linux cannot reopen them by path (curl exit 26). `test/curl.test.mjs` runs real curl against a local HTTPS server to keep this covered on CI's Ubuntu.

## Changing the model catalogue

`src/lib/models.mjs` is curated to `usesCredits: false` web models only (`GET /api/app/models`). The agent route runs only the models in `GET /api/v2/agents/configuration_options` and answers every other id with DeepSeek, so a model gets `route: 'agent'` only when the stream's `model_id` matches; everything else goes to the classic route and needs a measured `window` (marker prompt, `docs/PROTOCOL.md` §2d), because that route drops the start of a long prompt silently. `vision: true` needs the image answered under the model's own id: for a text-only model the classic route answers with `qwen3-5-35b-a3b` instead. After editing, rerun `node src/sync.mjs` so the OpenCode config picks up the new list. The live catalogue (`src/lib/catalogue.mjs`) only removes at runtime: a model that became paid or left is refused, an agent model it dropped goes to the classic route; it never adds a model, so a new free model still needs measuring and an entry here (`unmeasured` in `/health` and `doctor` names candidates).

## Version pins

`middlefaceVersion` and `clerkVersion` are pinned in `src/lib/config.mjs` to what the current web client sends, and are env-overridable. A sudden run of `400 Invalid request body` normally means Venice changed the schema: capture the real web-app traffic, update the pin, and update `docs/PROTOCOL.md`.

## Testing checklist before a release

1. `npm test`
2. `node src/login.mjs` then `node test/smoke.mjs`
3. `VENICE_WEB_PORT=3457 node src/proxy.mjs` and `node scripts/stress/run.mjs --base-url http://127.0.0.1:3457/v1` (runs real OpenCode sessions with auto-approved permissions in temp dirs)
4. One real OpenCode session: list a directory, read a file, edit it, run a command. With OpenCode 2 on `PATH` also `node scripts/smoke-mcp.mjs` and `node scripts/smoke-mcp.mjs qwen3-5-35b-a3b` (whole list, shortened list).
5. Re-run the failing-session scenario from `docs/PROTOCOL.md` §4 (prose-only model first turn) to confirm the retry still rescues it.
6. `./install.sh` on a clean `$HOME` (or `$VENICE_WEB_INSTALL_DIR`) to confirm install/uninstall.
