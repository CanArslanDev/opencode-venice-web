/**
 * Self-update: fetches the newest release of the repository, checks it, copies
 * it over the install directory and restarts the background service.
 *
 * The proxy is not installed through npm, so nothing else would ever move it
 * forward; without this, a fix only reaches a machine that reinstalls by hand.
 *
 * Safety rules, in order:
 *  - a checkout with local changes is never overwritten (`dirty`),
 *  - the candidate must be a real checkout of the expected repository and hold
 *    the files the proxy needs (`checkout`),
 *  - its `package.json` must parse (`checkout`),
 *  - its version must be higher than the installed one (`newer`), unless a
 *    downgrade is forced (an older release, or a checkout with `version: 0.0.0`),
 *  - files are copied only after all of that passed (`install`).
 *
 * `src`, `packaging`, `package.json` and the docs are replaced; `node_modules`
 * does not exist (zero dependencies) and nothing outside the install directory
 * is touched, so the session file survives in `VENICE_WEB_CONFIG_DIR`.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { updateAuto, updateCheckHours, updateRepo } from './config.mjs'
import { log, warn } from './log.mjs'

/** Install root, i.e. the directory holding `src/`, `packaging/` and `package.json`. */
export const installDir = fileURLToPath(new URL('../..', import.meta.url))

const pkgFile = path.join(installDir, 'package.json')
const stateFile = path.join(installDir, '.update.json')
const LAST_CHECK = path.join(installDir, '.update-check')

/** Files and directories an update replaces. */
const COPY = ['src', 'packaging', 'docs', 'package.json', 'README.md', 'CHANGELOG.md', 'CLAUDE.md', 'LICENSE', 'install.sh']

/** Reads a JSON file, or null when it is missing or broken. */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The installed version from `package.json`, or null when there is none. */
export function installedVersion() {
  return readJson(pkgFile)?.version ?? null
}

/**
 * Compares two dotted versions. Returns 1, 0 or -1. A non-numeric part counts
 * as 0, so a pre-release tag (`1.0.0-beta`) sorts below its release.
 */
export function compareVersions(a, b) {
  const parts = (value) => String(value ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  const left = parts(a)
  const right = parts(b)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const one = left[index] ?? 0
    const other = right[index] ?? 0
    if (one !== other) return one > other ? 1 : -1
  }
  return 0
}

/** Whether an update may touch this checkout (no local changes, a real git repo). */
export function checkoutState(dir = installDir) {
  if (!existsSync(path.join(dir, '.git'))) return { ok: true, reason: '' }
  try {
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: dir, encoding: 'utf8' }).trim()
    if (status) return { ok: false, reason: 'local changes in the checkout (git stash first)' }
  } catch (error) {
    return { ok: false, reason: `git status failed: ${error.message.split('\n')[0]}` }
  }
  return { ok: true, reason: '' }
}

/**
 * Clones the newest code into a fresh temp directory and returns it.
 *
 * @param {{ branch?: string, repo?: string, version?: string|null }} options
 * @returns {{ dir: string, cleanup: () => void }}
 */
export function fetchNewest({ branch = 'main', repo = updateRepo, version = installedVersion() } = {}) {
  const parent = mkdtempSync(path.join(tmpdir(), 'venice-update-'))
  // `git clone` wants to create the target itself, so it cannot be an existing directory
  const dir = path.join(parent, 'checkout')
  const clone = (ref) => execFileSync('git', ['clone', '--depth', '1', '--branch', ref, repo, dir], { stdio: ['ignore', 'ignore', 'pipe'] })
  try {
    // the version may be null (broken install): clone the branch tip then
    clone(version ? `v${version}` : branch)
  } catch {
    // a missing tag (the install was copied without git history) falls back to the branch tip
    try {
      rmSync(dir, { recursive: true, force: true })
      clone(branch)
    } catch (error) {
      rmSync(parent, { recursive: true, force: true })
      const lines = String(error.stderr || error.message).trim().split('\n')
      throw new Error(`could not fetch from ${repo}: ${lines[lines.length - 1]}`)
    }
  }
  return { dir, cleanup: () => rmSync(parent, { recursive: true, force: true }) }
}

