// Large tool lists: which definitions go into the prompt, and how the model
// gets the others (`mcp_describe`). The upstream is faked, nothing is sent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openaiChunks } from '../src/lib/server.mjs'
import { LOOKUP_GAVE_UP, countTokens, isRateLimit, promptTokens, toVeniceRequest } from '../src/lib/emulate.mjs'

const READS_32K = 'qwen3-5-35b-a3b'
const READS_240K = 'deepseek-v4-1-flash-free'

const tool = (name, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description: `Use ${name}`, parameters: { type: 'object', properties, required } },
})
const SHELL = tool('shell', { command: { type: 'string' } }, ['command'])
/** MCP tools `docs_find-0`, `docs_find-1`, ... with a definition of about 900 characters each. */
const docs = (count) =>
  Array.from({ length: count }, (_, i) => tool(`docs_find-${i}`, { key: { type: 'string', description: `schema-${i}: ${'x'.repeat(750)}` } }, ['key']))

const request = (extra = {}) => ({ model: READS_32K, messages: [{ role: 'user', content: 'Look up the code' }], tools: [SHELL, ...docs(32)], ...extra })
const calledBefore = (...names) => names.map((name, i) => ({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name, arguments: '{}' } }] }))

// one reply of each Venice route, holding a text
const upstream = {
  classic: (text) => `${JSON.stringify({ kind: 'content', content: text })}\n`,
  agent: (text) =>
    [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: text },
      { type: 'response.completed' },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(''),
}
const calling = (...tool_calls) => ({ content: '', status: 'continue', tool_calls })
const describe = (...names) => ({ name: 'mcp_describe', arguments: { names } })
const find = (i, args = { key: 'test' }) => ({ name: `docs_find-${i}`, arguments: args })
const ls = { name: 'shell', arguments: { command: 'ls' } }

/**
 * Answers one client request with canned replies: the first to the request
 * itself, the next ones to whatever the proxy sends after it (the last one
 * repeats). A number is an HTTP status Venice refuses with.
 */
async function answer(body, replies, route = 'classic') {
  const mapping = { ...toVeniceRequest(body), route }
  const sent = []
  const reply = (envelope) => new Response(upstream[route](JSON.stringify(envelope))).body
  const send = async (next) => {
    sent.push(next)
    const envelope = replies[Math.min(sent.length, replies.length - 1)]
    return typeof envelope === 'number' ? new Response('', { status: envelope }) : { ok: true, body: reply(envelope) }
  }
  const chunks = []
  for await (const part of openaiChunks(body, mapping, reply(replies[0]), null, { send })) chunks.push(part)
  const deltas = chunks.map((part) => part.choices[0].delta)
  return {
    mapping,
    sent,
    reminders: sent.map((next) => next.messages.at(-1).content.at(-1).text),
    calls: deltas.flatMap((delta) => delta.tool_calls ?? []).map((call) => ({ name: call.function.name, arguments: JSON.parse(call.function.arguments) })),
    content: deltas.map((delta) => delta.content ?? '').join(''),
    finish: chunks.at(-1).choices[0].finish_reason,
    usage: chunks.at(-1).usage,
    client: JSON.stringify(chunks),
  }
}

// ------------------------------------------------------- what the prompt holds

test('MCP definitions are left out only when the list is large for what the model reads', () => {
  const small = toVeniceRequest(request())
  const prompt = small.request.systemPrompt.instructions
  assert.equal(small.deferred.size, 32)
  assert.doesNotMatch(prompt, /schema-\d/)
  assert.match(prompt, /\["docs_find-31","Use docs_find-31"\]/)
  assert.match(prompt, /"name":"shell".*"required":\["command"\]/)
  assert.ok(small.toolTokens < 1000, String(small.toolTokens))
  // the client's own names only: the proxy's tool is not one of them
  assert.equal(small.toolNames.has('mcp_describe'), false)

  const large = toVeniceRequest(request({ model: READS_240K }))
  assert.equal(large.deferred, undefined)
  assert.match(large.request.systemPrompt.instructions, /schema-31:/)
  // the same model, moved to a route that reads less of a prompt
  assert.equal(toVeniceRequest(request({ model: READS_240K }), { window: 34000 }).deferred.size, 32)
})

