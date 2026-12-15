import test from 'node:test'
import assert from 'node:assert/strict'
import { collectStream, shouldTryClassicRoute } from '../src/lib/server.mjs'
import {
  NATIVE_CALL_REMINDER,
  NATIVE_LOOP_GAVE_UP,
  parseToolReply,
  preferAnswer,
  repeatAfterLoop,
  retryRequest,
  serverLoopMessage,
  shouldRetry,
  toVeniceRequest,
  writtenAfterNativeCall,
} from '../src/lib/emulate.mjs'
import { toClassicRequest } from '../src/lib/classic.mjs'

const sse = (events, { close = true } = {}) => {
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      // an open stream is what a live upstream looks like; only then does cancel() reach it
      if (close) controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return { body, wasCancelled: () => cancelled }
}

// one Venice agent step: a tool_call_generation item, with the native call it detected
const step = (n, name = 'bash') => [
  { type: 'response.output_item.added', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `tcg_agent-node:llm:${n}` } },
  { type: 'veniceai:tool_call_generation.in_progress', item_id: `tcg_agent-node:llm:${n}`, detected_tools: [{ type: 'Unrecognized', name }] },
  { type: 'response.output_item.done', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `tcg_agent-node:llm:${n}`, status: 'completed' } },
]
const message = (index, text) => [
  { type: 'response.output_item.added', output_index: index, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: index, delta: text },
  { type: 'response.completed' },
]

async function drain(generator) {
  for (;;) {
    const { value, done } = await generator.next()
    if (done) return value
  }
}

const mapping = { emulatedTools: true, request: { modelId: 'm' } }
const chunk = (delta) => ({ delta })

test('collectStream stops at the first native call, before Venice answers "Tool not found"', async () => {
  const events = [...step(0), ...step(1), ...step(2), ...step(3), ...step(4), ...message(5, 'gave up')]
  const { body, wasCancelled } = sse(events, { close: false })
  const state = await drain(collectStream(body, mapping, chunk, { stopServerLoop: true }))
  assert.equal(state.serverLoop, true)
  assert.equal(state.steps.size, 1)
  assert.deepEqual([...state.nativeTools], ['bash'])
  assert.equal(state.text, '')
  assert.equal(wasCancelled(), true)
})

test('collectStream stops at the second step when the first named no tool', async () => {
  const nameless = (n) => step(n).map((event) => (event.detected_tools ? { ...event, detected_tools: [] } : event))
  const events = [...nameless(0), ...nameless(1), ...message(2, 'gave up')]
  const state = await drain(collectStream(sse(events).body, mapping, chunk, { stopServerLoop: true }))
  assert.equal(state.serverLoop, true)
  assert.equal(state.steps.size, 2)
  assert.equal(state.text, '')
})

test('collectStream leaves a normal reply alone', async () => {
  const events = message(0, '{"content":"","status":"continue","tool_calls":[{"name":"read","arguments":{}}]}')
  const state = await drain(collectStream(sse(events).body, mapping, chunk, { stopServerLoop: true }))
  assert.equal(state.serverLoop, false)
  assert.equal(state.terminal, true)
  assert.equal(state.steps.size, 0)
  assert.match(state.text, /tool_calls/)
})

test('collectStream reads a loop to the end when stopping is off', async () => {
  const events = [...step(0), ...step(1), ...step(2), ...step(3), ...step(4), ...message(5, 'gave up')]
  const state = await drain(collectStream(sse(events).body, mapping, chunk, { stopServerLoop: false }))
  assert.equal(state.serverLoop, false)
  assert.equal(state.text, 'gave up')
})

test('shouldRetry: a stopped Venice loop is retried with the native-call reminder', () => {
  assert.deepEqual(shouldRetry({ message: serverLoopMessage(), lastRole: 'tool' }), {
    retry: true,
    reason: 'venice tool loop',
    reminder: NATIVE_CALL_REMINDER,
  })
})

test('preferAnswer: any real reply beats a stopped loop', () => {
  const answer = { content: 'Toplam 20', tool_calls: null, sawEnvelope: true }
  assert.equal(preferAnswer(answer, serverLoopMessage()), true)
  assert.equal(preferAnswer(serverLoopMessage(), answer), false)
})

const afterLoop = { steps: new Set(['tcg_agent-node:llm:0']), nativeTools: new Set(['shell']) }
const clean = { steps: new Set(), nativeTools: new Set() }
const call = { id: 'c', type: 'function', function: { name: 'shell', arguments: '{"command":"ls"}' } }

