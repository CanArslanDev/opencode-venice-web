/**
 * HTTP layer: an OpenAI-compatible `/v1/chat/completions` (streaming and not)
 * plus `/v1/models` and `/health`.
 *
 * Reply handling: reasoning deltas stream straight through, and so does content
 * when tools are not emulated. With emulated tools the message is read to the end
 * first, because the whole text has to be parsed before we know whether it is an
 * answer or a tool call; those deltas are buffered and replayed in order. An SSE
 * keepalive comment bridges the silent stretches.
 */
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { apiBase, chatRouteOverride, debug, dumpFile, host, judgeEnabled, judgeModel, judgeTimeoutMs, port, providerID } from './config.mjs'
import {
  applyFallback,
  buildJudgeRequest,
  countTokens,
  promptTokens,
  inspectCalls,
  judgeDecision,
  notCalledNote,
  parseJudgeVerdict,
  parseToolReply,
  preferAnswer,
  refuseLookups,
  repeatAfterLoop,
  retryRequest,
  schemaLookup,
  serverLoopMessage,
  shouldRetry,
  MAX_IMAGES,
  imageFromBytes,
  imageFromDataUrl,
  isRateLimit,
  RequestError,
  requiredToolChoice,
  sseReader,
  takeLookups,
  toVeniceRequest,
  withRetryReminder,
  writtenAfterNativeCall,
  DEFINITIONS_SHARE,
  LOOKUP_GAVE_UP,
  NATIVE_CALL_REMINDER,
  NATIVE_LOOP_GAVE_UP,
} from './emulate.mjs'
import { MODELS, openCodeLimit, servedAnother } from './models.mjs'
import { catalogueSummary, liveCatalogue, liveModel, refusal, routeOf } from './catalogue.mjs'
import { installedVersion, releaseState } from './update.mjs'
import { CLASSIC_PATH, classicPromptTokens, classicReader, hasRewrittenCaret, samplingOptions, toClassicRequest } from './classic.mjs'
import { debugRaw, log, preview, warn } from './log.mjs'
import { deepStripNulls, repairJsonControlChars } from './sanitize.mjs'
import { AGENT_IMAGE_PATH, INFERENCE_PATH, SignInError, loadSession, upstreamChat } from './venice.mjs'
import {
  ImageRequestError,
  agentRequest,
  editInstruction,
  generationInstruction,
  imageCollector,
  imagesResponse,
  parseCount,
  parseResponseFormat,
  parseSize,
  pickEditModel,
  pickImageModel,
  seedsFor,
} from './imagegen.mjs'

const json = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}
const openaiError = (res, status, message, type = 'venice_web_error', code = undefined) =>
  json(res, status, { error: { message, type, ...(code ? { code } : {}) } })

/** Largest request body the image routes accept. */
const MAX_IMAGE_BODY = 64 * 1024 * 1024

/** The whole request body, or a 413-shaped error past `limit` bytes. */
async function readRaw(req, limit = Infinity) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      const error = new ImageRequestError(`request body is larger than ${Math.round(limit / 1024 / 1024)} MB`)
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseJsonText(raw) {
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch (error) {
    // JSON forbids raw control characters inside strings; some clients send a
    // literal 0x00 byte anyway, which makes JSON.parse throw.
    const repaired = repairJsonControlChars(raw)
    if (repaired === raw) throw error
    return JSON.parse(repaired)
  }
}

/** The chat request body; a body that is empty or not JSON is the client's error (400). */
async function readJson(req) {
  const raw = (await readRaw(req)).toString('utf8')
  if (!raw.trim()) throw new RequestError('the request body is empty')
  try {
    return parseJsonText(raw)
  } catch (error) {
    throw new RequestError(`the request body is not valid JSON: ${error.message}`)
  }
}

/** The models that may be sent now (catalogue.mjs), in the static table's order. */
const liveModels = () =>
  Object.keys(MODELS)
    .map((id) => [id, liveModel(id, liveCatalogue(), chatRouteOverride)])
    .filter(([, model]) => model)

/** Model catalog in OpenAI shape; `route` and the limits let `sync` follow the live catalogue. */
function modelList() {
  return {
    object: 'list',
    data: liveModels().map(([id, model]) => ({
      id,
      object: 'model',
      owned_by: providerID,
      name: model.name,
      route: model.route,
      // what the model's route really reads (docs/PROTOCOL.md §2d)
      context_length: openCodeLimit(model).context,
      max_output_tokens: openCodeLimit(model).output,
    })),
  }
}

/**
 * Reads an upstream stream to completion, yielding deltas that are safe to
 * forward while it runs: reasoning always, content only when tools are not
 * emulated (in emulated mode the whole text has to be parsed first).
 *
 * The returned generator resolves to the collected state. With `stopServerLoop`
 * it stops early when Venice's own agent loop runs past `SERVER_LOOP_STEPS` and
 * sets `serverLoop` (see the comment in `apply`).
 * @returns {AsyncGenerator<object, {text: string, answer: string, reasoning: string, terminal: boolean, chunks: object[], steps: Set<string>, nativeTools: Set<string>, serverLoop: boolean}>}
 */