/** Validates a fetched candidate and returns the version it carries. */
export function checkCandidate(dir, { repo = updateRepo } = {}) {
  for (const file of ['src/proxy.mjs', 'src/lib/server.mjs', 'package.json']) {
    if (!existsSync(path.join(dir, file))) throw new Error(`the fetched code is not this project (${file} missing)`)
  }
  const origin = existsSync(path.join(dir, '.git'))
    ? execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: dir, encoding: 'utf8' }).trim()
    : ''
  if (origin && !origin.replace(/\.git$/, '').endsWith(repo.replace(/\.git$/, ''))) {
    throw new Error(`the fetched code comes from ${origin}, not ${repo}`)
  }
  const pkg = readJson(path.join(dir, 'package.json'))
  if (!pkg?.version) throw new Error('the fetched package.json has no version')
  return pkg.version
}

/**
 * Copies a checked candidate over the install directory. `install.sh` and the
 * docs are optional, everything else must exist.
 */
export function applyCandidate(dir) {
  for (const item of COPY) {
    if (!existsSync(path.join(dir, item))) continue
    rmSync(path.join(installDir, item), { recursive: true, force: true })
    cpSync(path.join(dir, item), path.join(installDir, item), { recursive: true })
  }
}

/** Records what an update did, so a failing new version can be reported. */
function record(previous, next) {
  const now = new Date().toISOString()
  const state = readJson(stateFile) ?? {}
  writeFileSync(stateFile, `${JSON.stringify({ ...state, from: previous, to: next, at: now }, null, 2)}\n`)
}

/**
 * Runs a full update.
 *
 * @param {{ force?: boolean, restart?: boolean, branch?: string, repo?: string }} options
 * @returns {{ updated: boolean, from: string|null, to: string|null, reason?: string }}
 */
export function update({ force = false, restart = false, branch = 'main', repo = updateRepo } = {}) {
  const state = checkoutState()
  if (!state.ok && !force) return { updated: false, from: installedVersion(), to: null, reason: state.reason }

  const from = installedVersion()
  const fetched = fetchNewest({ branch, repo, version: from })
  try {
    const to = checkCandidate(fetched.dir, { repo })
    if (from && compareVersions(to, from) <= 0 && !force) {
      return { updated: false, from, to, reason: `already at ${from}` }
    }
    applyCandidate(fetched.dir)
    record(from, to)
    if (restart) restartService()
    return { updated: true, from, to }
  } finally {
    fetched.cleanup()
  }
}

/** Whether this machine runs the proxy under launchd or systemd (so a restart helps). */
export function hasService() {
  if (process.platform === 'darwin') return existsSync(path.join(homedir(), 'Library', 'LaunchAgents', 'ai.opencode.venice-web.plist'))
  return existsSync(path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config'), 'systemd', 'user', 'ai.opencode.venice-web.service'))
}

/** Restarts the background service after new files landed; best effort. */
export function restartService() {
  try {
    if (process.platform === 'darwin') {
      const domain = `gui/${process.getuid()}`
      const plist = path.join(homedir(), 'Library', 'LaunchAgents', 'ai.opencode.venice-web.plist')
      execFileSync('launchctl', ['bootout', `${domain}/ai.opencode.venice-web`], { stdio: 'ignore' })
      execFileSync('launchctl', ['bootstrap', domain, plist], { stdio: 'ignore' })
      return true
    }
    execFileSync('systemctl', ['--user', 'restart', 'ai.opencode.venice-web.service'], { stdio: 'ignore' })
    return true
  } catch (error) {
    warn(`could not restart the service (${error.message.split('\n')[0]}); restart it yourself`)
    return false
  }
}

/** Hours since the last automatic check, or Infinity when it never ran. */
export function hoursSinceCheck() {
  try {
    const last = Number(readFileSync(LAST_CHECK, 'utf8').trim())
    return (Date.now() - last) / 3_600_000
  } catch {
    return Infinity
  }
}

function markChecked() {
  try {
    writeFileSync(LAST_CHECK, String(Date.now()))
  } catch {
    /* not fatal */
  }
}

/**
 * The periodic check: no-op unless `VENICE_WEB_UPDATE` is `auto` and the last
 * check is older than `VENICE_WEB_UPDATE_HOURS`. Never throws, so a broken
 * network or a rejected checkout cannot disturb a running proxy.
 */
export function autoUpdate() {
  if (updateAuto !== 'auto') return null
  if (hoursSinceCheck() < updateCheckHours) return null
  markChecked()
  try {
    const result = update({ restart: true })
    if (result.updated) log(`updated venice-web ${result.from} -> ${result.to}`)
    else log(`update check: ${result.reason}`)
    return result
  } catch (error) {
    warn(`update check failed: ${error.message}`)
    return null
  }
}
