/**
 * Venice's live catalogue, read with the user's own session, keeps the
 * static table in models.mjs honest between releases. It can only take
 * things away:
 *
 *  - a model the catalogue (`GET /api/app/models`) now marks
 *    `usesCredits: true`, or no longer lists as active, is refused instead of
 *    being sent, so no credit is ever spent by surprise;
 *  - an agent-route model that left the agent route's own list
 *    (`GET /api/v2/agents/configuration_options`) goes to the classic route,
 *    since the agent route answers every other id with DeepSeek.
 *
 * New models never appear from here: how much of a prompt a model really
 * reads and whether it sees images have to be measured first
 * (docs/PROTOCOL.md §2d), so adding one stays a release. When the catalogue
 * cannot be read, the static table applies unchanged.
 */
import { apiBase } from './config.mjs'
import { log, warn } from './log.mjs'
import { MODEL_ALIASES, MODELS, routeFor } from './models.mjs'
import { veneziaFetch } from './venice.mjs'

/** How often a running proxy reads the catalogue again. */
export const REFRESH_MS = 6 * 3_600_000

/**
 * What the classic route is assumed to read of a model measured only on the
 * agent route: 32k tokens is what most models read there (docs/PROTOCOL.md §2d).
 */
export const CLASSIC_FALLBACK_WINDOW = 32000

/** The id Venice lists a model under (the proxy keeps a few older names). */
export const upstreamId = (id) => MODEL_ALIASES[id] ?? id

/**
 * Turns the two catalogue answers into the sets the guard needs. `agentOptions`
 * may be null (not read): the agent route's list is then unknown and routes
 * stay as the static table has them.
 *
 * `text` holds the free text models, for spotting ones the table lacks.
 *
 * @returns {{ free: Set<string>, paid: Set<string>, text: Set<string>, agent: Set<string>|null }}
 */
export function readCatalogue(appModels, agentOptions = null) {
  const free = new Set()
  const paid = new Set()
  const text = new Set()
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk)
    if (!value || typeof value !== 'object') return
    // an inactive entry counts as not listed
    if (typeof value.id === 'string' && typeof value.usesCredits === 'boolean' && value.active !== false) {
      ;(value.usesCredits ? paid : free).add(value.id)
      if (!value.usesCredits && value.type === 'text') text.add(value.id)
    }
    Object.values(value).forEach(walk)
  }
  walk(appModels)
  if (free.size === 0 && paid.size === 0) throw new Error('the catalogue lists no models')
  // a model listed both ways (two sections) counts as paid
  for (const id of paid) {
    free.delete(id)
    text.delete(id)
  }
  const options = agentOptions?.agentModelOptions
  const agent = Array.isArray(options) ? new Set(options.map((option) => option?.id).filter((id) => typeof id === 'string')) : null
  return { free, paid, text, agent }
}

/** Free text models Venice lists that the static table does not have: to be measured, not offered. */
export function unmeasured(catalogue) {
  if (!catalogue?.text) return []
  const known = new Set(Object.keys(MODELS).map(upstreamId))
  return [...catalogue.text].filter((id) => !known.has(id)).sort()
}

/**
 * Whether a model may be sent: `free`, `paid` (now uses credits), `gone`
 * (not listed as active any more) or `unknown` (no catalogue read yet).
 */
export function modelState(id, catalogue) {
  if (!catalogue) return 'unknown'
  const listed = upstreamId(id)
  if (catalogue.free.has(listed)) return 'free'
  if (catalogue.paid.has(listed)) return 'paid'
  return 'gone'
}

/**
 * The chat route for a model: `override` (`VENICE_WEB_CHAT_ROUTE`) wins, then
 * the static table, except that an agent-route model missing from the agent
 * route's live list goes to the classic route.
 */
export function routeOf(id, catalogue, override) {
  const route = routeFor(id, override)
  if (override || route !== 'agent' || !catalogue?.agent) return route
  return catalogue.agent.has(upstreamId(id)) ? 'agent' : 'classic'
}

/**
 * A static-table model as it stands with the live catalogue: `null` when it
 * may not be sent, else the entry with its live `route`. A model moved to the
 * classic route gets the classic window, measured (`classicWindow`) or assumed.
 */
export function liveModel(id, catalogue, override) {
  const model = MODELS[id]
  if (!model) return null
  const state = modelState(id, catalogue)
  if (state === 'paid' || state === 'gone') return null
  const route = routeOf(id, catalogue, override)
  if (route === 'classic' && model.route === 'agent') {
    return { ...model, route, window: model.classicWindow ?? CLASSIC_FALLBACK_WINDOW }
  }
  return { ...model, route }
}