export async function* collectStream(upstreamBody, mapping, chunk, { stopServerLoop = false } = {}) {
  const reader = upstreamBody.getReader()
  // the classic route streams one JSON object per line; classicReader() turns
  // those into the agent route's event names
  const stream = mapping.route === 'classic' ? classicReader() : sseReader()
  const state = {
    text: '',
    answer: '',
    reasoning: '',
    terminal: false,
    chunks: [],
    steps: new Set(),
    nativeTools: new Set(),
    serverLoop: false,
    events: {},
    servedModel: null,
    compacted: null,
  }
  const itemTypes = new Map()

  const apply = (event) => {
    if (event.type === 'error' || event.type === 'response.failed') {
      throw new Error(event.message ?? event.response?.error?.message ?? 'Venice generation failed')
    }
    // the model that really answered: `servingModelId` on the classic route,
    // the finished message item's `model_id` on the agent route (§2d)
    if (event.type === 'veniceai:serving_model' && event.model) state.servedModel = event.model
    if (event.type === 'response.output_item.done' && event.item?.type === 'message' && event.item.model_id) {
      state.servedModel = event.item.model_id
    }
    if (event.type === 'response.output_item.added' && event.item?.type) {
      itemTypes.set(event.output_index, event.item.type)
    }
    // The agent route compacts a prompt that is too long for it: it runs a
    // `veniceai:compaction` item first and the model may see only that item's
    // summary instead of the prompt (§2d). Nothing else in the stream says so.
    if (event.type === 'response.output_item.done' && event.item?.type === 'veniceai:compaction') {
      state.compacted = { originalTokens: event.item.original_token_count ?? null, summaryChars: String(event.item.summary ?? '').length }
    }
    // Venice runs its own agent loop inside one response. When the model calls a
    // tool natively instead of through the envelope, Venice tries to run it
    // itself, answers "Tool not found" and lets the model go again - up to ten
    // steps - and none of that reaches the client. After a few rounds the model
    // is convinced its tools are broken and gives up without a result (the
    // "done, but no answer until I ask again" sessions, 2026-11-05). Each step is
    // one `veniceai:tool_call_generation` item; the names it tried are in
    // `detected_tools`. A normal reply has no such item, and every one captured
    // named a tool, so the first one already means the attempt is lost: it is
    // stopped there, before Venice feeds the model "Tool not found".
    if (debug) {
      state.events[event.type] = (state.events[event.type] ?? 0) + 1
      if (event.type === 'response.output_item.done' && /server_function_call/.test(event.item?.type ?? '')) {
        debugRaw(`${mapping.request.modelId} server item ${event.item.type}`, JSON.stringify(event.item).slice(0, 2000))
      }
    }
    if (event.type === 'veniceai:tool_call_generation.in_progress') {
      for (const tool of event.detected_tools ?? []) if (tool?.name) state.nativeTools.add(tool.name)
      if (stopServerLoop && mapping.emulatedTools && state.nativeTools.size) {
        state.serverLoop = true
        state.terminal = true
        return STOP
      }
    }
    if (event.item?.type === 'veniceai:tool_call_generation' && event.item.id) {
      state.steps.add(event.item.id)
      if (stopServerLoop && mapping.emulatedTools && state.steps.size > SERVER_LOOP_STEPS) {
        state.serverLoop = true
        state.terminal = true
        return STOP
      }
    }
    if (event.type === 'response.output_text.delta') {
      const delta = event.delta ?? ''
      if (itemTypes.get(event.output_index) === 'reasoning') {
        state.reasoning += delta
        return chunk({ reasoning_content: delta })
      }
      if (mapping.emulatedTools) state.text += delta
      else {
        state.answer += delta
        return chunk({ content: delta })
      }
    }
    if (/^response\.(reasoning_text|reasoning_summary_text)\.delta$/.test(event.type)) {
      state.reasoning += event.delta ?? ''
      return chunk({ reasoning_content: event.delta ?? '' })
    }
    if (event.type === 'response.completed') state.terminal = true
    if (event.type === 'response.incomplete') throw new Error('Venice generation was incomplete')
    return null
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      let stop = false
      for (const event of stream.feed(value, done)) {
        const live = apply(event)
        if (live === STOP) {
          stop = true
          break
        }
        if (live) yield live
      }
      if (done || stop) break
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return state
}

/** Returned by `apply()` to end the stream early. */
const STOP = Symbol('stop')

/**
 * Venice agent steps allowed in one response before the proxy stops it, for a
 * step whose `detected_tools` named nothing (never seen; the named case stops
 * at the first step). A second step means the model has already been told
 * "Tool not found" once.
 */
const SERVER_LOOP_STEPS = 1

/**
 * Sends one chat request on the mapping's route. The request is always built in
 * the agent route's shape (retries append to it); the classic route gets it
 * converted, with images as data URLs.
 */
function sendChat(request, mapping, signal) {
  if (mapping.route === 'classic') {
    return upstreamChat(toClassicRequest(request, { images: mapping.images, sampling: mapping.sampling }), CLASSIC_PATH, signal)
  }
  return upstreamChat(request, INFERENCE_PATH, signal, mapping.images)
}

/**
 * Asks the judge whether a reply without tool calls may end the turn. Any
 * failure (network, timeout, an unreadable verdict) returns `null`, which keeps
 * the reply: the judge can only add a retry, never block an answer. Only a client
 * that left ends the turn here.
 */
async function askJudge(body, message, signal, send) {
  const model = judgeModel || body.model
  if (refusal(model, liveCatalogue())) {
    warn(`  ~ judge: ${model} is not free on Venice any more, keeping the reply`)
    return null
  }
  const timeout = AbortSignal.timeout(judgeTimeoutMs)
  try {
    const route = routeOf(model, liveCatalogue(), chatRouteOverride)
    const response = await send(
      buildJudgeRequest(body, message, model),
      { route, images: [] },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    )
    if (!response.ok) {
      await response.body?.cancel()
      warn(`  ~ judge: HTTP ${response.status}, keeping the reply`)
      return null
    }
    const collected = collectStream(response.body, { emulatedTools: true, route }, () => null)
    let step
    do step = await collected.next()
    while (!step.done)
    const verdict = parseJudgeVerdict(step.value.text)
    if (!verdict) warn(`  ~ judge: unreadable verdict ${preview(step.value.text, 80)}, keeping the reply`)
    return verdict
  } catch (error) {
    if (signal?.aborted) throw error
    warn('  ~ judge failed, keeping the reply:', error.message)
    return null
  }
}

/**
 * Whether the classic route gets one last try after every attempt of a tool
 * turn hit Venice's agent-route tool loop (`serverLoop`). The classic route
 * serves the same models and has no server-side tool loop, but it keeps only
 * the end of a prompt longer than it reads and drops the start without a word
 * (docs/PROTOCOL.md §2d), and a tool call written without the start of the
 * conversation must not reach the client. So `request` (the fallback request
 * itself) has to fit the model's measured `classicWindow`, and a model without
 * one is never tried. `reason` says why a looped turn was not tried.
 *
 * @returns {{ tryClassic: boolean, reason?: string }}
 */
export function shouldTryClassicRoute(mapping, message, request) {
  if (!mapping?.emulatedTools || mapping.route !== 'agent' || !message?.serverLoop) return { tryClassic: false }
  const window = MODELS[request?.modelId]?.classicWindow
  if (!window) return { tryClassic: false, reason: `the classic route's window for ${request?.modelId} is not measured` }
  const tokens = classicPromptTokens(toClassicRequest(request))
  if (tokens > window) {
    return { tryClassic: false, reason: `the prompt (~${tokens} tokens) is longer than the ${window} the classic route reads` }
  }
  return { tryClassic: true }
}

/**
 * True when the classic-route fallback's reply replaces the looped turn: its
 * stream ended cleanly, `decision` (shouldRetry(), and the judge's verdict for
 * a final answer after a tool result) asks for no retry, and it beats what
 * the turn has (`preferAnswer()`).
 */
export function acceptsFallback(fallbackState, fallbackMessage, current, decision) {
  return !!fallbackState?.terminal && !decision?.retry && preferAnswer(fallbackMessage, current)
}

/** How often one client request may ask Venice again just to hand out tool definitions. */
const MAX_LOOKUPS = 2

/**
 * Yields OpenAI chunks for one request. `send` is replaced in tests.
 *
 * Reliability: an empty reply, prose instead of the envelope, an envelope that
 * cannot be read, a tool call the agent cannot execute, `status: continue`
 * without a tool call, and a turn the judge says ended too early all get another
 * upstream attempt (free on the web plan). `preferAnswer()` decides whether the
 * retry replaces the first answer, so a retry can never blank out a good reply.
 *
 * `signal` aborts when the client leaves. The request that is running then fails,
 * and that error always ends the turn: nobody is there for another attempt.
 */
export async function* openaiChunks(body, mapping, upstreamBody, signal, { send = sendChat } = {}) {
  const id = `chatcmpl-${randomUUID().replaceAll('-', '')}`
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta, finish = null, extra = {}) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: body.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })

  yield chunk({ role: 'assistant', content: '' })

  let state
  let message = null
  let toolTokens = mapping.toolTokens
  // the route of the reply that is sent, which the classic-route fallback changes
  let answeredRoute = mapping.route

  if (mapping.emulatedTools) {
    const available = [...mapping.toolNames]
    // a named tool the proxy does not advertise (OpenCode's execute/search
    // wrappers are hidden) cannot be demanded by name: any call meets it
    const demanded = requiredToolChoice(body)
    const required = typeof demanded === 'string' && !mapping.toolNames.has(demanded) ? true : demanded
    // tools whose definition was handed out during this request (toolCatalogue)
    const loaded = new Set()
    let attempt = 0
    const parse = (text, collected) => {
      // every attempt, not only the one that is kept: discarded retries are where
      // the odd replies hide
      debugRaw(
        `${body.model} attempt ${++attempt} • ${collected.steps.size} venice step(s)` +
          `${collected.nativeTools.size ? ` • native calls ${[...collected.nativeTools].join(',')}` : ''}` +
          `${collected.serverLoop ? ' • stopped' : ''} • ${JSON.stringify(collected.events)}`,
        text,
      )
      if (collected.serverLoop) {
        log(`  ~ venice tool loop stopped after ${collected.steps.size} steps (native calls: ${[...collected.nativeTools].join(', ') || '?'})`)
        return serverLoopMessage()
      }
      const parsed = parseToolReply(text)
      if (mapping.deferred) parsed.lookups = takeLookups(parsed, mapping, loaded)
      for (const rename of inspectCalls(parsed, mapping.toolSchemas)) log(`  ~ tool name ${rename}`)
      if (writtenAfterNativeCall(parsed, collected)) {
        log(`  ~ answer written after ${collected.steps.size} venice step(s) of "Tool not found" (native calls: ${[...collected.nativeTools].join(', ')}), discarding it`)
        return serverLoopMessage()
      }
      return parsed
    }
    // Definitions left out of the prompt (toolCatalogue) are handed out inside
    // this client request. They go into `baseRequest` too, so every later
    // attempt of the turn, on either route, still has them.
    let baseRequest = mapping.request
    let lookups = 0
    // The classic route silently drops the start of a longer prompt. The windows
    // are rounded down (32,000 where 34,000 tokens were read, §2d), so there is
    // room for a definition or two past them. A prompt that is too long as it is
    // must not make every call impossible either.
    const classicLimit = MODELS[body.model].classicWindow ?? mapping.window
    const size = (request) => classicPromptTokens(toClassicRequest(request))
    const fits = (request, target) =>
      target.route !== 'classic' || size(request) <= Math.max(classicLimit, size(mapping.request)) + classicLimit * DEFINITIONS_SHARE

    /**
     * Reads one upstream reply. When it needs definitions, asks again with them
     * and reads the reply to that. The other calls in a reply that was held back
     * for this still count when asking again fails or brings nothing better. A
     * call that needs a definition itself never runs without it.
     */
    async function* read(stream, target, request) {
      let held = null
      try {
        for (;;) {
          const collected = yield* collectStream(stream, target, chunk, { stopServerLoop: true })
          const parsed = parse(collected.text, collected)
          const heldIsBetter = () => !!held && (!collected.terminal || preferAnswer(held.message, parsed))
          const lookup = schemaLookup(parsed, mapping.deferred, loaded)
          const next = lookup && withRetryReminder(request, lookup.reminder)
          let refused
          if (lookup && lookups >= MAX_LOOKUPS) refused = `${lookup.names.join(', ')}: no more definitions can be loaded now, call one of the tools you have`
          else if (lookup && !fits(next, target)) refused = `${lookup.names.join(', ')}: the definition does not fit in what is left of the context, use fewer tools at once or go on without`
          if (!lookup || refused) {
            refuseLookups(parsed, mapping.toolSchemas, refused)
            return heldIsBetter() ? held : { state: collected, message: parsed }
          }
          if (parsed.tool_calls && !heldIsBetter()) held = { state: collected, message: parsed }
          lookups++
          log(`  ~ loading tool definitions: ${lookup.names.join(', ')}`)
          const response = await send(next, target, signal)
          if (!response.ok) {
            await response.body?.cancel()
            // isRateLimit() looks for the status in brackets
            throw new Error(`Venice did not answer the request with the tool definitions (${response.status})`)
          }
          for (const name of lookup.names) loaded.add(name)
          toolTokens += countTokens(lookup.reminder)
          baseRequest = request === baseRequest ? next : withRetryReminder(baseRequest, lookup.reminder)
          request = next
          stream = response.body
        }
      } catch (error) {
        if (!held || signal?.aborted) throw error
        warn('  ~ asking again with the tool definitions failed, going on with the calls made before:', error.message)
        return held
      }
    }
    ;({ state, message } = yield* read(upstreamBody, mapping, baseRequest))
    const last = [...(body.messages ?? [])].reverse().find((item) => item.role !== 'system' && item.role !== 'developer')
    let judged = 0
    let formatRetries = 0
    // once Venice looped in this turn, every later retry goes without reasoning
    let nativeLoop = !!message.serverLoop

    // Up to two extra attempts while the reply is unhelpful. Every trigger is
    // structural (see shouldRetry); a reply that ends the turn right after a tool
    // result is checked by the judge instead. The two budgets are separate: when
    // they were shared, two format retries used everything up and the answer the
    // last retry produced reached the user without the judge ever seeing it
    // (a made-up "the tools all returned Tool not found", 2026-11-05).
    // a judge retry that Venice's tool loop cut off is sent once more (now
    // without reasoning) instead of ending the turn with the answer the judge
    // turned down
    let pending = null
    let loopRepeats = 0
    for (;;) {
      let decision = pending ?? shouldRetry({ message, lastRole: last?.role, available, required })
      pending = null
      if (decision.judge) {
        if (!judgeEnabled || judged >= 2) break
        judged++
        const verdict = await askJudge(body, message, signal, send)
        if (verdict) log(`  ~ judge: ${verdict.verdict}${verdict.reason ? ` (${preview(verdict.reason, 100)})` : ''}`)
        decision = judgeDecision(verdict?.verdict)
      }
      if (!decision.retry) break
      if (!decision.reason.startsWith('judge:') && formatRetries++ >= 2) break

      log(`  ~ ${decision.reason}, retrying...`)
      try {
        // the retry resends the same image parts, so their bytes go along again
        const request = retryRequest(baseRequest, decision.reminder, { nativeLoop })
        const retryResponse = await send(request, mapping, signal)
        if (!retryResponse.ok) break
        // Every retry is stopped at a native call too: an answer written after
        // "Tool not found" is discarded anyway (writtenAfterNativeCall), so
        // reading the loop to the end only costs time.
        const { state: retryState, message: retryMessage } = yield* read(retryResponse.body, mapping, request)
        if (retryMessage.serverLoop) nativeLoop = true
        if (preferAnswer(retryMessage, message, { replaceAnswer: decision.replaceAnswer })) {
          state = retryState
          message = retryMessage
          log('  ~ retry improved the reply')
        } else {
          log('  ~ retry did not improve the reply, keeping the first')
          if (repeatAfterLoop(decision, retryMessage, loopRepeats)) {
            loopRepeats++
            pending = decision
          } else if (decision.reason.startsWith('judge:')) break
        }
      } catch (error) {
        if (signal?.aborted) throw error
        warn('  ~ retry failed:', error.message)
        break
      }
    }

    // Every agent-route attempt looped on Venice's own tool loop. Give the
    // classic route one last try (same model, no server-side tool loop) before
    // handing the turn back with the note, if the prompt fits what that route
    // reads (shouldTryClassicRoute).
    if (message.serverLoop) {
      const fallbackRequest = retryRequest(baseRequest, NATIVE_CALL_REMINDER, { nativeLoop: true })
      const fallback = shouldTryClassicRoute(mapping, message, fallbackRequest)
      if (fallback.reason) log(`  ~ no classic-route fallback: ${fallback.reason}`)
      if (fallback.tryClassic) {
        log('  ~ every attempt hit the venice tool loop, trying the classic route...')
        try {
          const classicMapping = { ...mapping, route: 'classic' }
          const fallbackResponse = await send(fallbackRequest, classicMapping, signal)
          if (!fallbackResponse.ok) {
            await fallbackResponse.body?.cancel()
            warn(`  ~ classic-route fallback: HTTP ${fallbackResponse.status}`)
          } else {
            const { state: fallbackState, message: fallbackMessage } = yield* read(fallbackResponse.body, classicMapping, fallbackRequest)
            // Keep the reply only when the normal loop would accept it as it
            // stands: nothing that loop would retry for its format, and a final
            // answer after a tool result passed by the judge, which would
            // otherwise send it back as a stop halfway. Prose or a broken
            // envelope here is usually the model writing its native call as
            // text, which the client cannot run.
            let decision = shouldRetry({ message: fallbackMessage, lastRole: last?.role, available, required })
            if (decision.judge && judgeEnabled) {
              const verdict = await askJudge(body, fallbackMessage, signal, send)
              if (verdict) log(`  ~ judge: ${verdict.verdict}${verdict.reason ? ` (${preview(verdict.reason, 100)})` : ''}`)
              decision = judgeDecision(verdict?.verdict)
            }
            if (acceptsFallback(fallbackState, fallbackMessage, message, decision)) {
              state = fallbackState
              message = fallbackMessage
              answeredRoute = 'classic'
              log('  ~ classic-route fallback recovered the reply')
            } else {
              const why = !fallbackState.terminal ? 'the stream ended early' : decision.reason
              log(`  ~ classic-route fallback did not recover the reply${why ? ` (${why})` : ''}, keeping the note`)
            }
          }
        } catch (error) {
          if (signal?.aborted) throw error
          warn('  ~ classic-route fallback failed:', error.message)
        }
      }
    }

    // every attempt looped: say so, without claiming the tools are broken
    if (message.serverLoop) message.content = NATIVE_LOOP_GAVE_UP
    // no attempt got past a missing definition (refuseLookups)
    else if (message.problems?.length && !message.tool_calls) message.content = LOOKUP_GAVE_UP
    else if (message.heldBack?.length) {
      log(`  ~ going on without ${message.heldBack.join(', ')}, which needs its definition first`)
      message.content = [message.content, notCalledNote(message.heldBack)].filter(Boolean).join('\n\n')
    }
    // Never forward a blank assistant turn: it is invisible in the client.
    applyFallback(message, state.text)
  } else {
    state = yield* collectStream(upstreamBody, mapping, chunk)
  }

  if (!state.terminal) throw new Error('the Venice stream ended before response.completed')
  if (servedAnother(body.model, state.servedModel)) warn(`   ~ asked for ${body.model}, Venice answered with ${state.servedModel}`)
  if (answeredRoute === 'classic' && hasRewrittenCaret(state.text || state.answer)) {
    warn(`   ~ the classic route rewrote a caret pattern in the reply of ${body.model} ("^4[" comes back as "^1^["): a regex in it may be wrong`)
  }
  if (state.compacted) {
    warn(`   ~ Venice compacted the prompt of ${body.model} (${state.compacted.originalTokens ?? '?'} estimated tokens, summary of ${state.compacted.summaryChars} characters)`)
  }
  for (const buffered of state.chunks) yield buffered

  let finish = 'stop'
  let contentForUsage = state.answer

  if (mapping.emulatedTools) {
    contentForUsage = message.content ?? ''
    if (message.tool_calls) {
      finish = 'tool_calls'
      log(`  <- tools: ${message.tool_calls.map((call) => `${call.function.name}(${call.function.arguments.slice(0, 80)})`).join(' | ')}`)
      yield chunk({
        content: message.content || '',
        tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })),
      })
    } else {
      log(`  <- no tools${message.status ? ` • status ${message.status}` : ''} • text: ${preview(message.content ?? '', 110)}`)
      yield chunk({ content: message.content ?? '' })
    }
  }

  const prompt = promptTokens(body.messages) + toolTokens
  const completion = countTokens(contentForUsage) + countTokens(state.reasoning)
  yield chunk({}, finish, {
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  })
}

