// The session file is shared: `login.mjs` (or a copy from another computer)
// may replace it while the proxy runs and has the session before it in memory.
import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(os.tmpdir(), 'venice-web-test-session-'))
const file = path.join(dir, 'session.json')
Object.assign(process.env, { VENICE_WEB_SESSION: file, VENICE_WEB_TRANSPORT: 'fetch' })
const { loadSession, mintToken, sessionCookie, upstreamChat } = await import('../src/lib/venice.mjs')
const { REFRESH_MS, catalogueSummary, upstreamId, watchCatalogue } = await import('../src/lib/catalogue.mjs')
const { MODELS } = await import('../src/lib/models.mjs')
after(() => rmSync(dir, { recursive: true, force: true }))

const clerk = (name) => ({ version: 1, authType: 'clerk', userAgent: `UA-${name}`, client: `cookie-${name}`, uid: `user-${name}`, sessionId: `sess-${name}`, email: name, access: 'old', expires: 0 })
const wallet = (name) => ({ version: 1, authType: 'venice-auth', userAgent: `UA-${name}`, veniceAuth: `cookie-${name}`, uid: name, email: '' })
/** Replaces the session file in one step, as `login.mjs` does. */
const login = (session) => {
  writeFileSync(`${file}.new`, JSON.stringify(session))
  renameSync(`${file}.new`, file)
}
const stored = () => JSON.parse(readFileSync(file, 'utf8'))

// Clerk and Venice, faked. Clerk hands out a token for the session in the
// address: `held` keeps answers back, `rotate` sends a new `__client` cookie
// along. `during.run` runs once, while a request to an address ending in
// `during.at` is out.
let asked
let held
let rotate
let chats
let during
let catalogueReads
let offline
const exp = Math.floor(Date.now() / 1000) + 3600
const tokenOf = (name) => `h.${Buffer.from(JSON.stringify({ sub: `user-${name}`, exp })).toString('base64url')}.s`
globalThis.fetch = async (url, { headers }) => {
  const { pathname } = new URL(url)
  const cookie = headers.get('cookie')
  if (during && pathname.endsWith(during.at)) {
    during.run()
    during = null
  }
  if (pathname.endsWith('/tokens')) {
    const name = /sess-(\w+)/.exec(pathname)[1]
    asked.push(cookie)
    await held[name]
    return new Response(JSON.stringify({ jwt: tokenOf(name) }), { headers: rotate ? { 'set-cookie': `__client=${rotate}; Path=/; HttpOnly` } : {} })
  }
  if (pathname.endsWith('/client_attestation/mint')) return Response.json({ token: `for ${cookie}` })
  if (pathname === '/api/app/models') {
    catalogueReads++
    if (offline) throw new TypeError('fetch failed')
    return Response.json({ text: Object.keys(MODELS).map((id) => ({ id: upstreamId(id), usesCredits: false })) })
  }
  if (pathname.endsWith('/configuration_options')) return Response.json({ agentModelOptions: [] })
  chats.push({ cookie, userAgent: headers.get('user-agent'), token: headers.get('authorization'), attestation: headers.get('x-venice-client-attestation') })
  return new Response('ok')
}
/** Holds the answer for `name` back; the returned function lets it go. */
const holdBack = (name) => {
  const { promise, resolve } = Promise.withResolvers()
  held[name] = promise
  return resolve
}
const tick = () => new Promise((resolve) => setImmediate(resolve))

beforeEach(async () => {
  asked = []
  held = {}
  rotate = null
  chats = []
  during = null
  catalogueReads = 0
  offline = false
  login(clerk('ada'))
  await loadSession({ force: true })
})

test('a login while the proxy runs counts from the next request on, without a restart', async () => {
  assert.equal(await mintToken(), tokenOf('ada'))
  login(clerk('bob'))
  assert.equal(await mintToken(), tokenOf('bob'))
  assert.deepEqual(asked, ['__client=cookie-ada', '__client=cookie-bob'])
  assert.equal(stored().client, 'cookie-bob')
  assert.equal((await loadSession()).email, 'bob')
})

test('a token that was on its way during the login does not bring the old session back', async () => {
  for (const cookie of [null, 'cookie-ada-rotated']) {
    login(clerk('ada'))
    rotate = cookie
    const release = holdBack('ada')
    const before = mintToken()
    await tick()
    login(clerk('bob'))
    release()
    assert.equal(await before, tokenOf('ada'))
    assert.deepEqual(stored(), clerk('bob'))
    assert.equal((await loadSession()).client, 'cookie-bob')
  }
})

test('the first request after a login gets its own token, not the one the old session waits for', { timeout: 5000 }, async (t) => {
  const releaseAda = holdBack('ada')
  const releaseBob = holdBack('bob')
  t.after(() => (releaseAda(), releaseBob()))
  const before = mintToken()
  await tick()
  login(clerk('bob'))
  const first = mintToken()
  await tick()
  assert.deepEqual(asked, ['__client=cookie-ada', '__client=cookie-bob'])
  releaseAda()
  assert.equal(await before, tokenOf('ada'))
  // the end of the old one does not make the next request ask for a third
  const second = mintToken()
  await tick()
  releaseBob()
  assert.deepEqual(await Promise.all([first, second]), [tokenOf('bob'), tokenOf('bob')])
  assert.equal(asked.length, 2)
  assert.equal(stored().client, 'cookie-bob')
})

