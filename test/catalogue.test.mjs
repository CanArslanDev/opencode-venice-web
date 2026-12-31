import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  CLASSIC_FALLBACK_WINDOW,
  catalogueSummary,
  formatChanged,
  liveModel,
  modelState,
  readCatalogue,
  refusal,
  routeOf,
  setLiveCatalogue,
  unmeasured,
  upstreamId,
  withSummary,
} from '../src/lib/catalogue.mjs'
import { DEFAULT_MODEL, MODELS } from '../src/lib/models.mjs'
import { createServer, mapRequest } from '../src/lib/server.mjs'

/** A catalogue answer shaped like `GET /api/app/models` (sections of model entries). */
function appModels({ free = [], paid = [], inactive = [] } = {}) {
  const entry = (id, usesCredits, active = true) => ({ id, usesCredits, active, type: 'text', constraints: { temperature: { default: 0.7 } } })
  return {
    text: [...free.map((id) => entry(id, false)), ...paid.map((id) => entry(id, true))],
    other: { models: inactive.map((id) => entry(id, false, false)) },
  }
}

/** Every built-in model free, with these exceptions; the agent list holds `agent`. */
function catalogueWith({ paid = [], gone = [], agent = ['default', 'deepseek-v4-1-flash-uncensored'] } = {}) {
  const listed = Object.keys(MODELS).map((id) => (id === DEFAULT_MODEL ? 'deepseek-v4-1-flash-uncensored' : id))
  const free = listed.filter((id) => !paid.includes(id) && !gone.includes(id))
  return readCatalogue(appModels({ free, paid }), agent ? { agentModelOptions: agent.map((id) => ({ id, usesCredits: false })) } : null)
}

test('readCatalogue sorts free, paid and inactive models, in any section', () => {
  const catalogue = readCatalogue(appModels({ free: ['a', 'b'], paid: ['c'], inactive: ['d'] }), { agentModelOptions: [{ id: 'default' }, { id: 'a' }] })
  assert.deepEqual([...catalogue.free], ['a', 'b'])
  assert.deepEqual([...catalogue.paid], ['c'])
  assert.deepEqual([...catalogue.agent], ['default', 'a'])
  // inactive counts as not listed
  assert.equal(modelState('d', catalogue), 'gone')
  // no agent list read: unknown, not empty
  assert.equal(readCatalogue(appModels({ free: ['a'] })).agent, null)
  assert.throws(() => readCatalogue({ text: [] }), /no models/)
})

test('free text models the table lacks are reported, not offered', () => {
  const listed = Object.keys(MODELS).map((id) => (id === DEFAULT_MODEL ? 'deepseek-v4-1-flash-uncensored' : id))
  const catalogue = readCatalogue(appModels({ free: [...listed, 'brand-new-model'], paid: ['paid-new-model'] }))
  assert.deepEqual(unmeasured(catalogue), ['brand-new-model'])
  assert.equal(liveModel('brand-new-model', catalogue), null)
})

test('a model listed both free and paid counts as paid', () => {
  const catalogue = readCatalogue({ one: [{ id: 'x', usesCredits: false }], two: [{ id: 'x', usesCredits: true }] })
  assert.equal(modelState('x', catalogue), 'paid')
})

test('modelState follows the id Venice lists a renamed model under', () => {
  const catalogue = catalogueWith({ paid: ['qwen3-6-27b'], gone: ['qwen3-5-35b-a3b'] })
  assert.equal(modelState(DEFAULT_MODEL, catalogue), 'free')
  assert.equal(modelState('qwen3-6-27b', catalogue), 'paid')
  assert.equal(modelState('qwen3-5-35b-a3b', catalogue), 'gone')
  assert.equal(modelState('qwen3-6-27b', null), 'unknown')
})

test('the live catalogue only takes routes away from the agent route', () => {
  const stays = catalogueWith()
  assert.equal(routeOf(DEFAULT_MODEL, stays), 'agent')
  const left = catalogueWith({ agent: ['default'] })
  assert.equal(routeOf(DEFAULT_MODEL, left), 'classic')
  // a classic model listed by the agent route is not moved there: its window there is not measured
  assert.equal(routeOf('qwen3-6-27b', catalogueWith({ agent: ['default', 'qwen3-6-27b'] })), 'classic')
  // no agent list, or an override: as built in / as forced
  assert.equal(routeOf(DEFAULT_MODEL, catalogueWith({ agent: null })), 'agent')
  assert.equal(routeOf(DEFAULT_MODEL, left, 'agent'), 'agent')
  assert.equal(routeOf('qwen3-6-27b', stays, 'agent'), 'agent')
})

