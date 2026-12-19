import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findCookies } from '../src/lib/cookies.mjs'

const skip = spawnSync('sqlite3', ['--version']).status !== 0 && 'sqlite3 missing'

/** Where Firefox keeps its profiles under a given HOME, on this platform. */
const profileRoot = (home) =>
  process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles') : path.join(home, '.mozilla', 'firefox')

/** Adds a Firefox profile whose `cookies.sqlite` holds the given [host, name, value] rows. */
function addProfile(home, name, rows) {
  const dir = path.join(profileRoot(home), name)
  mkdirSync(dir, { recursive: true })
  const inserts = rows.map(([host, cookie, value]) => `insert into moz_cookies values ('${host}', '${cookie}', '${value}');`).join('')
  execFileSync('sqlite3', [path.join(dir, 'cookies.sqlite'), `create table moz_cookies (host text, name text, value text);${inserts}`])
}

/**
 * Runs `fn` with HOME and TMPDIR inside a throwaway directory. Nothing here
 * talks to the network: the cookie reader is called directly, not the login.
 */
function withFakeHome(fn) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'firefox-home-'))
  const tmp = path.join(home, 'tmp')
  mkdirSync(tmp)
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR }
  process.env.HOME = home
  process.env.TMPDIR = tmp
  try {
    return fn(home, tmp)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(home, { recursive: true, force: true })
  }
}

test('firefox: every profile is tried until one holds the session', { skip }, () => {
  withFakeHome((home) => {
    // sorts first and has a database, but no venice.ai session in it
    addProfile(home, 'aaaa.default-release', [['.example.com', '__client', 'not-venice']])
    addProfile(home, 'bbbb.default', [['.clerk.venice.ai', '__client', 'client-from-firefox'], ['.clerk.venice.ai', 'other', 'x']])
    const found = findCookies({ browser: 'firefox' })
    assert.equal(found.client, 'client-from-firefox')
    assert.equal(found.veniceAuth, null)
    assert.equal(found.source, 'Firefox')
    assert.match(found.userAgent, /Gecko\/20100101 Firefox\/\d+\.0$/)
  })
})

test('firefox: a wallet sign-in cookie is read', { skip }, () => {
  withFakeHome((home) => {
    addProfile(home, 'cccc.default-release', [['.venice.ai', '__venice-auth.session-token', 'wallet-token']])
    const found = findCookies({ browser: 'firefox' })
    assert.equal(found.client, null)
    assert.equal(found.veniceAuth, 'wallet-token')
  })
})

test('firefox: no profile with a venice.ai session is reported as such', { skip }, () => {
  withFakeHome((home) => {
    addProfile(home, 'dddd.default-release', [['.example.com', '__client', 'not-venice']])
    assert.throws(() => findCookies({ browser: 'firefox' }), /Firefox: no venice\.ai cookie/)
  })
  withFakeHome(() => {
    assert.throws(() => findCookies({ browser: 'firefox' }), /Firefox: no venice\.ai cookie/)
  })
})

test('the copied cookie database is deleted after reading', { skip }, () => {
  withFakeHome((home, tmp) => {
    addProfile(home, 'eeee.default-release', [['.clerk.venice.ai', '__client', 'client-from-firefox']])
    findCookies({ browser: 'firefox' })
    assert.deepEqual(readdirSync(tmp), [])
  })
})