test('requests at the same time still share one token', async () => {
  const tokens = await Promise.all([mintToken(), mintToken(), mintToken()])
  assert.equal(new Set(tokens).size, 1)
  assert.equal(asked.length, 1)
  await mintToken({ force: true })
  assert.equal(asked.length, 2)
})

test('a request is sent as one session, also when a login comes in halfway', async () => {
  const sentAs = (session, name) => ({
    cookie: sessionCookie(session),
    userAgent: `UA-${name}`,
    token: session.client ? `Bearer ${tokenOf(name)}` : null,
    attestation: `for ${sessionCookie(session)}`,
  })
  for (const [at, old, next] of [
    ['/tokens', clerk('ada'), clerk('bob')],
    ['/tokens', clerk('ada'), wallet('bob')],
    ['/mint', clerk('ada'), clerk('bob')],
    ['/mint', clerk('ada'), wallet('bob')],
    ['/mint', wallet('ada'), clerk('bob')],
  ]) {
    login(old)
    chats = []
    during = { at, run: () => login(next) }
    await upstreamChat({})
    await upstreamChat({})
    assert.deepEqual(chats, [sentAs(old, 'ada'), sentAs(next, 'bob')])
    assert.equal(sessionCookie(stored()), sessionCookie(next))
  }
})

test('a rotated cookie is stored, readable only by the user', async () => {
  rotate = 'cookie-ada-rotated'
  await mintToken()
  assert.equal(stored().client, 'cookie-ada-rotated')
  assert.equal(stored().access, tokenOf('ada'))
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('the tokens another proxy stores in the same file are not a login', async (t) => {
  const logged = t.mock.method(console, 'log', () => {}).mock
  const session = await loadSession()
  const fromTheOther = { ...clerk('ada'), access: 'its token', expires: 1 }
  login(fromTheOther)
  assert.equal(await loadSession(), session)
  assert.equal(logged.callCount(), 0)
  // but as good as an own one while they last
  login({ ...clerk('ada'), access: 'its next token', expires: Date.now() + 60_000 })
  assert.equal(await mintToken(), 'its next token')
  assert.deepEqual(asked, [])
  login({ ...clerk('ada'), access: 'its first token', expires: 1 })
  assert.equal(await mintToken(), 'its next token')
  // and a cookie rotated for this proxy is not lost to them
  rotate = 'cookie-ada-rotated'
  await mintToken({ force: true })
  assert.equal(stored().client, 'cookie-ada-rotated')
})

test('a login that comes in while the proxy writes the file stays', async (t) => {
  const write = fs.writeFileSync
  t.after(() => {
    fs.writeFileSync = write
    syncBuiltinESMExports()
  })
  fs.writeFileSync = (target, ...rest) => {
    write(target, ...rest)
    if (target !== `${file}.new`) login(clerk('bob'))
  }
  syncBuiltinESMExports()
  await mintToken()
  assert.deepEqual(stored(), clerk('bob'))
  assert.deepEqual(readdirSync(dir), ['session.json'])
})

test('a session file that cannot be used is not written over, and the log says so once', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {}).mock
  const broken = ['', '{"userAgent":"UA","client":"cookie-bob', '{"userAgent":"UA"}', 'null']
  for (const text of broken) {
    writeFileSync(file, text)
    assert.equal(await mintToken({ force: true }), tokenOf('ada'))
    assert.equal(readFileSync(file, 'utf8'), text)
  }
  const lines = warned.calls.map((call) => call.arguments.join(' '))
  assert.equal(lines.length, 2)
  assert.match(lines[0], /not valid JSON/)
  assert.match(lines[1], /incomplete/)
  assert.doesNotMatch(lines.join(), /cookie-bob/)
  login(clerk('bob'))
  assert.equal(await mintToken(), tokenOf('bob'))
})

test('a deleted session file is written again', async () => {
  rmSync(file)
  assert.equal(await mintToken(), tokenOf('ada'))
  assert.equal(stored().client, 'cookie-ada')
})

test('the catalogue is tried again soon until it could be read once (no login or no network at the start)', async (t) => {
  t.mock.method(console, 'warn', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wait = async (ms) => {
    t.mock.timers.tick(ms)
    for (let i = 0; i < 20; i++) await tick()
  }
  offline = true
  watchCatalogue()
  await wait(0)
  assert.equal(catalogueReads, 1)
  await wait(60_000)
  assert.equal(catalogueReads, 2)
  assert.equal(catalogueSummary().checked, null)
  offline = false
  await wait(119_999)
  assert.equal(catalogueReads, 2)
  await wait(1)
  assert.equal(catalogueReads, 3)
  assert.ok(catalogueSummary().checked)
  // from then on at the usual pace, also after a failure
  offline = true
  await wait(REFRESH_MS - 1)
  assert.equal(catalogueReads, 3)
  await wait(1)
  assert.equal(catalogueReads, 4)
  await wait(REFRESH_MS - 1)
  assert.equal(catalogueReads, 4)
})