/**
 * A static-table model as a running proxy reports it in `/health`
 * (`catalogueSummary()`): `null` when refused, moved to the classic route when
 * it left the agent route's list. Used by `sync`, which runs apart from the
 * proxy; a proxy without the summary (older, or not running) changes nothing.
 */
export function withSummary(id, model, summary) {
  if (summary?.refused?.includes(id)) return null
  if (summary?.classic?.includes(id) && model.route === 'agent') {
    return { ...model, route: 'classic', window: model.classicWindow ?? CLASSIC_FALLBACK_WINDOW }
  }
  return model
}

/** Why a model is refused, for the error the client sees; null when it may be sent. */
export function refusal(id, catalogue) {
  const state = modelState(id, catalogue)
  if (state === 'paid') {
    return `${id} uses credits on Venice now, so venice-web does not send it. Pick another model; venice-web-sync refreshes OpenCode's model list.`
  }
  if (state === 'gone') {
    return `${id} is not in Venice's model catalogue any more. Pick another model; venice-web-sync refreshes OpenCode's model list.`
  }
  return null
}

/**
 * A format change must not switch the proxy off: a read in which most of the
 * built-in models are missing is not trusted. Returns why, or null.
 */
export function formatChanged(catalogue) {
  const ids = Object.keys(MODELS)
  const missing = ids.filter((id) => modelState(id, catalogue) === 'gone').length
  return missing > ids.length / 2 ? `${missing} of ${ids.length} built-in models are not in it, which looks like a format change` : null
}

// ------------------------------------------------------------------ live state

let current = null
let checkedAt = null

/** The catalogue last read, or null when none could be read yet. */
export const liveCatalogue = () => current

/** Puts a catalogue in use (`refreshCatalogue()`, and tests). */
export function setLiveCatalogue(catalogue, at = new Date().toISOString()) {
  current = catalogue
  checkedAt = catalogue ? at : null
}

/**
 * When the catalogue was last read successfully (ISO string), what it took
 * away, and which new free models it lists that are not measured yet.
 */
export function catalogueSummary() {
  if (!current) return { checked: null, refused: [], classic: [], unmeasured: [] }
  const ids = Object.keys(MODELS)
  return {
    checked: checkedAt,
    refused: ids.filter((id) => ['paid', 'gone'].includes(modelState(id, current))),
    classic: ids.filter((id) => MODELS[id].route === 'agent' && modelState(id, current) === 'free' && routeOf(id, current) === 'classic'),
    unmeasured: unmeasured(current),
  }
}

async function getJson(pathname) {
  const response = await veneziaFetch(`${apiBase}${pathname}`)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`${pathname}: HTTP ${response.status}`)
  }
  return response.json()
}

/**
 * Reads the catalogue and logs what changed for the static table. Never
 * throws: on a failure the previous catalogue (or none) stays in use.
 */
export async function refreshCatalogue() {
  try {
    const appModels = await getJson('/api/app/models')
    const agentOptions = await getJson('/api/v2/agents/configuration_options').catch((error) => {
      warn(`catalogue: agent route list not read (${error.message}); routes stay as built in`)
      return null
    })
    const next = readCatalogue(appModels, agentOptions)
    const doubt = formatChanged(next)
    if (doubt) throw new Error(doubt)
    const before = catalogueSummary()
    setLiveCatalogue(next)
    const after = catalogueSummary()
    for (const id of after.refused.filter((id) => !before.refused.includes(id))) {
      warn(`catalogue: ${id} is ${modelState(id, current) === 'paid' ? 'no longer free' : 'gone'} on Venice; requests for it are refused`)
    }
    for (const id of after.classic.filter((id) => !before.classic.includes(id))) {
      warn(`catalogue: ${id} left the agent route's list; it goes to the classic route`)
    }
    for (const id of after.unmeasured.filter((id) => !before.unmeasured.includes(id))) {
      log(`catalogue: Venice lists a new free model, ${id}; it is offered once its window is measured (docs/PROTOCOL.md §2d)`)
    }
    if (!before.checked) log(`catalogue: read (${after.refused.length} built-in model(s) refused, ${after.classic.length} moved to the classic route)`)
  } catch (error) {
    warn(`catalogue: not read (${error.message}); ${current ? 'keeping the last one' : 'using the built-in list'}`)
  }
  return current
}

/**
 * Reads the catalogue now and every `REFRESH_MS`. Until a first read works (no
 * login yet, no network yet) it is tried again after 1, 2, 4, ... minutes.
 */
export async function watchCatalogue(retryMs = 60_000) {
  const read = await refreshCatalogue()
  setTimeout(watchCatalogue, read ? REFRESH_MS : Math.min(retryMs, REFRESH_MS), retryMs * 2).unref()
}