/** A failed upstream image request, answered with `status`. */
class UpstreamImageError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** Runs one agent image request and returns its images. */
async function imageRequest(label, body, files, requestedModel, signal) {
  let upstream
  try {
    upstream = await upstreamChat(body, AGENT_IMAGE_PATH, signal, files)
  } catch (error) {
    throw new UpstreamImageError(error instanceof SignInError || error.signIn ? 401 : 502, error.message)
  }
  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '')
    throw new UpstreamImageError(upstream.status, `${apiBase} responded HTTP ${upstream.status}: ${text.slice(0, 400)}`)
  }
  const collector = imageCollector()
  const reader = upstream.body.getReader()
  const stream = sseReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      for (const event of stream.feed(value, done)) collector.feed(event)
      if (done) break
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw new UpstreamImageError(502, `${label} failed: ${error.message}`)
  }
  const { images, text } = collector.result()
  if (!images.length) {
    throw new UpstreamImageError(502, `${label} failed: Venice returned no image${text.trim() ? ` (agent said: ${preview(text, 200)})` : ''}`)
  }
  for (const image of images) {
    if (image.model && image.model !== requestedModel) warn(`   ~ asked for ${requestedModel}, Venice used ${image.model}`)
    if (image.flags.is_blurred || image.flags.is_content_violation) warn(`   ~ Venice flagged an image: ${JSON.stringify(image.flags)}`)
  }
  return images
}

