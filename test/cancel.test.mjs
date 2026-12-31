// A client that closes its connection (a cancelled chat) ends the work for it:
// the running Venice request is stopped and no retry, judge or fallback starts.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const AGENT = 'deepseek-v4-1-flash-free'
const dir = mkdtempSync(path.join(os.tmpdir(), 'venice-web-test-cancel-'))
const started = path.join(dir, 'started')

// Stands in for curl: notes the process of every chat request, sends the start
// of a reply and then goes on for good. A prompt with "fake: end" gets a whole
// reply, one with "fake: loop first" a tool call of Venice's own first, which the
// proxy answers with a retry.
writeFileSync(path.join(dir, 'curl'), `#!/bin/sh
[ "$1" = --version ] && { echo "curl 8.7.1 (fake) LibreSSL"; exit 0; }
for url; do :; done
body=$(cat)
printf 'HTTP/1.1 200 OK\\r\\ncontent-type: application/json\\r\\n\\r\\n'
case "$url" in */client_attestation/mint) printf '{"token":"x"}'; exit 0;; esac
echo $$ >> '${started}'
event() { printf 'data: %s\\n\\n' "$1"; }
case "$body" in *"fake: loop first"*)
  if mkdir '${path.join(dir, 'looped')}' 2>/dev/null; then
    event '{"type":"veniceai:tool_call_generation.in_progress","detected_tools":[{"name":"ls"}]}'
    exec sleep 30
  fi;;
esac
event '{"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}'
event '{"type":"response.output_text.delta","output_index":0,"delta":"Hello"}'
case "$body" in *"fake: end"*) event '{"type":"response.completed"}'; exit 0;; esac
exec sleep 30
`)
chmodSync(path.join(dir, 'curl'), 0o755)
writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ authType: 'venice-auth', userAgent: 'UA', veniceAuth: 'tok', uid: 'u', email: '' }))
// TMPDIR: curl.test.mjs, which may run at the same time, looks for header files left in the shared one
Object.assign(process.env, { TMPDIR: dir, VENICE_WEB_CURL: path.join(dir, 'curl'), VENICE_WEB_SESSION: path.join(dir, 'session.json') })
const { createServer, openaiChunks } = await import('../src/lib/server.mjs')
const { toVeniceRequest } = await import('../src/lib/emulate.mjs')

const server = createHttpServer(createServer())
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
after(() => {
  // what a failed test left running would keep this process alive
  for (const pid of requests()) if (running(pid)) process.kill(pid)
  server.closeAllConnections()
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

const requests = () => (existsSync(started) ? readFileSync(started, 'utf8').trim().split('\n').map(Number) : [])
const running = (pid) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
const until = async (condition, what) => {
  for (let i = 0; i < 100; i++, await sleep(50)) if (condition()) return
  assert.fail(`${what} did not happen within 5 seconds`)
}
const chat = (content, stream, signal, extra = {}) =>
  fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    body: JSON.stringify({ model: AGENT, stream, messages: [{ role: 'user', content }], ...extra }),
    signal,
  })

const tools = [{ type: 'function', function: { name: 'ls', parameters: { type: 'object', properties: {} } } }]
for (const [name, count, ...request] of [
  ['streamed', 1, 'go on for good', true],
  ['not streamed', 1, 'go on for good', false],
  ['during a retry', 2, 'fake: loop first', true, { tools }],
]) {
  test(`cancelling a chat stops the Venice request (${name})`, { timeout: 20_000 }, async (t) => {
    const logged = t.mock.method(console, 'log', () => {}).mock
    const warned = t.mock.method(console, 'warn', () => {}).mock
    const before = requests().length
    const client = new AbortController()
    const [content, stream, extra] = request
    const reply = chat(content, stream, client.signal, extra).then((response) => response.text())
    await until(() => requests().length === before + count, 'the Venice request')
    const pid = requests().at(-1)
    await sleep(200)
    assert.equal(running(pid), true)
    client.abort()
    await assert.rejects(reply, /abort/i)
    await until(() => !running(pid), 'the end of the Venice request')
    assert.equal(requests().length, before + count)
    // a cancelled chat is not an error
    assert.match(logged.calls.at(-1).arguments.join(' '), /the client closed the connection, stopped/)
    assert.equal(warned.callCount(), 0)
  })
}

test('a chat that nobody cancels is answered to the end', { timeout: 20_000 }, async () => {
  const text = await (await chat('fake: end', true)).text()
  assert.match(text, /"content":"Hello"/)
  assert.match(text, /data: \[DONE\]\n\n$/)
  assert.equal((await (await chat('fake: end', false)).json()).choices[0].message.content, 'Hello')
})

// ---- where in a tool turn the client leaves ----

const agentReply = (...events) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
const says = (text) =>
  agentReply(
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
    { type: 'response.output_text.delta', output_index: 0, delta: text },
    { type: 'response.completed' },
  )
const loops = () => agentReply({ type: 'veniceai:tool_call_generation.in_progress', detected_tools: [{ name: 'ls' }] })
const afterATool = {
  model: AGENT,
  messages: [
    { role: 'user', content: 'list the files' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'a.txt' },
  ],
  tools,
}

/** Runs one tool turn; the client leaves during the Venice request number `leaveAt` that follows `first`. */
async function leaveDuring(leaveAt, first, next = loops) {
  const client = new AbortController()
  let sent = 0
  const send = async (request, mapping, signal) => {
    if (++sent < leaveAt) return next()
    client.abort()
    signal.throwIfAborted()
  }
  const mapping = { ...toVeniceRequest(afterATool), route: 'agent' }
  const chunks = openaiChunks(afterATool, mapping, first.body, client.signal, { send })
  const parts = []
  await assert.rejects(async () => {
    for await (const part of chunks) parts.push(part)
  }, { name: 'AbortError' })
  assert.equal(sent, leaveAt)
  assert.equal(parts.length, 1)
}

test('a client that leaves while the judge looks at the answer ends the turn', () =>
  leaveDuring(1, says('{"content":"There is one file.","status":"done","tool_calls":[]}')))

test('a client that leaves during a retry gets no further attempt', () => leaveDuring(1, loops()))

test('a client that leaves during the classic-route fallback ends the turn', () => leaveDuring(3, loops()))