test('a few small MCP tools stay in the prompt next to large tools of the client', () => {
  const core = Array.from({ length: 6 }, (_, i) => tool(`core${i}`, { a: { type: 'string', description: 'x'.repeat(5000) } }))
  const mapping = toVeniceRequest(request({ tools: [...core, tool('docs_a'), tool('docs_b')] }))
  assert.equal(mapping.deferred, undefined)
  assert.ok(mapping.toolTokens > 32000 / 5)
})

test('recent, demanded and core tools keep their definitions', () => {
  const messages = [...calledBefore('docs_find-1', 'docs_find-2', 'docs_find-3', 'docs_find-2', 'gone_tool', 'docs_find-4'), { role: 'user', content: 'go on' }]
  const tools = [...request().tools, tool('read_file', { path: { type: 'string', description: 'core-schema' } })]
  const { deferred, request: sent } = toVeniceRequest(request({ messages, tools, tool_choice: { type: 'function', function: { name: 'docs_find-9' } } }))
  for (const i of [2, 3, 4, 9]) assert.match(sent.systemPrompt.instructions, new RegExp(`schema-${i}:`))
  // the fourth most recent one is left out again
  assert.equal(deferred.has('docs_find-1'), true)
  assert.equal(deferred.size, 32 - 4)
  assert.match(sent.systemPrompt.instructions, /core-schema/)
})

test('a client with its own mcp_describe keeps it, and nothing is left out', () => {
  const mapping = toVeniceRequest(request({ tools: [...request().tools, tool('mcp_describe')] }))
  assert.equal(mapping.deferred, undefined)
  assert.equal(mapping.toolNames.has('mcp_describe'), true)
})

// ------------------------------------------------------- handing definitions out

for (const route of ['agent', 'classic']) {
  test(`definitions are handed out inside the request, and nothing of the batch runs before (${route} route)`, async () => {
    const body = request()
    const { mapping, sent, reminders, calls, finish, usage, client } = await answer(body, [calling(describe('docs_find-5'), ls), calling(find(5, {})), calling(find(5))], route)
    assert.equal(sent.length, 2)
    // the retry for the missing argument still carries the definition
    for (const next of sent) {
      assert.match(JSON.stringify(next.messages), /schema-5:/)
      assert.doesNotMatch(JSON.stringify(next.messages), /schema-6:/)
    }
    assert.match(reminders[1], /missing required argument "key"/)
    assert.deepEqual(calls, [find(5)])
    assert.equal(finish, 'tool_calls')
    assert.doesNotMatch(client, /mcp_describe|schema-5:/)
    const handedOut = countTokens(reminders[0].replace('(act reminder) ', ''))
    assert.equal(usage.prompt_tokens, promptTokens(body.messages) + mapping.toolTokens + handedOut)
  })
}

test('a call to a tool the model has not seen gets the definition first', async () => {
  const { sent, reminders, calls } = await answer(request(), [calling(find(5, { guess: 1 })), calling(find(5))])
  assert.equal(sent.length, 1)
  assert.match(reminders[0], /schema-5:/)
  assert.deepEqual(calls, [find(5)])
})

test('any number of definitions can be asked for at once, in any shape', async () => {
  const six = await answer(request(), [calling(describe(...[0, 1, 2, 3, 4, 5].map((i) => `docs_find-${i}`))), calling(find(0), find(5))])
  assert.equal(six.sent.length, 1)
  for (let i = 0; i < 6; i++) assert.match(six.reminders[0], new RegExp(`schema-${i}:`))
  assert.deepEqual(six.calls, [find(0), find(5)])
  for (const args of [{ names: 'docs_find-5' }, { name: 'docs_find-5' }, 'docs_find-5']) {
    const { reminders } = await answer(request(), [calling({ name: 'mcp_describe', arguments: args }), calling(find(5))])
    assert.match(reminders[0], /schema-5:/, JSON.stringify(args))
  }
})