test('liveModel drops refused models and gives a moved model the classic window', () => {
  const catalogue = catalogueWith({ paid: ['qwen3-6-27b'], agent: ['default'] })
  assert.equal(liveModel('qwen3-6-27b', catalogue), null)
  assert.equal(liveModel('not-a-model', catalogue), null)
  const moved = liveModel(DEFAULT_MODEL, catalogue)
  assert.equal(moved.route, 'classic')
  assert.equal(moved.window, MODELS[DEFAULT_MODEL].classicWindow)
  assert.equal(liveModel('zai-org-glm-5.2', catalogue).window, MODELS['zai-org-glm-5.2'].window)
  // with no catalogue the static table applies unchanged
  assert.deepEqual(liveModel('qwen3-6-27b', null), { ...MODELS['qwen3-6-27b'], route: 'classic' })
})

test('withSummary applies what a running proxy reported, and nothing without a report', () => {
  const summary = { checked: 'x', refused: ['qwen3-6-27b'], classic: [DEFAULT_MODEL] }
  assert.equal(withSummary('qwen3-6-27b', MODELS['qwen3-6-27b'], summary), null)
  assert.equal(withSummary(DEFAULT_MODEL, MODELS[DEFAULT_MODEL], summary).window, MODELS[DEFAULT_MODEL].classicWindow)
  const unmeasured = { ...MODELS[DEFAULT_MODEL], classicWindow: undefined }
  assert.equal(withSummary(DEFAULT_MODEL, unmeasured, summary).window, CLASSIC_FALLBACK_WINDOW)
  assert.equal(withSummary('qwen3-6-27b', MODELS['qwen3-6-27b'], null), MODELS['qwen3-6-27b'])
})

test('refusal explains a paid and a dropped model, and allows the rest', () => {
  const catalogue = catalogueWith({ paid: ['qwen3-6-27b'], gone: ['qwen3-5-35b-a3b'] })
  assert.match(refusal('qwen3-6-27b', catalogue), /uses credits on Venice now/)
  assert.match(refusal('qwen3-5-35b-a3b', catalogue), /not in Venice's model catalogue/)
  assert.equal(refusal(DEFAULT_MODEL, catalogue), null)
  assert.equal(refusal('qwen3-6-27b', null), null)
})

test('a catalogue missing most built-in models is not trusted', () => {
  assert.equal(formatChanged(catalogueWith({ gone: ['qwen3-6-27b'] })), null)
  const half = Object.keys(MODELS).slice(0, Math.ceil(Object.keys(MODELS).length / 2) + 1)
  assert.match(formatChanged(catalogueWith({ gone: half })), /format change/)
})

test('the server refuses a paid model before contacting Venice, and leaves it out of /v1/models', async (t) => {
  setLiveCatalogue(catalogueWith({ paid: ['qwen3-6-27b'], agent: ['default'] }), '2026-12-19T00:00:00.000Z')
  const server = createHttpServer(createServer())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    setLiveCatalogue(null)
  })
  const base = `http://127.0.0.1:${server.address().port}`

  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3-6-27b', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const body = await response.json()
  assert.equal(response.status, 400)
  assert.equal(body.error.code, 'model_not_available')
  assert.match(body.error.message, /uses credits on Venice now/)

  const list = await (await fetch(`${base}/v1/models`)).json()
  const ids = list.data.map((model) => model.id)
  assert.ok(!ids.includes('qwen3-6-27b'))
  assert.equal(ids.length, Object.keys(MODELS).length - 1)
  const moved = list.data.find((model) => model.id === DEFAULT_MODEL)
  assert.equal(moved.route, 'classic')
  assert.equal(moved.context_length, MODELS[DEFAULT_MODEL].classicWindow)

  assert.deepEqual(catalogueSummary(), { checked: '2026-12-19T00:00:00.000Z', refused: ['qwen3-6-27b'], classic: [DEFAULT_MODEL], unmeasured: [] })
})

