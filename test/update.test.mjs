import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  checkCandidate,
  checkForUpdate,
  checkLoads,
  checkReleases,
  compareVersions,
  fastForward,
  fetchRelease,
  hasService,
  highestRelease,
  idleGate,
  installable,
  installedVersion,
  installInBackground,
  latestRelease,
  runningAsService,
  update,
  updateNotice,
  watchReleases,
} from '../src/lib/update.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

// These tests commit, tag and merge in temporary repositories. Nothing of the
// git setup around them may count: a signing key, a merge setting, or the
// GIT_DIR of a hook, which would send the commits into that repository.
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]
Object.assign(process.env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' })

const tmp = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix))
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', ...args], { cwd: dir, stdio: 'ignore' })
const gitOutput = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()

/** Writes the files a release of this project has, at a version. */
function writeProject(dir, version, name = 'opencode-venice-web') {
  mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true })
  writeFileSync(path.join(dir, 'src', 'proxy.mjs'), `// proxy ${version}\n`)
  writeFileSync(path.join(dir, 'src', 'lib', 'server.mjs'), '// server\n')
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }))
}

/** Commits everything in a repository, as a release when a version is given. */
function commit(dir, message, version) {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', message)
  if (version) git(dir, 'tag', `v${version}`)
}

/** Adds a release of the project to a repository, with extra files when given. */
function release(dir, version, files = {}) {
  writeProject(dir, version)
  for (const [file, content] of Object.entries(files)) writeFileSync(path.join(dir, file), content)
  commit(dir, version, version)
}

/** A local repository with one commit and tag per version, in the order given. */
function repoWithReleases(...versions) {
  const dir = tmp('venice-update-remote-')
  git(dir, 'init', '-q', '-b', 'main')
  for (const version of versions) release(dir, version)
  return dir
}

/** A clone of a repository, made with the given `git clone` options; removed after the test. */
function cloneOf(t, repo, ...options) {
  const parent = tmp('venice-update-clone-')
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  // a file:// address, because git ignores --depth for a plain path
  git(parent, 'clone', '-q', ...options, pathToFileURL(repo).href, 'checkout')
  return path.join(parent, 'checkout')
}

test('compareVersions orders numerically', () => {
  assert.equal(compareVersions('0.3.0', '0.2.9'), 1)
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0)
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1)
  assert.equal(compareVersions(null, '0.0.1'), -1)
})

test('latestRelease picks the highest release tag and ignores the rest', () => {
  const remote = repoWithReleases('0.2.0', '0.10.0', '0.3.0')
  try {
    git(remote, 'tag', 'v1.0.0-beta')
    git(remote, 'tag', 'nightly')
    assert.equal(latestRelease(remote), 'v0.10.0')
  } finally {
    rmSync(remote, { recursive: true, force: true })
  }
})

test('latestRelease is null for a repository without release tags', () => {
  const remote = tmp('venice-update-remote-')
  try {
    git(remote, 'init', '-q', '-b', 'main')
    writeProject(remote, '9.9.9')
    git(remote, 'add', '-A')
    git(remote, 'commit', '-qm', 'untagged')
    assert.equal(latestRelease(remote), null)
    assert.match(checkForUpdate({ dir: remote, repo: remote }).reason, /no release tag/)
  } finally {
    rmSync(remote, { recursive: true, force: true })
  }
})

test('the newest release is fetched, not the installed one', () => {
  // the first version of this feature cloned `v<installed version>` and never moved
  const remote = repoWithReleases('0.2.0', '0.3.0')
  const fetched = fetchRelease(latestRelease(remote), remote)
  try {
    assert.equal(checkCandidate(fetched.dir, 'v0.3.0'), '0.3.0')
  } finally {
    fetched.cleanup()
    rmSync(remote, { recursive: true, force: true })
  }
})

