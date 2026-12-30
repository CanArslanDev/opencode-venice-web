/**
 * Update: installs the newest release over the install directory and restarts
 * the background service.
 *
 * The proxy is not installed through npm, so nothing else would move an
 * install forward; without this, a fix only reaches a machine that reinstalls
 * by hand. It runs when asked (`node src/update.mjs`) and, for the installed
 * service, once a day (`watchReleases`), which never writes to a git checkout.
 *
 * In order:
 *  - a git checkout with local changes is refused (`installable`),
 *  - the newest release is the highest `v<major>.<minor>.<patch>` tag
 *    (`latestRelease`); branches and pre-release tags are never installed,
 *  - that version must be higher than the installed one,
 *  - the fetched code must hold the files the proxy needs and a package.json
 *    with this project's name and the tag's version (`checkCandidate`), and it
 *    must load (`checkLoads`),
 *  - only after all of that passed are the files copied (`applyCandidate`); a
 *    git checkout is fast-forwarded to the release instead (`fastForward`), so
 *    its history and branch stay.
 *
 * The copied items are the ones `install.sh` installs; nothing outside the
 * install directory is touched, so the session file in `VENICE_WEB_CONFIG_DIR`
 * survives.
 */
import { execFile, execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { updateMode, updateRepo } from './config.mjs'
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

/** What git sets for hooks and aliases: started from one, every git command here would work on that repository. */
const REPOSITORY_ENV = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/

/** Runs git and returns what it printed. Its messages stay English, for `gitError()` and the log. */
function git(args, options = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !REPOSITORY_ENV.test(name)))
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, LC_ALL: 'C' }, ...options }).trim()
}

/**
 * What went wrong in a failed git command: the first `fatal:` or `error:` line
 * and the files git lists under it. The last line is often only advice
 * ("Aborting", "and the repository exists.").
 */
function gitError(error) {
  const lines = String(error.stderr || error.message).trim().split('\n')
  const start = lines.findIndex((line) => /^(fatal|error): /.test(line))
  if (start < 0) return lines[lines.length - 1]
  const listed = lines.slice(start + 1).filter((line) => line.startsWith('\t'))
  return [lines[start].replace(/^\w+: /, ''), ...listed.map((line) => line.trim())].join(' ')
}

/** A clone of the repository (or a worktree of one), not an install made of copied files. */
export const isCheckout = (dir = installDir) => existsSync(path.join(dir, '.git'))

/**
 * Whether the update command may write to this directory: anything but a git
 * checkout with local changes. An automatic update asks for more, it never
 * writes to a checkout (`watchReleases`).
 */
export function installable(dir = installDir) {
  if (!isCheckout(dir)) return { ok: true, reason: '' }
  try {
    const changes = git(['status', '--porcelain', '--untracked-files=no'], { cwd: dir })
    if (changes) return { ok: false, reason: `${dir} is a git checkout with local changes; stash them first` }
  } catch (error) {
    return { ok: false, reason: `git status failed in ${dir}: ${gitError(error)}` }
  }
  return { ok: true, reason: '' }
}

/**
 * The highest release tag of a repository (`v1.2.3`), or null when it has
 * none. Pre-release and other tags are ignored.
 */
export function latestRelease(repo = updateRepo) {
  let out
  try {
    out = git(['ls-remote', '--tags', '--refs', repo], { timeout: 30_000 })
  } catch (error) {
    throw new Error(`could not list the releases of ${repo}: ${gitError(error)}`)
  }
  return highestRelease(out)
}

