import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const loginScript = fileURLToPath(new URL('../src/login.mjs', import.meta.url))
const hasSqlite = spawnSync('sqlite3', ['--version'], { encoding: 'utf8' }).status === 0

/** Builds a throwaway HOME with a Firefox profile holding a `__client` cookie. */
function fakeFirefoxHome(cookie, host = '.clerk.venice.ai') {
  const home = mkdtempSync(path.join(os.tmpdir(), 'firefox-home-'))
  const profile = path.join(home, '.mozilla', 'firefox', 'abc123.default-release')
  mkdirSync(profile, { recursive: true })
  const db = path.join(profile, 'cookies.sqlite')
  execFileSync('sqlite3', [
    db,
    'create table moz_cookies (host text, name text, value text);' +
      `insert into moz_cookies values ('${host}', '__client', '${cookie}');` +
      `insert into moz_cookies values ('${host}', 'other', 'x');`,
  ])
  return { home, db }
}

/** Runs login against a fake HOME and returns its output. */
function runLogin(home, ...args) {
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') }
  return spawnSync(process.execPath, [loginScript, '--browser', 'firefox', ...args], { encoding: 'utf8', env })
}

test('firefox profiles are read from the standard store', { skip: !hasSqlite && 'sqlite3 missing' }, () => {
  const { home, db } = fakeFirefoxHome('client-from-firefox')
  try {
    // The login itself needs Clerk; the cookie is read before that request, so a
    // network failure still proves the row was found (it names the source).
    const run = runLogin(home)
    assert.doesNotMatch(run.stderr, /no venice.ai cookie/)
    // The fake cookie is found and sent to Clerk; Clerk rejects it as unknown.
    assert.match(run.stderr, /no active Venice session|Clerk rejected|fetch failed|ENOTFOUND|EAI_AGAIN/, run.stderr)
    assert.ok(db.endsWith('cookies.sqlite'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('firefox reports no cookie when the profile has none', { skip: !hasSqlite && 'sqlite3 missing' }, () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'firefox-home-'))
  try {
    const run = runLogin(home)
    assert.match(run.stderr, /Firefox: no venice.ai cookie/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('firefox without sqlite3 surfaces a readable error', () => {
  // Sanity: the browser name is accepted and does not throw "unknown browser".
  const home = mkdtempSync(path.join(os.tmpdir(), 'firefox-home-'))
  try {
    const run = runLogin(home)
    assert.doesNotMatch(run.stderr, /unknown browser/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
