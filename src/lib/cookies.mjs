/**
 * Browser cookie extraction.
 *
 * Venice web auth is a long-lived Clerk `__client` cookie, or Venice's own
 * `__venice-auth.session-token` cookie after a wallet sign-in. Chromium based
 * browsers encrypt cookies with a key stored in the OS keychain, so we read the
 * key, decrypt the cookie, and stop there - nothing is written back to the
 * browser and no password is stored. Firefox stores cookies in a plain SQLite
 * `cookies.sqlite` with no encryption, so its rows are read directly.
 *
 * Supported automatically: Brave, Chrome, Edge, Chromium, Firefox on macOS
 * (Keychain) and Linux (secret-tool / gnome-keyring, falling back to the
 * well-known "peanuts" password used when no keyring is available). Anything
 * else can be passed with `--cookie` + `--ua`.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

export const BROWSERS = {
  brave: { mac: 'BraveSoftware/Brave-Browser', linux: 'BraveSoftware/Brave-Browser', app: '/Applications/Brave Browser.app', keychain: 'Brave Safe Storage', secret: ['application', 'brave'], label: 'Brave' },
  chrome: { mac: 'Google/Chrome', linux: 'google-chrome', app: '/Applications/Google Chrome.app', keychain: 'Chrome Safe Storage', secret: ['application', 'chrome'], label: 'Chrome' },
  edge: { mac: 'Microsoft Edge', linux: 'microsoft-edge', app: '/Applications/Microsoft Edge.app', keychain: 'Microsoft Edge Safe Storage', secret: ['application', 'chrome'], label: 'Edge' },
  chromium: { mac: 'Chromium', linux: 'chromium', app: '/Applications/Chromium.app', keychain: 'Chromium Safe Storage', secret: ['application', 'chromium'], label: 'Chromium' },
  firefox: { kind: 'firefox', mac: 'Firefox', linux: 'mozilla/firefox', app: '/Applications/Firefox.app', label: 'Firefox' },
}

const COOKIE_HOSTS = ['.clerk.venice.ai', 'clerk.venice.ai', '.venice.ai']

const profiles = (name) => (name ? [name] : ['Default', 'Profile 1', 'Profile 2', 'Profile 3'])

/** Firefox stores cookies unencrypted, one `cookies.sqlite` per profile directory. */
function firefoxProfiles(profile) {
  const home = homedir()
  const dirs = []
  const add = (root, only) => {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        if (profile ? entry.name !== profile : only && !only(entry.name)) continue
        dirs.push(path.join(root, entry.name))
      }
    } catch {
      /* no Firefox profiles here */
    }
  }
  if (process.platform === 'darwin') {
    add(path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles'))
  } else {
    add(path.join(home, '.mozilla', 'firefox'), (name) => name.endsWith('.default') || name.endsWith('.default-release'))
    // Flatpak keeps its own profile store; snap and native share ~/.mozilla.
    add(path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'), (name) => name.endsWith('.default') || name.endsWith('.default-release'))
  }
  // Every profile is tried in turn; the release profile first, since a new
  // install also creates an unused `.default` next to it.
  const rank = (dir) => (dir.endsWith('.default-release') ? 0 : 1)
  return dirs.sort((a, b) => rank(a) - rank(b)).map((dir) => path.join(dir, 'cookies.sqlite'))
}

function candidatePaths(browser, profile) {
  if (browser.kind === 'firefox') return firefoxProfiles(profile)
  const home = homedir()
  if (process.platform === 'darwin') {
    const root = path.join(home, 'Library', 'Application Support', browser.mac)
    return profiles(profile).map((dir) => path.join(root, dir, 'Cookies'))
  }
  const roots = [path.join(home, '.config'), path.join(home, '.var', 'app')]
  const dirs = []
  for (const root of roots) {
    if (browser.linux.includes('/')) dirs.push(path.join(root, browser.linux))
    else dirs.push(path.join(root, browser.linux))
  }
  const out = []
  for (const dir of dirs) for (const prof of profiles(profile === 'Default' ? undefined : profile)) {
    out.push(path.join(dir, prof, 'Cookies'))
    out.push(path.join(dir, `${prof}-Cookies`))
  }
  return out
}

function passwordFor(browser) {
  if (process.platform === 'darwin') {
    return execFileSync('security', ['find-generic-password', '-s', browser.keychain, '-w'], { encoding: 'utf8' }).trim()
  }
  // Linux: secret-tool lookup, fall back to the no-keyring default.
  try {
    const value = execFileSync('secret-tool', ['lookup', ...browser.secret], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (value) return value
  } catch {
    /* fall through */
  }
  return 'peanuts'
}

function decrypt(value, key) {
  let payload = value
  const prefix = payload.subarray(0, 3).toString()
  if (prefix === 'v10' || prefix === 'v11') payload = payload.subarray(3)
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  let out = Buffer.concat([decipher.update(payload), decipher.final()])
  const pad = out[out.length - 1]
  if (pad >= 1 && pad <= 16) out = out.subarray(0, out.length - pad)
  // Chromium >= 130 prefixes the plaintext with a SHA256 of the host key.
  if (out.length > 32) {
    try {
      new TextDecoder('utf8', { fatal: true }).decode(out)
    } catch {
      out = out.subarray(32)
    }
  }
  return out.toString('utf8')
}

function browserUserAgent(browser) {
  if (browser.kind === 'firefox') {
    const version = firefoxVersion(browser) ?? '128'
    return process.platform === 'darwin'
      ? `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${version}.0) Gecko/20100101 Firefox/${version}.0`
      : `Mozilla/5.0 (X11; Linux x86_64; rv:${version}.0) Gecko/20100101 Firefox/${version}.0`
  }
  if (process.platform === 'darwin') {
    const plist = path.join(browser.app, 'Contents', 'Info.plist')
    if (existsSync(plist)) {
      const version = execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim()
      const major = version.split('.')[0] || '131'
      return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
    }
  }
  return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
}

/** Reads the installed Firefox major version so the UA matches the cookie owner. */
function firefoxVersion(browser) {
  try {
    if (process.platform === 'darwin') {
      const plist = path.join(browser.app, 'Contents', 'Info.plist')
      if (!existsSync(plist)) return null
      return execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim().split('.')[0] || null
    }
    const out = execFileSync('firefox', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return /Firefox\/(\d+)/.exec(out)?.[1] ?? null
  } catch {
    return null
  }
}

/** Copies a live cookie DB out of the way, returns its rows and deletes the copy. */
function readRows(db, isFirefox) {
  const dir = mkdtempSync(path.join(tmpdir(), 'venice-cookie-'))
  try {
    const copy = path.join(dir, 'Cookies')
    copyFileSync(db, copy)
    // Firefox keeps WAL journaling; a hot copy needs its sidecars to see recent writes.
    if (isFirefox) {
      for (const ext of ['-wal', '-shm']) if (existsSync(`${db}${ext}`)) copyFileSync(`${db}${ext}`, `${copy}${ext}`)
    }
    const sql = isFirefox
      ? `select host,name,value from moz_cookies where host in (${COOKIE_HOSTS.map((h) => `'${h}'`).join(',')})`
      : `select host_key,name,hex(encrypted_value) as hex from cookies where host_key in (${COOKIE_HOSTS.map((h) => `'${h}'`).join(',')})`
    const rows = execFileSync('sqlite3', [copy, '-json', sql], { encoding: 'utf8' })
    return rows.trim() ? JSON.parse(rows) : []
  } finally {
    // The copy holds every cookie of the profile, Firefox's in plain text.
    rmSync(dir, { recursive: true, force: true })
  }
}

function readFromBrowser(name, profile) {
  const browser = BROWSERS[name]
  const isFirefox = browser.kind === 'firefox'
  // The first profile with a database is not always the signed-in one, so each
  // is read until one holds a venice.ai session.
  const dbs = candidatePaths(browser, profile).filter(existsSync)
  if (dbs.length === 0) return null

  const key = isFirefox ? null : pbkdf2Sync(passwordFor(browser), 'saltysalt', process.platform === 'darwin' ? 1003 : 1, 16, 'sha1')
  let undecryptable = false
  for (const db of dbs) {
    let client = null
    let veniceAuth = null
    for (const row of readRows(db, isFirefox)) {
      if (row.name !== '__client' && row.name !== '__venice-auth.session-token') continue
      let value
      if (isFirefox) {
        value = row.value
      } else {
        try {
          value = decrypt(Buffer.from(row.hex, 'hex'), key)
        } catch {
          undecryptable = true
          continue
        }
      }
      if (row.name === '__client') client = value
      else veniceAuth = value
    }
    if (client || veniceAuth) return { client, veniceAuth, userAgent: browserUserAgent(browser), source: browser.label }
  }
  // The cookie is there but the key is wrong: saying "no cookie" sent people
  // looking for a sign-in problem instead of a keyring one.
  if (undecryptable) {
    const store = process.platform === 'darwin' ? `the Keychain entry "${browser.keychain}"` : 'the keyring password (secret-tool)'
    throw new Error(`found the venice.ai cookie but could not decrypt it; check ${store}, or pass --cookie/--ua`)
  }
  return null
}

/** Tries the requested browsers (or all of them) in order. */
export function findCookies({ browser, profile } = {}) {
  const order = browser ? [browser] : ['brave', 'chrome', 'edge', 'chromium', 'firefox']
  const notes = []
  for (const name of order) {
    if (!BROWSERS[name]) throw new Error(`unknown browser: ${name} (expected ${Object.keys(BROWSERS).join(', ')})`)
    try {
      const found = readFromBrowser(name, profile)
      if (found) return found
      notes.push(`${BROWSERS[name].label}: no venice.ai cookie`)
    } catch (error) {
      notes.push(`${BROWSERS[name].label}: ${String(error.message).split('\n')[0]}`)
    }
  }
  throw new Error(
    `could not read browser cookies:\n  ${notes.join('\n  ')}\n` +
      'Sign in to venice.ai in a supported browser, or pass --cookie/--ua manually.',
  )
}

/** Parses a Cookie header or JSON export into a raw `__client` value. */
export function clientFromString(input) {
  const text = input.replace(/^cookie:\s*/i, '')
  const match = /(?:^|;\s*)__client=([^;]+)/.exec(text)
  if (match) return match[1]
  try {
    const parsed = JSON.parse(text)
    const list = Array.isArray(parsed) ? parsed : parsed?.cookies
    const found = (list ?? []).find((cookie) => cookie?.name === '__client')
    if (found?.value) return found.value
  } catch {
    /* not JSON */
  }
  throw new Error('no __client cookie found in the given value (copy it from a clerk.venice.ai request)')
}

/** Parses a Cookie header or JSON export into a raw `__venice-auth.session-token` value (wallet sign-in). */
export function veniceAuthFromString(input) {
  const text = input.replace(/^cookie:\s*/i, '')
  const match = /(?:^|;\s*)__venice-auth\.session-token=([^;]+)/.exec(text)
  if (match) return match[1]
  try {
    const parsed = JSON.parse(text)
    const list = Array.isArray(parsed) ? parsed : parsed?.cookies
    const found = (list ?? []).find((cookie) => cookie?.name === '__venice-auth.session-token')
    if (found?.value) return found.value
  } catch {
    /* not JSON */
  }
  throw new Error('no __venice-auth.session-token cookie found in the given value')
}