/**
 * Runs one agent call per image, in parallel, and answers the client. Several
 * images in one call come back identical, so `n` is `n` calls.
 */
async function answerImages(res, label, instructions, files, model, format) {
  const abort = new AbortController()
  res.on('close', () => abort.abort())
  let batches
  try {
    batches = await Promise.all(instructions.map((text) => imageRequest(label, agentRequest(text, files), files, model, abort.signal)))
  } catch (error) {
    abort.abort()
    if (error instanceof UpstreamImageError) return openaiError(res, error.status, error.message)
    throw error
  }
  const images = batches.flat()
  log(`   <- ${images.length} image(s) • ${images.map((image) => `${image.width ?? '?'}x${image.height ?? '?'} ${image.data.length} B`).join(', ')}`)
  return json(res, 200, imagesResponse(images, format))
}

/** A JSON body, with a 400 instead of a 500 when it does not parse. */
function imageJson(raw) {
  try {
    return parseJsonText(raw.toString('utf8'))
  } catch {
    throw new ImageRequestError('the request body is not valid JSON')
  }
}

/** `POST /v1/images/generations` (OpenAI shape) on the free image models. */
async function handleImageGenerations(req, res) {
  const body = imageJson(await readRaw(req, MAX_IMAGE_BODY))
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new ImageRequestError('prompt is required')
  const model = pickImageModel(body.model)
  const n = parseCount(body.n)
  const size = parseSize(body.size)
  const format = parseResponseFormat(body.response_format)
  log(`-> image ${model} • n=${n}${size ? ` • ${size.width}x${size.height}` : ''} • ${preview(body.prompt, 80)}`)
  const instructions = seedsFor(n).map((seed) => generationInstruction({ prompt: body.prompt, model, size, seed }))
  return answerImages(res, 'image generation', instructions, [], model, format)
}

