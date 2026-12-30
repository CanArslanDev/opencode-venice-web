// Large tool lists: which definitions go into the prompt, and how the model
// gets the others (`mcp_describe`). The upstream is faked, nothing is sent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openaiChunks } from '../src/lib/server.mjs'
import { classicPromptTokens, toClassicRequest } from '../src/lib/classic.mjs'
import { JUDGE_PROMPT, LOOKUP_GAVE_UP, countTokens, isRateLimit, notCalledNote, promptTokens, toVeniceRequest } from '../src/lib/emulate.mjs'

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
const promptSize = (upstreamRequest) => classicPromptTokens(toClassicRequest(upstreamRequest))
/** The same request with a conversation that brings its prompt to `tokens` on the classic route. */
const filled = (tokens, extra) => {
  const body = request({ messages: [{ role: 'user', content: '' }], ...extra })
  const room = tokens - promptSize(toVeniceRequest(body).request)
  return { ...body, messages: [{ role: 'user', content: 'x'.repeat(room * 4) }] }
}
const calledBefore = (...names) => names.map((name, i) => ({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name, arguments: '{}' } }] }))

// one reply of each Venice route, holding a text; `end` replaces the event that ends an agent stream
const events = (...list) => list.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
const upstream = {
  classic: (text) => `${JSON.stringify({ kind: 'content', content: text })}\n`,
  agent: (text, ...end) =>
    events(
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: text },
      ...(end.length ? end : [{ type: 'response.completed' }]).filter(Boolean),
    ),
}
// agent streams that go wrong
const cutOff = (envelope) => ({ stream: upstream.agent(JSON.stringify(envelope), null) })
const failing = { stream: upstream.agent('', { type: 'error', message: 'Venice generation failed' }) }
const nativeLoop = { stream: events({ type: 'veniceai:tool_call_generation.in_progress', detected_tools: [{ name: 'shell' }] }) }
const calling = (...tool_calls) => ({ content: '', status: 'continue', tool_calls })
const describe = (...names) => ({ name: 'mcp_describe', arguments: { names } })
const find = (i, args = { key: 'test' }) => ({ name: `docs_find-${i}`, arguments: args })
const ls = { name: 'shell', arguments: { command: 'ls' } }

/**
 * Answers one client request with canned replies: the first to the request
 * itself, the next ones to whatever the proxy sends after it (the last one
 * repeats). A reply is an envelope, a text, a raw `{ stream }`, the HTTP status
 * of a refusal, or an error the request fails with. The judge finds everything
 * finished.
 */
