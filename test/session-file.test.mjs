// The session file is shared: `login.mjs` (or a copy from another computer)
// may replace it while the proxy runs and has the session before it in memory.
import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(os.tmpdir(), 'venice-web-test-session-'))
const file = path.join(dir, 'session.json')
process.env.VENICE_WEB_SESSION = file
const { loadSession, mintToken } = await import('../src/lib/venice.mjs')
after(() => rmSync(dir, { recursive: true, force: true }))

const session = (name) => ({ version: 1, authType: 'clerk', userAgent: 'UA', client: `cookie-${name}`, uid: `user-${name}`, sessionId: `sess-${name}`, email: name, access: 'old', expires: 0 })
/** Replaces the session file in one step, as `login.mjs` does. */
const login = (name) => {
  writeFileSync(`${file}.new`, JSON.stringify(session(name)))
  renameSync(`${file}.new`, file)
}
const stored = () => JSON.parse(readFileSync(file, 'utf8'))

// Clerk, faked: hands out a token for the session in the address. `held` keeps
// answers back, `rotate` sends a new `__client` cookie along.
let asked
let held
let rotate
const exp = Math.floor(Date.now() / 1000) + 3600
const tokenOf = (name) => `h.${Buffer.from(JSON.stringify({ sub: `user-${name}`, exp })).toString('base64url')}.s`
globalThis.fetch = async (url, { headers }) => {
  const name = /sessions\/sess-(\w+)\/tokens/.exec(url)[1]
  asked.push(headers.get('cookie'))
  await held[name]
  return new Response(JSON.stringify({ jwt: tokenOf(name) }), { headers: rotate ? { 'set-cookie': `__client=${rotate}; Path=/; HttpOnly` } : {} })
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
  login('ada')
  await loadSession({ force: true })
})

test('a login while the proxy runs counts from the next request on, without a restart', async () => {
  assert.equal(await mintToken(), tokenOf('ada'))
  login('bob')
  assert.equal(await mintToken(), tokenOf('bob'))
  assert.deepEqual(asked, ['__client=cookie-ada', '__client=cookie-bob'])
  assert.equal(stored().client, 'cookie-bob')
  assert.equal((await loadSession()).email, 'bob')
})

test('a token that was on its way during the login does not bring the old session back', async () => {
  for (const cookie of [null, 'cookie-ada-rotated']) {
    login('ada')
    rotate = cookie
    const release = holdBack('ada')
    const before = mintToken()
    await tick()
    login('bob')
    release()
    assert.equal(await before, tokenOf('ada'))
    assert.deepEqual(stored(), session('bob'))
    assert.equal((await loadSession()).client, 'cookie-bob')
  }
})

test('the first request after a login gets its own token, not the one the old session waits for', { timeout: 5000 }, async (t) => {
  const releaseAda = holdBack('ada')
  const releaseBob = holdBack('bob')
  t.after(() => (releaseAda(), releaseBob()))
  const before = mintToken()
  await tick()
  login('bob')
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

test('a rotated cookie is stored, readable only by the user', async () => {
  rotate = 'cookie-ada-rotated'
  await mintToken()
  assert.equal(stored().client, 'cookie-ada-rotated')
  assert.equal(stored().access, tokenOf('ada'))
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('a session file that is half written or incomplete is neither used nor written over', async () => {
  for (const text of ['', '{"version": 1, "cli', '{"userAgent":"UA"}', 'null']) {
    writeFileSync(file, text)
    assert.equal(await mintToken({ force: true }), tokenOf('ada'))
    assert.equal(readFileSync(file, 'utf8'), text)
  }
  login('bob')
  assert.equal(await mintToken(), tokenOf('bob'))
})

test('a deleted session file is written again', async () => {
  rmSync(file)
  assert.equal(await mintToken(), tokenOf('ada'))
  assert.equal(stored().client, 'cookie-ada')
})