/** The reference images of an edit request, from multipart files or JSON data URLs. */
async function editImages(values) {
  const images = []
  for (const value of values) {
    let image = null
    if (value && typeof value === 'object' && typeof value.arrayBuffer === 'function') {
      image = imageFromBytes(value.type, Buffer.from(await value.arrayBuffer()))
      if (!image) throw new ImageRequestError(`image must be PNG, JPEG, WebP or GIF, got ${value.type || 'an untyped file'}`)
    } else {
      const url = typeof value === 'string' ? value : (value?.image_url?.url ?? value?.image_url ?? value?.url)
      image = imageFromDataUrl(url)
      if (!image) {
        throw new ImageRequestError(
          typeof url === 'string' && /^https?:/i.test(url)
            ? 'image URLs are not fetched; send the image as a file or a base64 data URL'
            : 'image must be a file or a base64 data URL of a PNG, JPEG, WebP or GIF',
        )
      }
    }
    if (!images.some((known) => known.mediaId === image.mediaId)) images.push(image)
  }
  if (!images.length) throw new ImageRequestError('image is required')
  if (images.length > MAX_IMAGES) throw new ImageRequestError(`at most ${MAX_IMAGES} images per edit`)
  return images
}

/** `POST /v1/images/edits` (OpenAI shape, multipart or JSON) on the free edit models. */
async function handleImageEdits(req, res) {
  const raw = await readRaw(req, MAX_IMAGE_BODY)
  const type = String(req.headers['content-type'] ?? '')
  let fields
  let values
  if (type.toLowerCase().startsWith('multipart/form-data')) {
    let form
    try {
      form = await new Response(raw, { headers: { 'content-type': type } }).formData()
    } catch {
      throw new ImageRequestError('the multipart body could not be read')
    }
    fields = Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === 'string'))
    values = [...form.getAll('image'), ...form.getAll('image[]')]
    if (form.has('mask')) throw new ImageRequestError('mask is not supported; describe the change in the prompt')
  } else {
    fields = imageJson(raw)
    values = [fields.image, fields.images].flat().filter((value) => value != null)
    if (fields.mask != null) throw new ImageRequestError('mask is not supported; describe the change in the prompt')
  }
  if (typeof fields.prompt !== 'string' || !fields.prompt.trim()) throw new ImageRequestError('prompt is required')
  const model = pickEditModel(fields.model)
  const n = parseCount(fields.n)
  const format = parseResponseFormat(fields.response_format)
  const images = await editImages(values)
  log(`-> edit ${model} • n=${n} • ${images.length} reference(s) • ${preview(fields.prompt, 80)}`)
  const instructions = seedsFor(n).map((seed) => editInstruction({ prompt: fields.prompt, model, seed }))
  return answerImages(res, 'image edit', instructions, images, model, format)
}