test('checkCandidate refuses other projects and a tag that does not match the version', () => {
  const dir = tmp('venice-update-candidate-')
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"name":"opencode-venice-web","version":"1.0.0"}')
    assert.throws(() => checkCandidate(dir, 'v1.0.0'), /not this project/)
    writeProject(dir, '1.0.0', 'something-else')
    assert.throws(() => checkCandidate(dir, 'v1.0.0'), /names "something-else"/)
    writeProject(dir, '1.0.0')
    assert.throws(() => checkCandidate(dir, 'v1.1.0'), /carries version 1\.0\.0/)
    assert.equal(checkCandidate(dir, 'v1.0.0'), '1.0.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a clean git checkout is fast-forwarded to the release, a dirty one is refused', (t) => {
  const remote = repoWithReleases('0.2.0')
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  const branch = cloneOf(t, remote)
  const tag = cloneOf(t, remote, '--branch', 'v0.2.0')
  release(remote, '0.3.0')

  writeFileSync(path.join(branch, 'src', 'proxy.mjs'), '// local edit\n')
  assert.equal(installable(branch).ok, false)
  const dirty = update({ dir: branch, repo: remote })
  assert.equal(dirty.updated, false)
  assert.match(dirty.reason, /local changes/)
  assert.equal(readFileSync(path.join(branch, 'src', 'proxy.mjs'), 'utf8'), '// local edit\n')
  git(branch, 'checkout', '--', 'src/proxy.mjs')

  for (const checkout of [branch, tag]) {
    assert.deepEqual(update({ dir: checkout, repo: remote }), { updated: true, from: '0.2.0', to: '0.3.0', restarted: false })
    assert.equal(installedVersion(checkout), '0.3.0')
    assert.equal(readFileSync(path.join(checkout, 'src', 'proxy.mjs'), 'utf8'), '// proxy 0.3.0\n')
    assert.equal(gitOutput(checkout, 'log', '--format=%s'), '0.3.0\n0.2.0')
    assert.equal(gitOutput(checkout, 'status', '--porcelain'), '')
    assert.match(update({ dir: checkout, repo: remote }).reason, /already at 0\.3\.0/)
  }
  // the branch is still checked out, and a checkout of a tag still has none
  assert.equal(gitOutput(branch, 'branch', '--show-current'), 'main')
  assert.equal(gitOutput(tag, 'branch', '--show-current'), '')
})

test('a checkout with its own commits, or a file in the way, is left as it was', (t) => {
  const remote = repoWithReleases('0.2.0')
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  const own = cloneOf(t, remote)
  writeFileSync(path.join(own, 'mine.txt'), 'mine\n')
  commit(own, 'mine')
  const blocked = cloneOf(t, remote)
  const ignored = cloneOf(t, remote)
  writeFileSync(path.join(ignored, '.git', 'info', 'exclude'), 'added.mjs\n')
  for (const checkout of [blocked, ignored]) writeFileSync(path.join(checkout, 'src', 'added.mjs'), '// not in git\n')
  release(remote, '0.3.0', { 'src/added.mjs': '// from the release\n' })

  for (const [checkout, why] of [
    [own, /could not fast-forward .* to v0\.3\.0: Not possible to fast-forward/],
    // the file is named, instead of git's last line, "Aborting"
    [blocked, /could not fast-forward .* untracked .* src\/added\.mjs$/],
    [ignored, /could not fast-forward .* untracked .* src\/added\.mjs$/],
  ]) {
    const before = gitOutput(checkout, 'rev-parse', 'HEAD')
    assert.throws(() => update({ dir: checkout, repo: remote }), why)
    assert.equal(gitOutput(checkout, 'rev-parse', 'HEAD'), before)
    assert.equal(installedVersion(checkout), '0.2.0')
  }
  for (const checkout of [blocked, ignored]) assert.equal(readFileSync(path.join(checkout, 'src', 'added.mjs'), 'utf8'), '// not in git\n')
})

test('a checkout counts as updated only when it is at the release', (t) => {
  const remote = repoWithReleases('0.2.0')
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  const squash = cloneOf(t, remote)
  const hook = cloneOf(t, remote)
  const locked = cloneOf(t, remote)
  release(remote, '0.3.0')
  const newest = gitOutput(remote, 'rev-parse', 'HEAD')

  // a squash in the user's settings would change the files and leave HEAD behind
  git(squash, 'config', 'branch.main.mergeOptions', '--squash')
  assert.equal(update({ dir: squash, repo: remote }).updated, true)
  assert.equal(gitOutput(squash, 'rev-parse', 'HEAD'), newest)

  // git sets GIT_DIR for hooks and aliases
  process.env.GIT_DIR = path.join(hook, '.git')
  try {
    assert.equal(update({ dir: hook, repo: remote }).updated, true)
  } finally {
    delete process.env.GIT_DIR
  }
  assert.equal(gitOutput(hook, 'rev-parse', 'HEAD'), newest)
  assert.equal(installedVersion(hook), '0.3.0')

  // a fork with version numbers of its own is past the release already
  const ahead = cloneOf(t, remote)
  writeProject(ahead, '0.1.0')
  commit(ahead, 'my version')
  assert.throws(() => update({ dir: ahead, repo: remote }), /already has v0\.3\.0 in its history, although its package\.json says 0\.1\.0/)

  // git writes the files first and moves the branch last
  const lock = path.join(locked, '.git', 'refs', 'heads', 'main.lock')
  writeFileSync(lock, '')
  assert.throws(() => update({ dir: locked, repo: remote }), /cannot lock ref.* half-updated now: .* git reset --hard/)
  rmSync(lock)
  git(locked, 'reset', '--hard', '-q')
  assert.equal(update({ dir: locked, repo: remote }).updated, true)
})

test('only the commit that was checked gets into a checkout, even when the tag moves', (t) => {
  const remote = repoWithReleases('0.2.0')
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  const [forward, sideways] = [cloneOf(t, remote), cloneOf(t, remote)]
  release(remote, '0.3.0')
  const checked = gitOutput(remote, 'rev-parse', 'HEAD')

  writeFileSync(path.join(remote, 'late.txt'), 'not checked\n')
  commit(remote, 'after the check')
  git(remote, 'tag', '-f', 'v0.3.0')
  fastForward(forward, 'v0.3.0', remote, checked)
  assert.equal(gitOutput(forward, 'rev-parse', 'HEAD'), checked)

  // moved to where the checked commit cannot be reached any more
  git(remote, 'reset', '--hard', '-q', 'v0.2.0')
  writeFileSync(path.join(remote, 'other.txt'), 'not checked\n')
  commit(remote, 'instead of it')
  git(remote, 'tag', '-f', 'v0.3.0')
  assert.throws(() => fastForward(sideways, 'v0.3.0', remote, checked), /could not fast-forward/)
  assert.equal(installedVersion(sideways), '0.2.0')
})

test('a release that does not pass the checks never reaches a checkout', (t) => {
  for (const [files, why] of [
    [{ 'src/lib/server.mjs': "throw new Error('broken release')\n" }, /does not load/],
    [{ 'package.json': '{"name":"something-else","version":"0.3.0"}' }, /names "something-else"/],
  ]) {
    const remote = repoWithReleases('0.2.0')
    t.after(() => rmSync(remote, { recursive: true, force: true }))
    const checkout = cloneOf(t, remote)
    const before = gitOutput(checkout, 'rev-parse', 'HEAD')
    release(remote, '0.3.0', files)
    assert.throws(() => update({ dir: checkout, repo: remote }), why)
    assert.equal(gitOutput(checkout, 'rev-parse', 'HEAD'), before)
    assert.equal(installedVersion(checkout), '0.2.0')
  }
})

test('a shallow checkout taken between two releases keeps a readable history', (t) => {
  const remote = repoWithReleases('0.1.0', '0.2.0')
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  writeFileSync(path.join(remote, 'note.txt'), 'after 0.2.0\n')
  commit(remote, 'between releases')
  const checkout = cloneOf(t, remote, '--depth', '1')
  release(remote, '0.3.0')

  assert.equal(update({ dir: checkout, repo: pathToFileURL(remote).href }).updated, true)
  assert.equal(installedVersion(checkout), '0.3.0')
  assert.equal(gitOutput(checkout, 'log', '--format=%s'), '0.3.0\nbetween releases')
  git(checkout, 'fsck', '--connectivity-only') // fails when a commit is missing
})

test('a checkout of a fork gets the release from the release repository', (t) => {
  const remote = repoWithReleases('0.2.0')
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  const fork = cloneOf(t, remote)
  const checkout = cloneOf(t, fork)
  release(remote, '0.3.0')
  assert.equal(update({ dir: checkout, repo: remote }).updated, true)
  assert.equal(installedVersion(checkout), '0.3.0')
})

test('the service is restarted for the installed copy, and for a checkout only when it runs that checkout', (t) => {
  const dir = tmp('venice-update-service-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const [install, checkout, service] = ['install', 'checkout', 'service-file'].map((name) => path.join(dir, name))
  mkdirSync(path.join(checkout, '.git'), { recursive: true })
  mkdirSync(install)
  assert.equal(hasService(install, service), false)
  writeFileSync(service, `ExecStart=node ${path.join(install, 'src', 'proxy.mjs')}\n`)
  assert.equal(hasService(install, service), true)
  assert.equal(hasService(checkout, service), false)
  writeFileSync(service, `ExecStart=node ${path.join(checkout, 'src', 'proxy.mjs')}\n`)
  assert.equal(hasService(checkout, service), true)
})

test('update installs a newer release into the install directory, then stops there', () => {
  const remote = repoWithReleases('0.2.0', '0.3.0')
  const install = tmp('venice-update-install-')
  try {
    writeProject(install, '0.2.0')
    writeFileSync(path.join(install, 'session-like.json'), 'kept')
    assert.deepEqual(checkForUpdate({ dir: install, repo: remote }), { available: true, from: '0.2.0', to: '0.3.0', tag: 'v0.3.0' })

    const first = update({ dir: install, repo: remote })
    assert.deepEqual(first, { updated: true, from: '0.2.0', to: '0.3.0', restarted: false })
    assert.equal(installedVersion(install), '0.3.0')
    assert.equal(readFileSync(path.join(install, 'src', 'proxy.mjs'), 'utf8'), '// proxy 0.3.0\n')
    assert.equal(readFileSync(path.join(install, 'session-like.json'), 'utf8'), 'kept')

    const second = update({ dir: install, repo: remote })
    assert.equal(second.updated, false)
    assert.match(second.reason, /already at 0\.3\.0/)
  } finally {
    rmSync(remote, { recursive: true, force: true })
    rmSync(install, { recursive: true, force: true })
  }
})

test('an install newer than the newest release is left alone', () => {
  const remote = repoWithReleases('0.2.0')
  const install = tmp('venice-update-install-')
  try {
    writeProject(install, '0.3.0')
    assert.equal(checkForUpdate({ dir: install, repo: remote }).available, false)
    assert.equal(update({ dir: install, repo: remote }).updated, false)
    assert.equal(installedVersion(install), '0.3.0')
  } finally {
    rmSync(remote, { recursive: true, force: true })
    rmSync(install, { recursive: true, force: true })
  }
})

test('the installed version is read from package.json', () => {
  assert.match(installedVersion(), /^\d+\.\d+\.\d+$/)
})

// ------------------------------------------------------- release watch

test('highestRelease reads git ls-remote output', () => {
  const out = ['a\trefs/tags/v0.2.0', 'b\trefs/tags/v0.10.1', 'c\trefs/tags/v1.0.0-rc1', 'd\trefs/tags/latest', ''].join('\n')
  assert.equal(highestRelease(out), 'v0.10.1')
  assert.equal(highestRelease(''), null)
})

test('checkLoads refuses code that throws when imported, and passes this project', () => {
  const dir = tmp('venice-update-loads-')
  try {
    writeProject(dir, '0.3.0')
    checkLoads(dir)
    writeFileSync(path.join(dir, 'src', 'lib', 'server.mjs'), "import './missing.mjs'\n")
    assert.throws(() => checkLoads(dir), /does not load/)
    // the real server module and everything it imports load without starting anything
    checkLoads(root)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkReleases says whether a newer release exists, and never throws', async () => {
  const remote = repoWithReleases('0.1.0', '0.3.0')
  const install = tmp('venice-update-install-')
  try {
    writeProject(install, '0.2.0')
    const state = await checkReleases({ repo: remote, dir: install })
    assert.equal(state.latest, '0.3.0')
    assert.equal(state.available, true)
    assert.match(updateNotice(state, install), /0\.3\.0 is out \(this is 0\.2\.0\); update with: node .*update\.mjs/)
    writeProject(install, '0.3.0')
    assert.equal((await checkReleases({ repo: remote, dir: install })).available, false)
    // unreachable: the last state stays, no exception
    const after = await checkReleases({ repo: path.join(remote, 'missing'), dir: install })
    assert.equal(after.latest, '0.3.0')
  } finally {
    rmSync(remote, { recursive: true, force: true })
    rmSync(install, { recursive: true, force: true })
  }
})

test('runningAsService knows the installed service, old and new', () => {
  assert.equal(runningAsService({ env: { VENICE_WEB_SERVICE: '1' }, platform: 'freebsd' }), true)
  assert.equal(runningAsService({ env: { XPC_SERVICE_NAME: 'ai.opencode.venice-web' }, platform: 'darwin' }), true)
  assert.equal(runningAsService({ env: { XPC_SERVICE_NAME: '0' }, platform: 'darwin' }), false)
  const unit = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/ai.opencode.venice-web.service\n'
  assert.equal(runningAsService({ env: {}, platform: 'linux', cgroup: () => unit }), true)
  assert.equal(runningAsService({ env: {}, platform: 'linux', cgroup: () => '0::/user.slice/session-2.scope\n' }), false)
  assert.equal(runningAsService({ env: {}, platform: 'linux', cgroup: () => { throw new Error('no proc') } }), false)
})

/** A copy of this project at a version: what a real install or release holds. */
function copyProject(dir, version) {
  for (const item of ['src', 'packaging']) cpSync(path.join(root, item), path.join(dir, item), { recursive: true })
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2))
}

test('installInBackground installs a real release over a real install, in another process', async () => {
  const remote = tmp('venice-update-remote-')
  const install = tmp('venice-update-install-')
  try {
    git(remote, 'init', '-q', '-b', 'main')
    copyProject(remote, '0.9.0')
    writeFileSync(path.join(remote, 'src', 'marker.txt'), 'new release\n')
    git(remote, 'add', '-A')
    git(remote, 'commit', '-qm', '0.9.0')
    git(remote, 'tag', 'v0.9.0')
    copyProject(install, '0.1.0')

    const result = await installInBackground({ dir: install, repo: remote })
    assert.deepEqual(result, { ok: true, version: '0.9.0' })
    assert.equal(readFileSync(path.join(install, 'src', 'marker.txt'), 'utf8'), 'new release\n')

    // nothing newer: reported as not installed, the install is unchanged
    const again = await installInBackground({ dir: install, repo: remote })
    assert.equal(again.ok, false)
    assert.equal(installedVersion(install), '0.9.0')
  } finally {
    rmSync(remote, { recursive: true, force: true })
    rmSync(install, { recursive: true, force: true })
  }
})

test('the daily check updates the installed copy of a service, never a git checkout', async (t) => {
  const remote = tmp('venice-update-remote-')
  const install = tmp('venice-update-install-')
  const before = process.env.VENICE_WEB_SERVICE
  process.env.VENICE_WEB_SERVICE = '1'
  t.after(() => {
    if (before === undefined) delete process.env.VENICE_WEB_SERVICE
    else process.env.VENICE_WEB_SERVICE = before
    for (const dir of [remote, install]) rmSync(dir, { recursive: true, force: true })
  })
  git(remote, 'init', '-q', '-b', 'main')
  copyProject(remote, '0.1.0')
  commit(remote, '0.1.0', '0.1.0')
  copyProject(install, '0.1.0')
  const checkout = cloneOf(t, remote)
  copyProject(remote, '0.9.0')
  commit(remote, '0.9.0', '0.9.0')

  const look = async (dir) => {
    const seen = { said: [], restarts: 0 }
    await watchReleases({ dir, repo: remote, mode: 'auto', log: (line) => seen.said.push(line), restart: () => seen.restarts++ })()
    return seen
  }
  const service = await look(install)
  assert.equal(installedVersion(install), '0.9.0')
  assert.equal(service.restarts, 1)

  const { said, restarts } = await look(checkout)
  assert.equal(installedVersion(checkout), '0.1.0')
  assert.equal(restarts, 0)
  assert.equal(said.length, 1)
  assert.ok(said[0].endsWith(`0.9.0 is out (this is 0.1.0); update with: node ${path.join(checkout, 'src', 'update.mjs')}`), said[0])

  // the command the notice names does update it
  assert.deepEqual(await installInBackground({ dir: checkout, repo: remote }), { ok: true, version: '0.9.0' })
  assert.equal(gitOutput(checkout, 'status', '--porcelain'), '')
})

test('a release that does not load is never installed', async () => {
  const remote = tmp('venice-update-remote-')
  const install = tmp('venice-update-install-')
  try {
    git(remote, 'init', '-q', '-b', 'main')
    copyProject(remote, '0.9.0')
    writeFileSync(path.join(remote, 'src', 'lib', 'server.mjs'), "throw new Error('broken release')\n")
    git(remote, 'add', '-A')
    git(remote, 'commit', '-qm', 'broken')
    git(remote, 'tag', 'v0.9.0')
    copyProject(install, '0.1.0')

    const result = await installInBackground({ dir: install, repo: remote })
    assert.equal(result.ok, false)
    assert.match(result.error, /does not load/)
    assert.equal(installedVersion(install), '0.1.0')
    assert.doesNotMatch(readFileSync(path.join(install, 'src', 'lib', 'server.mjs'), 'utf8'), /broken release/)
  } finally {
    rmSync(remote, { recursive: true, force: true })
    rmSync(install, { recursive: true, force: true })
  }
})

test('idleGate waits for a quiet spell across overlapping requests', () => {
  let clock = 0
  const gate = idleGate({ quietMs: 60_000, now: () => clock })
  assert.equal(gate.idle(), false) // just started
  clock = 60_000
  assert.equal(gate.idle(), true)
  // two sessions, overlapping
  gate.start()
  clock += 5_000
  gate.start()
  gate.end()
  clock += 120_000
  assert.equal(gate.idle(), false) // the other one still streams
  assert.equal(gate.running, 1)
  gate.end()
  clock += 59_000
  assert.equal(gate.idle(), false) // a session between two steps
  clock += 1_000
  assert.equal(gate.idle(), true)
  gate.end() // a stray close never goes below zero
  assert.equal(gate.running, 0)
})