test('a request is mapped for the route and the window the model has now', (t) => {
  t.after(() => setLiveCatalogue(null))
  const tools = Array.from({ length: 40 }, (_, i) => ({ type: 'function', function: { name: `docs_${i}`, parameters: { type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(900) } } } } }))
  const body = { model: DEFAULT_MODEL, messages: [{ role: 'user', content: 'hi' }], tools }
  setLiveCatalogue(catalogueWith())
  const usual = mapRequest(body)
  assert.deepEqual([usual.route, usual.window, usual.deferred], ['agent', MODELS[DEFAULT_MODEL].window, undefined])
  // off the agent route it reads much less, so the long tool list is shortened
  setLiveCatalogue(catalogueWith({ agent: ['default'] }))
  const moved = mapRequest(body)
  assert.deepEqual([moved.route, moved.window, moved.deferred.size], ['classic', MODELS[DEFAULT_MODEL].classicWindow, 40])
})

test('sync leaves out what the running proxy refuses', async (t) => {
  const summary = { checked: '2026-12-19T00:00:00.000Z', refused: ['qwen3-6-27b'], classic: [DEFAULT_MODEL] }
  const proxy = createHttpServer((req, res) => {
    res.writeHead(req.url === '/health' ? 200 : 404, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.url === '/health' ? { ok: true, catalogue: summary } : {}))
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-catalogue-'))
  t.after(() => {
    proxy.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'opencode.json')
  const script = fileURLToPath(new URL('../src/sync.mjs', import.meta.url))
  const baseURL = `http://127.0.0.1:${proxy.address().port}/v1`
  // async spawn: the fake proxy runs in this process and must keep answering
  const output = await new Promise((resolve, reject) => {
    // no `opencode` on PATH: sync would ask the one of this machine for its version
    const child = spawn(process.execPath, [script, '--config', file, '--base-url', baseURL], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: dir } })
    let text = ''
    child.stdout.on('data', (chunk) => (text += chunk))
    child.stderr.on('data', (chunk) => (text += chunk))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(text) : reject(new Error(text))))
  })
  const models = JSON.parse(readFileSync(file, 'utf8')).provider['venice-web'].models
  assert.ok(!('qwen3-6-27b' in models))
  assert.equal(Object.keys(models).length, Object.keys(MODELS).length - 1)
  assert.equal(models[DEFAULT_MODEL].limit.context, MODELS[DEFAULT_MODEL].classicWindow)
  assert.match(output, /no longer free on Venice: qwen3-6-27b/)
})

test('a proxy that starts before the first login reads the catalogue right after it', { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'catalogue-login-'))
  const session = path.join(dir, 'session.json')
  // stands in for curl: every answer is a catalogue in which one model uses credits
  writeFileSync(path.join(dir, 'answer'), JSON.stringify(appModels({ free: Object.keys(MODELS).map(upstreamId).filter((id) => id !== 'qwen3-6-27b'), paid: ['qwen3-6-27b'] })))
  writeFileSync(path.join(dir, 'curl'), `#!/bin/sh
[ "$1" = --version ] && { echo "curl 8.7.1 (fake) LibreSSL"; exit 0; }
printf 'HTTP/1.1 200 OK\\r\\ncontent-type: application/json\\r\\n\\r\\n'
cat '${path.join(dir, 'answer')}'
`)
  chmodSync(path.join(dir, 'curl'), 0o755)
  const spare = createHttpServer()
  await new Promise((resolve) => spare.listen(0, '127.0.0.1', resolve))
  const { port } = spare.address()
  await new Promise((resolve) => spare.close(resolve))
  const env = { ...process.env, TMPDIR: dir, VENICE_WEB_CONFIG_DIR: dir, VENICE_WEB_SESSION: session, VENICE_WEB_CURL: path.join(dir, 'curl'), VENICE_WEB_PORT: String(port), VENICE_WEB_UPDATE: 'off' }
  const proxy = spawn(process.execPath, [fileURLToPath(new URL('../src/proxy.mjs', import.meta.url))], { env, stdio: 'ignore' })
  t.after(() => {
    proxy.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })
  /** The first health answer that is `ready`, waited for at most 5 seconds. */
  const health = async (ready) => {
    for (let i = 0; i < 100; i++, await sleep(50)) {
      const state = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.json(), () => null)
      if (state && ready(state)) return state
    }
    assert.fail('the proxy did not get there within 5 seconds')
  }
  const before = await health(() => true)
  assert.deepEqual([before.ok, before.catalogue.checked], [false, null])
  // signing in takes longer than the proxy's first look for a session
  await sleep(2_500)
  writeFileSync(session, JSON.stringify({ authType: 'venice-auth', userAgent: 'UA', veniceAuth: 'tok', uid: 'u', email: '' }))
  const { catalogue } = await health((state) => state.catalogue.checked)
  assert.deepEqual(catalogue.refused, ['qwen3-6-27b'])
})