test('writtenAfterNativeCall: an answer written after "Tool not found" is discarded', () => {
  const gaveUp = { content: 'Tool layer is down again', tool_calls: null, sawEnvelope: true, status: 'done', problems: [] }
  assert.equal(writtenAfterNativeCall(gaveUp, afterLoop), true)
  // the same answer without a hidden step is an ordinary answer
  assert.equal(writtenAfterNativeCall(gaveUp, clean), false)
})

test('writtenAfterNativeCall: a recovery with valid tool calls is kept, an invalid one is not', () => {
  assert.equal(writtenAfterNativeCall({ tool_calls: [call], problems: [] }, afterLoop), false)
  assert.equal(writtenAfterNativeCall({ tool_calls: [call], problems: ['there is no tool named "bash"'] }, afterLoop), true)
})

test('retryRequest: reasoning goes off after a native-call loop, and only then', () => {
  const request = { modelId: 'm', messages: [], reasoningMode: 'enabled' }
  const off = retryRequest(request, NATIVE_CALL_REMINDER, { nativeLoop: true })
  assert.equal(off.reasoningMode, 'disabled')
  assert.equal(off.messages.at(-1).role, 'user')
  assert.match(off.messages.at(-1).content.at(-1).text, /tools work/)
  assert.equal(retryRequest(request, 'x').reasoningMode, 'enabled')
  // the client's request is not mutated
  assert.equal(request.reasoningMode, 'enabled')
  assert.equal(request.messages.length, 0)
})

test('NATIVE_LOOP_GAVE_UP does not tell the model its tools are broken', () => {
  assert.doesNotMatch(NATIVE_LOOP_GAVE_UP, /not found|down|broken|unavailable/i)
  assert.match(NATIVE_LOOP_GAVE_UP, /tools work/i)
})

test('shouldTryClassicRoute: only an agent-route tool turn that looped on every attempt', () => {
  const agent = { emulatedTools: true, route: 'agent' }
  assert.equal(shouldTryClassicRoute(agent, serverLoopMessage()), true)
  // already on the classic route, or not a tool turn, or a usable reply arrived
  assert.equal(shouldTryClassicRoute({ ...agent, route: 'classic' }, serverLoopMessage()), false)
  assert.equal(shouldTryClassicRoute({ ...agent, emulatedTools: false }, serverLoopMessage()), false)
  assert.equal(shouldTryClassicRoute(agent, { content: 'hi', tool_calls: null }), false)
  assert.equal(shouldTryClassicRoute(agent, null), false)
})

test('classic-route fallback: native-call reminder survives conversion and a valid envelope is accepted', async () => {
  const { request } = toVeniceRequest({
    model: 'deepseek-v4-1-flash-free',
    messages: [{ role: 'user', content: 'list files' }],
    tools: [{ type: 'function', function: { name: 'shell', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }],
    reasoning_effort: 'high',
  })
  const fallbackRequest = retryRequest(request, NATIVE_CALL_REMINDER, { nativeLoop: true })
  const classicBody = toClassicRequest(fallbackRequest)
  assert.equal(classicBody.modelId, 'deepseek-v4-1-flash-free')
  assert.equal(classicBody.reasoning, false)
  assert.match(classicBody.systemPrompt, /Available tools/)
  assert.match(classicBody.prompt.at(-1).content, /built-in function calling/)

  const reply = JSON.stringify({ content: '', status: 'continue', tool_calls: [{ name: 'shell', arguments: { command: 'ls' } }] })
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ content: reply, kind: 'content' })}\n`))
      controller.close()
    },
  })
  const state = await drain(collectStream(body, { emulatedTools: true, route: 'classic' }, chunk, { stopServerLoop: true }))
  assert.equal(state.serverLoop, false)
  assert.equal(state.terminal, true)
  const parsed = parseToolReply(state.text)
  assert.equal(parsed.tool_calls[0].function.name, 'shell')
  const decision = shouldRetry({ message: parsed, lastRole: 'user', available: ['shell'] })
  assert.equal(decision.retry, false)
  assert.equal(preferAnswer(parsed, serverLoopMessage()), true)
})

test('repeatAfterLoop: a judge retry cut off by a native call is sent again, twice at most', () => {
  const judge = { retry: true, reason: 'judge: stopped_early', reminder: 'x' }
  assert.equal(repeatAfterLoop(judge, serverLoopMessage(), 0), true)
  assert.equal(repeatAfterLoop(judge, serverLoopMessage(), 1), true)
  assert.equal(repeatAfterLoop(judge, serverLoopMessage(), 2), false)
  // a judge retry that simply did not improve the reply still ends the turn
  assert.equal(repeatAfterLoop(judge, { content: 'same', tool_calls: null }, 0), false)
  // format retries come back through shouldRetry() and keep their own budget
  assert.equal(repeatAfterLoop({ retry: true, reason: 'venice tool loop' }, serverLoopMessage(), 0), false)
})