/** The highest release tag in `git ls-remote --tags` output, or null. */
export function highestRelease(output) {
  const tags = String(output)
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
    git(['clone', '--quiet', '--depth', '1', '--branch', tag, repo, dir])
  } catch (error) {
    cleanup()
    throw new Error(`could not fetch ${tag} from ${repo}: ${gitError(error)}`)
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

/**
 * Checks that fetched code loads: the server module and everything it imports
 * are imported once in a separate Node process, so a release that would crash
 * at start never replaces a working install or checkout.
 */
export function checkLoads(dir) {
  const server = pathToFileURL(path.join(dir, 'src', 'lib', 'server.mjs')).href
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(server)})`], {
      cwd: dir,
      env: { ...process.env, VENICE_WEB_UPDATE: 'off' },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 30_000,
    })
  } catch (error) {
    const lines = String(error.stderr || error.message).trim().split('\n').filter((line) => /Error/.test(line))
    throw new Error(`the fetched code does not load: ${lines[0] ?? 'it did not finish'}`)
  }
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
 * Moves a git checkout to a release whose code passed the checks, or throws.
 * Only ever a fast-forward: a checkout with its own commits is left as it is,
 * never merged or rebased. The tag is fetched from the repository the release
 * was listed in, not from `origin`, which may be a fork that does not have it.
 *
 * @param {string} commit the checked commit; merging it by hash means that
 *   nothing else can come in, even if the tag moved since
 */
export function fastForward(dir, tag, repo, commit) {
  try {
    git(['fetch', '--quiet', repo, `refs/tags/${tag}`], { cwd: dir })
    // by default git replaces a file it was told to ignore, and a squash set in
    // the user's config would change the files without moving the checkout
    git(['merge', '--ff-only', '--no-squash', '--no-overwrite-ignore', '--quiet', commit], { cwd: dir })
  } catch (error) {
    // git looks for conflicts before it writes, so only a stale lock, missing
    // permissions or a full disk can leave something behind
    const half = installable(dir).ok ? '' : ' (the checkout is half-updated now: fix that, then run git reset --hard in it)'
    throw new Error(`could not fast-forward ${dir} to ${tag}: ${gitError(error)}${half}`)
  }
  if (git(['rev-parse', 'HEAD'], { cwd: dir }) !== commit) {
    throw new Error(`${dir} already has ${tag} in its history, although its package.json says ${installedVersion(dir)}`)
  }
}

/**
 * Installs the newest release when it is newer than the installed one: copied
 * over an install, fast-forwarded in a git checkout. Either way the release is
 * fetched into a temp directory and checked there first.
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
    checkLoads(fetched.dir)
    if (isCheckout(dir)) fastForward(dir, check.tag, repo, git(['rev-parse', 'HEAD'], { cwd: fetched.dir }))
    else applyCandidate(fetched.dir, dir)
    return { updated: true, from: check.from, to, restarted: restart ? restartService() : false }
  } finally {
    fetched.cleanup()
  }
}

const launchdPlist = () => path.join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const systemdUnit = () => path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config'), 'systemd', 'user', `${LABEL}.service`)

/**
 * Whether the background service `install.sh` set up has to be restarted after
 * an update of `dir`. A git checkout usually sits next to the installed copy
 * the service runs, and restarting that one would only cut off its sessions, so
 * for a checkout the service file has to name it.
 */
export function hasService(dir = installDir, file = process.platform === 'darwin' ? launchdPlist() : systemdUnit()) {
  if (!existsSync(file)) return false
  return !isCheckout(dir) || readFileSync(file, 'utf8').includes(path.join(dir, 'src', 'proxy.mjs'))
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

// ------------------------------------------------------- release watch

/** How often a running proxy looks for a newer release, and how long after start it looks first. */
export const NOTICE_EVERY_MS = 24 * 3_600_000
const NOTICE_FIRST_MS = 60_000

let release = null

/** The last release check: `{ mode, checked, latest, available, installed }`. */
export const releaseState = () => ({ mode: updateMode, checked: null, latest: null, available: false, installed: null, ...release })

/** What to tell the user about a newer release, or null when there is none. */
export function updateNotice(state, dir = installDir) {
  if (!state?.available) return null
  return `venice-web ${state.latest} is out (this is ${installedVersion(dir) ?? 'an unknown version'}); update with: node ${path.join(dir, 'src', 'update.mjs')}`
}

/**
 * Lists the release tags without blocking the proxy and records whether one
 * is newer than the install. Never throws and never logs a failure (no
 * network, no git): looking is only a notice.
 */
export function checkReleases({ repo = updateRepo, dir = installDir } = {}) {
  return new Promise((resolve) => {
    execFile('git', ['ls-remote', '--tags', '--refs', repo], { encoding: 'utf8', timeout: 30_000 }, (error, stdout) => {
      if (error) return resolve(release)
      const tag = highestRelease(stdout)
      const from = installedVersion(dir)
      const latest = tag ? tag.slice(1) : null
      release = { ...release, checked: new Date().toISOString(), latest, available: !!latest && (!from || compareVersions(latest, from) > 0) }
      resolve(release)
    })
  })
}

/** How long no request may have run, in any OpenCode session, before an automatic update restarts the proxy. */
export const QUIET_MS = 60_000

/**
 * Counts the requests being answered (every OpenCode session goes through the
 * same proxy) and says when nothing has run for `quietMs`: the only moment an
 * automatic update may restart the proxy, so no session is cut mid-answer and
 * a session between two steps (a tool running on its side) is not caught
 * either, unless that step takes longer than `quietMs`.
 */
export function idleGate({ quietMs = QUIET_MS, now = Date.now } = {}) {
  let running = 0
  let last = now()
  return {
    start() {
      running++
      last = now()
    },
    end() {
      running = Math.max(0, running - 1)
      last = now()
    },
    idle: () => running === 0 && now() - last >= quietMs,
    get running() {
      return running
    },
  }
}

/**
 * Whether this process is the installed background service, which launchd
 * (`KeepAlive`) or systemd (`Restart=always`) starts again when it exits. The
 * service templates set `VENICE_WEB_SERVICE=1`; services installed before that
 * are known by launchd's `XPC_SERVICE_NAME` or the systemd unit's cgroup.
 */
export function runningAsService({ env = process.env, platform = process.platform, cgroup = () => readFileSync('/proc/self/cgroup', 'utf8') } = {}) {
  if (env.VENICE_WEB_SERVICE === '1') return true
  if (platform === 'darwin') return env.XPC_SERVICE_NAME === LABEL
  if (platform === 'linux') {
    try {
      return cgroup().includes(`${LABEL}.service`)
    } catch {
      return false
    }
  }
  return false
}

/**
 * Installs the newest release in a separate process (`src/update.mjs
 * --no-restart`: fetch the tag, check it is this project and loads, copy it
 * over the install), so the proxy keeps answering meanwhile.
 *
 * @returns {Promise<{ ok: boolean, version: string|null, error?: string }>}
 */
export function installInBackground({ dir = installDir, repo = updateRepo } = {}) {
  const before = installedVersion(dir)
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(dir, 'src', 'update.mjs'), '--no-restart'],
      { cwd: dir, encoding: 'utf8', timeout: 180_000, env: { ...process.env, VENICE_WEB_UPDATE_REPO: repo } },
      (error, stdout, stderr) => {
        const version = installedVersion(dir)
        if (!error && version && (!before || compareVersions(version, before) > 0)) return resolve({ ok: true, version })
        const lines = String(stderr || stdout || error?.message || '').trim().split('\n')
        resolve({ ok: false, version, error: lines[lines.length - 1].replace(/^\S+Z\s+/, '') || 'nothing was installed' })
      },
    )
  })
}

/**
 * The proxy's daily release check. With `auto`, when the proxy runs as the
 * installed service and the install is not a git checkout, a newer release is
 * installed in the background and `restart()` is called; the caller exits once
 * no request is running and the service manager starts the new code. Otherwise
 * (or when installing fails) the new release is reported once per version.
 *
 * @returns {(() => Promise<void>)|undefined} the check, for tests; nothing with `off`
 */
export function watchReleases({ log = warn, restart = () => {}, dir = installDir, repo = updateRepo, mode = updateMode } = {}) {
  if (mode === 'off') return
  let told = null
  let installing = false
  const run = async () => {
    if (installing) return
    const state = await checkReleases({ repo, dir })
    if (!state?.available) return
    const auto = mode === 'auto' && runningAsService() && !isCheckout(dir)
    if (auto) {
      installing = true
      const result = await installInBackground({ dir, repo })
      if (result.ok) {
        release = { ...release, installed: result.version, available: false }
        log(`venice-web ${result.version} installed automatically; restarting after a minute without requests`)
        return restart()
      }
      installing = false
      if (state.latest !== told) log(`venice-web ${state.latest} could not be installed automatically (${result.error})`)
    }
    if (state.latest !== told) {
      told = state.latest
      log(updateNotice(state, dir))
    }
  }
  setTimeout(run, NOTICE_FIRST_MS).unref()
  setInterval(run, NOTICE_EVERY_MS).unref()
  return run
}