// ------------------------------------------------------- when there is nothing to hand out

test('an invalid call of a real tool reaches the client, with a large tool list as with a small one', async () => {
  for (const tools of [[SHELL], request().tools]) {
    const { sent, calls, finish } = await answer(request({ tools }), [calling({ name: 'shell', arguments: {} })])
    assert.equal(sent.length, 2)
    assert.deepEqual(calls, [{ name: 'shell', arguments: {} }])
    assert.equal(finish, 'tool_calls')
  }
})

test('a lookup that brings nothing is explained to the model and never reaches the client', async () => {
  const unknown = await answer(request(), [calling(describe('unlisted'))])
  assert.equal(unknown.sent.length, 2)
  assert.match(unknown.reminders[0], /mcp_describe: there is no tool named "unlisted"/)
  assert.doesNotMatch(unknown.reminders[0], /no tool named "mcp_describe"|schema-/)

  const again = await answer(request(), [calling(describe('docs_find-5'))])
  assert.equal(again.sent.length, 3)
  assert.match(again.reminders[1], /you already have those definitions/)

  const nameless = await answer(request(), [calling({ name: 'mcp_describe', arguments: {} })])
  assert.match(nameless.reminders[0], /exact tool names in "names"/)

  for (const { calls, content, finish, client } of [unknown, again, nameless]) {
    assert.deepEqual(calls, [])
    assert.equal(content, LOOKUP_GAVE_UP)
    assert.equal(finish, 'stop')
    assert.doesNotMatch(client, /mcp_describe/)
  }
  // it goes into the history, where the model would copy a claim that its tools are broken
  assert.doesNotMatch(LOOKUP_GAVE_UP, /not found|down|broken|unavailable/i)
})

test('a real call next to a lookup that brings nothing runs at once', async () => {
  const { sent, calls } = await answer(request(), [calling(describe('unlisted'), ls)])
  assert.equal(sent.length, 0)
  assert.deepEqual(calls, [ls])
})

test('a third round of lookups ends in a reminder, not in an error', async () => {
  const { sent, reminders, calls } = await answer(request(), [calling(describe('docs_find-1')), calling(describe('docs_find-2')), calling(describe('docs_find-3')), calling(find(1))])
  assert.equal(sent.length, 3)
  assert.match(reminders[2], /no more definitions can be loaded now/)
  assert.match(JSON.stringify(sent[2].messages), /schema-1:.*schema-2:/)
  assert.deepEqual(calls, [find(1)])
})

test('an answer given after a refused lookup is kept', async () => {
  const question = { content: 'Which directory do you mean?', status: 'ask', tool_calls: [] }
  const looking = { content: 'Let me look at the tool first.', status: 'continue', tool_calls: [describe('unlisted')] }
  const { content, finish } = await answer(request(), [looking, question])
  assert.equal(content, question.content)
  assert.equal(finish, 'stop')
})

test('definitions that no longer fit the classic route are refused without failing the turn', async () => {
  const messages = [{ role: 'user', content: 'word '.repeat(25_000) }]
  const { sent, reminders, calls } = await answer(request({ messages }), [calling(describe('docs_find-5')), calling(find(5))])
  assert.equal(sent.length, 1)
  assert.match(reminders[0], /do not fit in what is left of the context/)
  assert.deepEqual(calls, [find(5)])
})

test('a rate limit on the way to the definitions is reported as one', async () => {
  await assert.rejects(answer(request(), [calling(describe('docs_find-5')), 429]), (error) => isRateLimit(error.message))
})

test('the log shows the arguments of the calls that go to the client', async (t) => {
  const lines = []
  t.mock.method(console, 'log', (...parts) => lines.push(parts.join(' ')))
  await answer(request(), [calling(ls)])
  assert.ok(lines.some((line) => line.endsWith('<- tools: shell({"command":"ls"})')), lines.join('\n'))
})