/** The upstream request for a client's, on the route and with the window the model has in the live catalogue now. */
export function mapRequest(body) {
  const mapping = toVeniceRequest(body, { window: liveModel(body?.model, liveCatalogue(), chatRouteOverride)?.window })
  // a built-in model Venice now bills or dropped is never sent (catalogue.mjs)
  const refused = refusal(body.model, liveCatalogue())
  if (refused) throw new RequestError(refused, 'model_not_available')
  mapping.route = routeOf(body.model, liveCatalogue(), chatRouteOverride)
  // honoured on the classic route only; the agent route ignores them
  mapping.sampling = samplingOptions(body, MODELS[body.model])
  return mapping
}

/** Answers one chat request, and stops working on it when the client closes the connection (a cancelled chat). */
async function handleChat(req, res) {
  const abort = new AbortController()
  // not `aborted` of the request: Node emits that only while the body is still coming in
  res.on('close', () => abort.abort())
  try {
    await answerChat(req, res, abort.signal)
  } catch (error) {
    if (!abort.signal.aborted) throw error
    log('  <- the client closed the connection, stopped')
  }
}

async function answerChat(req, res, signal) {
  const body = await readJson(req)
  const mapping = mapRequest(body)

  // Venice rejects null bytes ("String must not contain null bytes", HTTP 400)
  // and a nested leak in the system prompt breaks the whole session, so scrub
  // the outgoing payload. Tool results are the usual source (grep/cat/tail over
  // a binary file).
  const scrubbed = deepStripNulls(mapping.request)
  const scrubbedBody = deepStripNulls(body)
  const nulls = scrubbed + scrubbedBody
  if (nulls) log(`   ~ scrubbed ${nulls} NUL byte(s) before sending upstream`)

  if (dumpFile) {
    try {
      const images = mapping.images.map(({ mediaId, mimeType, data }) => ({ mediaId, mimeType, bytes: data.length }))
      writeFileSync(dumpFile, JSON.stringify({ body, mapping: { ...mapping, images } }, null, 1))
    } catch {
      /* ignore */
    }
  }

  const names = [...mapping.toolNames]
  log(
    `-> ${body.model}${mapping.route === 'classic' ? ' (classic)' : ''} • ${body.messages?.length ?? 0} msgs • ${names.length} tools${names.length ? ` [${names.join(',')}]` : ''}${mapping.deferred ? ` • ${mapping.deferred.size} by name only` : ''}${mapping.images.length ? ` • ${mapping.images.length} image(s)` : ''} • stream=${body.stream !== false}`,
  )

  let upstream
  try {
    upstream = await sendChat(mapping.request, mapping, signal)
  } catch (error) {
    if (signal.aborted) throw error
    return openaiError(res, error instanceof SignInError || error.signIn ? 401 : 502, error.message)
  }

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '')
    return openaiError(res, upstream.status, `${apiBase} responded HTTP ${upstream.status}: ${text.slice(0, 400)}`)
  }

  const chunks = openaiChunks(body, mapping, upstream.body, signal)

  if (body.stream === false) {
    const message = { role: 'assistant', content: '' }
    let finish = 'stop'
    let usage = null
    for await (const part of chunks) {
      if (part.usage) usage = part.usage
      const choice = part.choices?.[0]
      if (!choice) continue
      if (choice.delta.content) message.content += choice.delta.content
      if (choice.delta.reasoning_content) message.reasoning = (message.reasoning ?? '') + choice.delta.reasoning_content
      if (choice.delta.tool_calls) message.tool_calls = choice.delta.tool_calls.map(({ index, ...call }) => call)
      if (choice.finish_reason) finish = choice.finish_reason
    }
    if (message.tool_calls && !message.content) message.content = null
    if (!message.content && !message.tool_calls) message.content = ''
    return json(res, 200, {
      id: `chatcmpl-${randomUUID().replaceAll('-', '')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage,
    })
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })

  // Emulated tool calls can stay silent for minutes while the reply is parsed
  // and retried; a comment line keeps the client from dropping the connection.
  const keepalive = setInterval(() => {
    if (!res.writableEnded) res.write(': keepalive\n\n')
  }, 15_000)

  try {
    for await (const part of chunks) res.write(`data: ${JSON.stringify(part)}\n\n`)
    res.write('data: [DONE]\n\n')
  } catch (error) {
    if (signal.aborted) throw error
    warn('stream error:', error.message)
    // the 200 is already sent, so the error object is the only place a client can see a rate limit
    const limited = isRateLimit(error.message)
    res.write(`data: ${JSON.stringify({ error: { message: limited ? `Venice rate limit: ${error.message}` : error.message, type: limited ? 'rate_limit_error' : 'venice_web_error', ...(limited ? { code: 'rate_limit_exceeded' } : {}) } })}\n\n`)
  } finally {
    clearInterval(keepalive)
  }
  res.end()
}

export function createServer() {
  return async function handler(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`)
    try {
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        const session = await loadSession().catch(() => null)
        return json(res, 200, {
          ok: !!session,
          account: session?.email || (session?.veniceAuth ? 'wallet' : null),
          provider: providerID,
          models: liveModels().length,
          catalogue: catalogueSummary(),
          version: installedVersion(),
          update: releaseState(),
        })
      }

      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        return json(res, 200, modelList())
      }

      if (req.method === 'POST' && url.pathname.endsWith('/images/generations')) {
        return await handleImageGenerations(req, res)
      }

      if (req.method === 'POST' && url.pathname.endsWith('/images/edits')) {
        return await handleImageEdits(req, res)
      }

      if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
        return await handleChat(req, res)
      }

      if (req.method === 'POST' && url.pathname === '/reload') {
        const session = await loadSession({ force: true })
        return json(res, 200, { ok: true, account: session.email || (session.veniceAuth ? 'wallet' : null) })
      }

      openaiError(res, 404, `unknown endpoint: ${req.method} ${url.pathname}`, 'not_found')
    } catch (error) {
      if (error instanceof SignInError) return openaiError(res, 401, error.message)
      if (error instanceof ImageRequestError) return openaiError(res, error.status ?? 400, error.message, 'invalid_request_error')
      if (error instanceof RequestError) return openaiError(res, error.status, error.message, 'invalid_request_error', error.code)
      warn('request error:', error.stack ?? error.message)
      if (!res.headersSent && isRateLimit(error.message)) return openaiError(res, 429, `Venice rate limit: ${error.message}`, 'rate_limit_error', 'rate_limit_exceeded')
      if (!res.headersSent) openaiError(res, 500, error.message)
      else res.end()
    }
  }
}

export { host, port }