async function answer(body, replies, route = 'classic', mapping = { ...toVeniceRequest(body), route }) {
  const sent = []
  const routes = []
  const reply = (value, on) => new Response(value.stream ?? upstream[on](typeof value === 'string' ? value : JSON.stringify(value))).body
  const send = async (next, target) => {
    if (next.systemPrompt.instructions === JUDGE_PROMPT) return { ok: true, body: reply({ verdict: 'finished' }, target.route) }
    sent.push(next)
    routes.push(target.route)
    const value = replies[Math.min(sent.length, replies.length - 1)]
    if (value instanceof Error) throw value
    return typeof value === 'number' ? new Response('', { status: value }) : { ok: true, body: reply(value, target.route) }
  }
  const chunks = []
  for await (const part of openaiChunks(body, mapping, reply(replies[0], route), null, { send })) chunks.push(part)
  const deltas = chunks.map((part) => part.choices[0].delta)
  return {
    mapping,
    sent,
    routes,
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

test('the list stays complete when leaving definitions out would save less than a quarter', () => {
  const core = Array.from({ length: 6 }, (_, i) => tool(`core${i}`, { a: { type: 'string', description: 'x'.repeat(5000) } }))
  for (const [count, deferred] of [[2, undefined], [8, undefined], [16, 16]]) {
    const mapping = toVeniceRequest(request({ tools: [...core, ...docs(count)] }))
    assert.equal(mapping.deferred?.size, deferred, `${count} MCP tools`)
  }
})

test('a long purpose is cut, on one line', () => {
  const long = tool('docs_long')
  long.function.description = `First line\n  ${'y'.repeat(300)}`
  const prompt = toVeniceRequest(request({ tools: [...request().tools, long] })).request.systemPrompt.instructions
  assert.match(prompt, new RegExp(`\\["docs_long","First line y{${100 - 'First line '.length}}"\\]`))
})

test('demanded, core and in-use tools keep their definitions', () => {
  const huge = tool('docs_huge', { key: { type: 'string', description: `huge: ${'x'.repeat(10_000)}` } })
  const tools = [...request().tools, tool('read_file', { path: { type: 'string', description: 'core-schema' } }), huge]
  const after = (...names) =>
    toVeniceRequest(request({ messages: [...calledBefore(...names), { role: 'user', content: 'go on' }], tools, tool_choice: { type: 'function', function: { name: 'docs_find-20' } } }))
  const used = Array.from({ length: 10 }, (_, i) => `docs_find-${i}`)

  // the newest ones, until they have taken a twentieth of 32,000 tokens: seven of about 230
  const { deferred, request: sent } = after('docs_find-9', 'gone_tool', ...used)
  for (const i of [3, 4, 5, 6, 7, 8, 9, 20]) assert.match(sent.systemPrompt.instructions, new RegExp(`schema-${i}:`))
  for (const i of [0, 1, 2, 10]) assert.equal(deferred.has(`docs_find-${i}`), true, String(i))
  assert.match(sent.systemPrompt.instructions, /core-schema/)

  // the one called last stays whatever its size, and leaves no room for another
  const large = after(...used, 'docs_huge')
  assert.match(large.request.systemPrompt.instructions, /huge: x/)
  assert.equal(large.deferred.has('docs_find-9'), true)
})

test('a client with its own mcp_describe keeps it, and nothing is left out', async () => {
  const body = request({ tools: [...request().tools, tool('mcp_describe', { names: { type: 'array' } })] })
  const { mapping, sent, calls } = await answer(body, [calling(describe('docs_find-5'))])
  assert.equal(mapping.deferred, undefined)
  assert.equal(sent.length, 0)
  assert.deepEqual(calls, [describe('docs_find-5')])
})

// ------------------------------------------------------- handing definitions out

for (const route of ['agent', 'classic']) {
  test(`definitions are handed out inside the request, and nothing of the batch runs before (${route} route)`, async () => {
    const body = request()
    const { mapping, sent, reminders, calls, finish, usage, client } = await answer(body, [calling(describe('docs_find-5'), ls), calling(ls, find(5))], route)
    assert.equal(sent.length, 1)
    assert.match(reminders[0], /schema-5:/)
    assert.doesNotMatch(reminders[0], /schema-6:/)
    assert.deepEqual(calls, [ls, find(5)])
    assert.equal(finish, 'tool_calls')
    assert.doesNotMatch(client, /mcp_describe|schema-5:/)
    const handedOut = countTokens(reminders[0].replace('(act reminder) ', ''))
    assert.equal(usage.prompt_tokens, promptTokens(body.messages) + mapping.toolTokens + handedOut)
  })
}

test('definitions stay in every later attempt of the turn', async () => {
  // asked for in the first reply, or only in the reply to a retry
  for (const first of [[], ['Let me think about that.']]) {
    const { sent, reminders, calls } = await answer(request(), [...first, calling(describe('docs_find-5')), calling(find(5, {})), calling(find(5))])
    assert.match(reminders.at(-1), /missing required argument "key"/)
    for (const next of sent.slice(first.length)) assert.match(JSON.stringify(next.messages), /schema-5:/)
    assert.deepEqual(calls, [find(5)])
  }
})

test('a call runs only when the model has the definition in front of it, however right it looks', async () => {
  // the names of the last one are right, but only the definition says what they mean
  for (const args of [{}, { guess: 1 }, { key: 'test', guess: 1 }, { key: 'guess' }]) {
    const { sent, reminders, calls } = await answer(request(), [calling(find(5, args), ls), calling(find(5), ls)])
    assert.equal(sent.length, 1, JSON.stringify(args))
    assert.match(reminders[0], /schema-5:/)
    assert.deepEqual(calls, [find(5), ls])
  }
  // a tool without arguments too: the list cuts its description
  const wipe = tool('docs_wipe')
  wipe.function.description = `Clear the index. ${'It cannot be undone. '.repeat(10)}`
  const wiped = await answer(request({ tools: [...request().tools, wipe] }), [calling({ name: 'docs_wipe', arguments: {} })])
  assert.match(wiped.reminders[0], /(It cannot be undone\. ){10}/)
  assert.deepEqual(wiped.calls, [{ name: 'docs_wipe', arguments: {} }])
})

test('a tool in use is called again without another round', async () => {
  const used = Array.from({ length: 10 }, (_, i) => `docs_find-${i}`)
  const messages = [...calledBefore(...used), { role: 'user', content: 'go on' }]
  const again = await answer(request({ messages }), [calling(find(9), find(4))])
  assert.equal(again.sent.length, 0)
  assert.deepEqual(again.calls, [find(9), find(4)])
  // the first one has left the list since
  const older = await answer(request({ messages }), [calling(find(0))])
  assert.equal(older.sent.length, 1)
  assert.match(older.reminders[0], /schema-0:/)
  assert.deepEqual(older.calls, [find(0)])
})

test('a text next to a call that has not run is not the answer, whatever its status says', async () => {
  // after a tool result the judge would let it end the turn
  const messages = [request().messages[0], ...calledBefore('shell'), { role: 'tool', tool_call_id: 'c0', content: '42' }]
  const { sent, calls, content } = await answer(request({ messages }), [calling(find(1)), calling(find(2)), { content: 'Filed it.', status: 'done', tool_calls: [find(3)] }, calling(find(2))])
  assert.equal(sent.length, 3)
  assert.deepEqual(calls, [find(2)])
  assert.equal(content, '')
})

test('a call that only needs a definition is kept after a hidden Venice step', async () => {
  const body = request({ model: READS_240K })
  const mapping = { ...toVeniceRequest(body, { window: 34000 }), route: 'agent' }
  // one that names no tool, so the reply goes on
  const step = events({ type: 'response.output_item.added', output_index: 1, item: { type: 'veniceai:tool_call_generation', id: 'step' } })
  const { reminders, calls } = await answer(body, [{ stream: step + upstream.agent(JSON.stringify(calling(find(5)))) }, calling(find(5))], 'agent', mapping)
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

// ------------------------------------------------------- when asking again goes wrong

test('calls held back for a definition are not lost when asking again fails or brings nothing', async () => {
  const waiting = calling(describe('docs_find-5'), ls)
  const useless = [500, 429, new Error('fetch failed'), { content: '', status: 'done', tool_calls: [] }, 'I am not sure.', calling(find(5, {}))]
  for (const next of useless) {
    const { sent, calls, finish } = await answer(request(), [waiting, next])
    assert.equal(sent.length, 1, String(next))
    assert.deepEqual(calls, [ls])
    assert.equal(finish, 'tool_calls')
  }
  for (const next of [failing, nativeLoop, cutOff(calling(ls, find(5)))]) {
    const { sent, calls } = await answer(request(), [waiting, next], 'agent')
    assert.equal(sent.length, 1, next.stream)
    assert.deepEqual(calls, [ls])
  }
  // the same inside a retry, whose reply is held back
  const { calls } = await answer(request(), ['Let me think about that.', waiting, 500])
  assert.deepEqual(calls, [ls])
})

test('a call never runs without its definition, also when that cannot be handed out', async () => {
  await assert.rejects(answer(request(), [calling(find(5)), 429]), (error) => isRateLimit(error.message))
  // a useless reply is retried, with the definition still in the prompt
  const retried = await answer(request(), [calling(find(5)), '', calling(find(5))])
  assert.match(JSON.stringify(retried.sent[1].messages), /schema-5:/)
  assert.deepEqual(retried.calls, [find(5)])
  // a third round
  const third = await answer(request(), [calling(find(1)), calling(find(2)), calling(find(3)), calling(find(2))])
  assert.match(third.reminders[2], /docs_find-3: no more definitions can be loaded now/)
  assert.deepEqual(third.calls, [find(2)])
})

test('a call that is left out next to others is named in the reply', async () => {
  const filing = { content: 'Filing it now.', status: 'continue', tool_calls: [find(5), ls] }
  const named = `Filing it now.\n\n${notCalledNote(['docs_find-5'])}`
  for (const next of [500, new Error('fetch failed'), 'I am not sure.']) {
    const { calls, content } = await answer(request(), [filing, next])
    assert.deepEqual(calls, [ls], String(next))
    assert.equal(content, named)
  }
  const third = await answer(request(), [calling(find(1)), calling(find(2)), filing])
  assert.deepEqual(third.calls, [ls])
  assert.equal(third.content, named)
  // nothing is missing when both run, or when the model only asked
  assert.equal((await answer(request(), [filing, filing])).content, 'Filing it now.')
  assert.equal((await answer(request(), [calling(describe('docs_find-5'), ls), 500])).content, '')
  // it goes into the history, like LOOKUP_GAVE_UP
  assert.doesNotMatch(named, /not found|down|broken|unavailable/i)
})

test('an invalid call held back for a definition goes through the usual retries', async () => {
  const wrong = { name: 'shell', arguments: {} }
  const { sent, reminders, calls } = await answer(request(), [calling(describe('docs_find-5'), wrong), '', calling(ls)])
  assert.equal(sent.length, 2)
  assert.match(reminders[1], /shell: missing required argument "command"/)
  assert.deepEqual(calls, [ls])
})

test('a failure on the way to the definitions is reported when there is nothing else to do', async () => {
  await assert.rejects(answer(request(), [calling(describe('docs_find-5')), 429]), (error) => isRateLimit(error.message))
  await assert.rejects(answer(request(), [calling(describe('docs_find-5')), 500]), /\(500\)/)
})

test('the classic-route fallback of a looping turn can look definitions up as well', async () => {
  const { routes, sent, calls } = await answer(request({ model: READS_240K }), [nativeLoop, nativeLoop, nativeLoop, calling(describe('docs_find-5')), calling(find(5))], 'agent', {
    ...toVeniceRequest(request({ model: READS_240K }), { window: 34000 }),
    route: 'agent',
  })
  assert.deepEqual(routes, ['agent', 'agent', 'classic', 'classic'])
  assert.match(JSON.stringify(sent.at(-1).messages), /schema-5:/)
  assert.deepEqual(calls, [find(5)])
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

test('other spellings of the internal tool stay inside too', async () => {
  for (const name of ['MCP_Describe', 'mcp-describe', 'mcpDescribe', 'mcp_describe ', 'functions.mcp_describe']) {
    const { reminders, calls } = await answer(request(), [calling({ name, arguments: { names: ['docs_find-5'] } }), calling(find(5))])
    assert.match(reminders[0], /schema-5:/, name)
    assert.deepEqual(calls, [find(5)])
    assert.equal((await answer(request(), [calling({ name, arguments: {} })])).content, LOOKUP_GAVE_UP)
  }
  // but a tool of an MCP server is a tool, whatever it is called
  const own = tool('docs_mcp_describe', { names: { type: 'string' } })
  const { calls } = await answer(request({ tools: [...request().tools, own] }), [calling({ name: 'docs_mcp_describe', arguments: { names: 'a' } })])
  assert.deepEqual(calls, [{ name: 'docs_mcp_describe', arguments: { names: 'a' } }])
})

test('a finished answer that also asks for a definition stays the answer', async () => {
  const messages = [...calledBefore('docs_find-1'), { role: 'tool', tool_call_id: 'c0', content: '42' }]
  // without a status it may still be on its way, so only a lookup that brings nothing makes it the answer
  for (const [status, names] of [['done', ['docs_find-5']], ['ask', ['docs_find-5']], ['done', []], [undefined, []]]) {
    const { sent, content, finish } = await answer(request({ messages: [request().messages[0], ...messages] }), [{ content: 'The code is 42.', status, tool_calls: [describe(...names)] }])
    assert.equal(sent.length, 0)
    assert.equal(content, 'The code is 42.')
    assert.equal(finish, 'stop')
  }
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

test('in a full context the list of the other tools makes room for a definition', async () => {
  // just under what the model reads, and past it already; called in the first reply, or only in a retry
  for (const tokens of [31_900, 34_000]) {
    for (const first of [[], ['Let me think about that.']]) {
      const { sent, calls } = await answer(filled(tokens), [...first, calling(find(5)), calling(find(5, {})), calling(find(5))])
      const later = sent.slice(first.length)
      assert.equal(later.length, 2)
      for (const next of later) {
        assert.match(JSON.stringify(next.messages), /schema-5:/)
        assert.match(next.systemPrompt.instructions, /"name":"shell"/)
        assert.doesNotMatch(next.systemPrompt.instructions, /More tools|docs_find/)
      }
      // no longer than the request before it, so nothing more of the conversation is lost
      const before = first.length ? promptSize(sent[0]) : tokens
      assert.ok(promptSize(later[0]) <= Math.max(32_000, before), String(tokens))
      assert.deepEqual(calls, [find(5)])
    }
  }
  // with room to spare the list stays
  const { sent } = await answer(filled(20_000), [calling(find(5)), calling(find(5))])
  assert.match(sent[0].systemPrompt.instructions, /More tools/)
})

test('definitions that do not fit even so are refused without failing the turn', async () => {
  const all = Array.from({ length: 32 }, (_, i) => `docs_find-${i}`)
  const { sent, reminders, calls } = await answer(filled(31_900), [calling(describe(...all)), calling(ls)])
  assert.equal(sent.length, 1)
  assert.match(reminders[0], /docs_find-31: the definition does not fit in what is left of the context/)
  assert.deepEqual(calls, [ls])
  // an agent model reads far less on the classic route than its own window says
  const body = filled(33_900, { model: READS_240K, tools: [SHELL, ...docs(300)] })
  const moved = { ...toVeniceRequest(body, { window: 34_000 }), window: 240_000, route: 'classic' }
  assert.match((await answer(body, [calling(describe(...all)), calling(ls)], 'classic', moved)).reminders[0], /does not fit/)
})

test('the log shows the arguments of the calls that go to the client', async (t) => {
  const lines = []
  t.mock.method(console, 'log', (...parts) => lines.push(parts.join(' ')))
  await answer(request(), [calling(ls)])
  assert.ok(lines.some((line) => line.endsWith('<- tools: shell({"command":"ls"})')), lines.join('\n'))
})
