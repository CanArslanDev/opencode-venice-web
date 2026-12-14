import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clientFromString, veniceAuthFromString } from '../src/lib/cookies.mjs'
import { isWalletSession } from '../src/lib/venice.mjs'

const veniceModule = pathToFileURL(fileURLToPath(new URL('../src/lib/venice.mjs', import.meta.url))).href

test('veniceAuthFromString parses a cookie header and a JSON export', () => {
  assert.equal(veniceAuthFromString('__venice-auth.session-token=abc123'), 'abc123')
  assert.equal(veniceAuthFromString('other=1; __venice-auth.session-token=tok; x=2'), 'tok')
  assert.equal(veniceAuthFromString('cookie: __venice-auth.session-token=tok2'), 'tok2')
  assert.equal(
    veniceAuthFromString(JSON.stringify([{ name: '__venice-auth.session-token', value: 'json-tok' }])),
    'json-tok',
  )
  assert.throws(() => veniceAuthFromString('__client=only-clerk'), /no __venice-auth.session-token/)
})

test('clientFromString still parses the Clerk cookie next to a wallet one', () => {
  assert.equal(clientFromString('__client=clerk-tok; __venice-auth.session-token=wallet-tok'), 'clerk-tok')
})

test('only authType venice-auth counts as a wallet session', () => {
  assert.equal(isWalletSession({ authType: 'venice-auth' }), true)
  assert.equal(isWalletSession({ authType: 'clerk' }), false)
  assert.equal(isWalletSession({}), false)
})

// readSession resolves the session file from config at import time, so each
// case runs in a subprocess with VENICE_WEB_SESSION pointing at a temp file.
function readSessionWith(state) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wallet-session-test-'))
  try {
    const file = path.join(dir, 'session.json')
    writeFileSync(file, JSON.stringify(state))
    const runner = path.join(dir, 'runner.mjs')
    writeFileSync(runner, `
      import { readSession } from ${JSON.stringify(veniceModule)}
      try {
        const s = await readSession()
        console.log(JSON.stringify({ ok: true, authType: s.authType ?? null, hasVeniceAuth: !!s.veniceAuth, hasClient: !!s.client }))
      } catch (error) {
        console.log(JSON.stringify({ ok: false, signIn: !!error.signIn }))
      }
    `)
    const run = spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      env: { ...process.env, VENICE_WEB_SESSION: file },
    })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout.trim())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a wallet session file is accepted without a Clerk client cookie', () => {
  const state = { version: 1, authType: 'venice-auth', userAgent: 'UA', veniceAuth: 'tok', uid: '0xabc', email: '' }
  assert.deepEqual(readSessionWith(state), { ok: true, authType: 'venice-auth', hasVeniceAuth: true, hasClient: false })
})

test('a Clerk session file still works, and an incomplete one is a sign-in error', () => {
  assert.deepEqual(
    readSessionWith({ userAgent: 'UA', client: 'tok' }),
    { ok: true, authType: null, hasVeniceAuth: false, hasClient: true },
  )
  assert.deepEqual(readSessionWith({ userAgent: 'UA' }), { ok: false, signIn: true })
})
