/**
 * Update: installs the newest release over the install directory and restarts
 * the background service.
 *
 * The proxy is not installed through npm, so nothing else would move an
 * install forward; without this, a fix only reaches a machine that reinstalls
 * by hand. It runs only when asked (`node src/update.mjs`): the proxy itself
 * never checks for updates or contacts GitHub.
 *
 * In order:
 *  - a git checkout is never touched (`installable`): `git pull` updates it,
 *  - the newest release is the highest `v<major>.<minor>.<patch>` tag
 *    (`latestRelease`); branches and pre-release tags are never installed,
 *  - the fetched code must hold the files the proxy needs and a package.json
 *    with this project's name and the tag's version (`checkCandidate`),
 *  - that version must be higher than the installed one,
 *  - files are copied only after all of that passed (`applyCandidate`).
 *
 * The copied items are the ones `install.sh` installs; nothing outside the
 * install directory is touched, so the session file in `VENICE_WEB_CONFIG_DIR`
 * survives.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { updateRepo } from './config.mjs'
import { warn } from './log.mjs'

/** Install root, i.e. the directory holding `src/`, `packaging/` and `package.json`. */
export const installDir = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))

const PACKAGE_NAME = 'opencode-venice-web'
const LABEL = 'ai.opencode.venice-web'

/** What an update replaces: the same list `install.sh` copies. */
const COPY = ['src', 'packaging', 'docs', 'package.json', 'README.md', 'CLAUDE.md', 'LICENSE']

/** Files the fetched code must have to be this project. */
const REQUIRED = ['src/proxy.mjs', 'src/lib/server.mjs', 'package.json']

const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/

/** Reads a JSON file, or null when it is missing or broken. */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The installed version from `package.json`, or null when there is none. */
export function installedVersion(dir = installDir) {
  return readJson(path.join(dir, 'package.json'))?.version ?? null
}

/** Compares two dotted versions numerically. Returns 1, 0 or -1. */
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

/** Whether an update may write to this directory: not a git checkout. */
export function installable(dir = installDir) {
  if (existsSync(path.join(dir, '.git'))) return { ok: false, reason: `${dir} is a git checkout; update it with git pull` }
  return { ok: true, reason: '' }
}

/**
 * The highest release tag of a repository (`v1.2.3`), or null when it has
 * none. Pre-release and other tags are ignored.
 */
export function latestRelease(repo = updateRepo) {
  let out
  try {
    out = execFileSync('git', ['ls-remote', '--tags', '--refs', repo], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const lines = String(error.stderr || error.message).trim().split('\n')
    throw new Error(`could not list the releases of ${repo}: ${lines[lines.length - 1]}`)
  }
  const tags = out
    .split('\n')
    .map((line) => line.split('\t')[1]?.replace('refs/tags/', ''))
    .filter((tag) => tag && RELEASE_TAG.test(tag))
  if (tags.length === 0) return null
  return tags.reduce((best, tag) => (compareVersions(tag.slice(1), best.slice(1)) > 0 ? tag : best))
}

/**
 * Clones one tag into a fresh temp directory.
 *
 * @returns {{ dir: string, cleanup: () => void }}
 */
export function fetchRelease(tag, repo = updateRepo) {
  const parent = mkdtempSync(path.join(tmpdir(), 'venice-update-'))
  // `git clone` creates the target itself, so it must not exist yet
  const dir = path.join(parent, 'checkout')
  const cleanup = () => rmSync(parent, { recursive: true, force: true })
  try {
    execFileSync('git', ['clone', '--quiet', '--depth', '1', '--branch', tag, repo, dir], { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (error) {
    cleanup()
    const lines = String(error.stderr || error.message).trim().split('\n')
    throw new Error(`could not fetch ${tag} from ${repo}: ${lines[lines.length - 1]}`)
  }
  return { dir, cleanup }
}

/** Checks that fetched code is this project at the tag's version, and returns that version. */
export function checkCandidate(dir, tag) {
  for (const file of REQUIRED) {
    if (!existsSync(path.join(dir, file))) throw new Error(`the fetched code is not this project (${file} missing)`)
  }
  const pkg = readJson(path.join(dir, 'package.json'))
  if (pkg?.name !== PACKAGE_NAME) throw new Error(`the fetched package.json names ${JSON.stringify(pkg?.name)}, not ${PACKAGE_NAME}`)
  if (tag && `v${pkg.version}` !== tag) throw new Error(`the tag ${tag} carries version ${pkg.version}`)
  return pkg.version
}

/** Copies a checked candidate over the install directory. */
export function applyCandidate(from, to = installDir) {
  for (const item of COPY) {
    if (!existsSync(path.join(from, item))) continue
    rmSync(path.join(to, item), { recursive: true, force: true })
    cpSync(path.join(from, item), path.join(to, item), { recursive: true })
  }
}

/** Whether there is a newer release than the installed one, without changing anything. */
export function checkForUpdate({ dir = installDir, repo = updateRepo } = {}) {
  const from = installedVersion(dir)
  const tag = latestRelease(repo)
  if (!tag) return { available: false, from, to: null, reason: `no release tag in ${repo}` }
  const to = tag.slice(1)
  return { available: !from || compareVersions(to, from) > 0, from, to, tag }
}

/**
 * Installs the newest release when it is newer than the installed one.
 *
 * @param {{ dir?: string, repo?: string, restart?: boolean }} options
 * @returns {{ updated: boolean, from: string|null, to: string|null, reason?: string, restarted?: boolean }}
 */
export function update({ dir = installDir, repo = updateRepo, restart = false } = {}) {
  const state = installable(dir)
  if (!state.ok) return { updated: false, from: installedVersion(dir), to: null, reason: state.reason }

  const check = checkForUpdate({ dir, repo })
  if (!check.available) return { updated: false, from: check.from, to: check.to, reason: check.reason ?? `already at ${check.from}` }

  const fetched = fetchRelease(check.tag, repo)
  try {
    const to = checkCandidate(fetched.dir, check.tag)
    applyCandidate(fetched.dir, dir)
    return { updated: true, from: check.from, to, restarted: restart ? restartService() : false }
  } finally {
    fetched.cleanup()
  }
}

const launchdPlist = () => path.join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const systemdUnit = () => path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config'), 'systemd', 'user', `${LABEL}.service`)

/** Whether `install.sh` set up the background service on this machine. */
export function hasService() {
  return existsSync(process.platform === 'darwin' ? launchdPlist() : systemdUnit())
}

/**
 * Restarts the background service so the new files are loaded; best effort.
 * Runs from the update command, never from inside the proxy it restarts.
 */
export function restartService() {
  try {
    if (process.platform === 'darwin') {
      const domain = `gui/${process.getuid()}`
      try {
        execFileSync('launchctl', ['kickstart', '-k', `${domain}/${LABEL}`], { stdio: 'ignore' })
      } catch {
        // not loaded (stopped or never started): load it, which starts it
        execFileSync('launchctl', ['bootstrap', domain, launchdPlist()], { stdio: 'ignore' })
      }
      return true
    }
    execFileSync('systemctl', ['--user', 'restart', `${LABEL}.service`], { stdio: 'ignore' })
    return true
  } catch (error) {
    warn(`could not restart the service (${error.message.split('\n')[0]}); restart it yourself`)
    return false
  }
}
