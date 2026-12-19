import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkCandidate,
  checkForUpdate,
  checkLoads,
  checkReleases,
  compareVersions,
  fetchRelease,
  highestRelease,
  idleGate,
  installable,
  installedVersion,
  installInBackground,
  latestRelease,
  runningAsService,
  update,
  updateNotice,
} from '../src/lib/update.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

const tmp = (prefix) => mkdtempSync(path.join(os.tmpdir(), prefix))
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', ...args], { cwd: dir, stdio: 'ignore' })

/** Writes the files a release of this project has, at a version. */
function writeProject(dir, version, name = 'opencode-venice-web') {
  mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true })
  writeFileSync(path.join(dir, 'src', 'proxy.mjs'), `// proxy ${version}\n`)
  writeFileSync(path.join(dir, 'src', 'lib', 'server.mjs'), '// server\n')
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }))
}

/** A local repository with one commit and tag per version, in the order given. */
function repoWithReleases(...versions) {
  const dir = tmp('venice-update-remote-')
  git(dir, 'init', '-q', '-b', 'main')
  for (const version of versions) {
    writeProject(dir, version)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', version)
    git(dir, 'tag', `v${version}`)
  }
  return dir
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

test('a clean git checkout is fast-forwarded to the release, a dirty one is refused', () => {
  const remote = repoWithReleases('0.2.0', '0.3.0')
  const clone = tmp('venice-update-clone-')
  git(clone, 'clone', '-q', remote, 'checkout')
  const checkout = path.join(clone, 'checkout')
  try {
    git(checkout, 'checkout', '-q', 'v0.2.0')
    assert.equal(installable(checkout).ok, true)

    writeFileSync(path.join(checkout, 'src', 'proxy.mjs'), '// local edit\n')
    const dirty = update({ dir: checkout, repo: remote })
    assert.equal(dirty.updated, false)
    assert.match(dirty.reason, /local changes/)

    git(checkout, 'checkout', '--', 'src/proxy.mjs')
    const result = update({ dir: checkout, repo: remote })
    assert.equal(result.updated, true, result.reason)
    assert.equal(installedVersion(checkout), '0.3.0')
    assert.equal(readFileSync(path.join(checkout, 'src', 'proxy.mjs'), 'utf8'), '// proxy 0.3.0\n')
  } finally {
    rmSync(remote, { recursive: true, force: true })
    rmSync(clone, { recursive: true, force: true })
  }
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
    // a git checkout is told to pull, an install to run the update command
    assert.match(updateNotice({ available: true, latest: '9.0.0' }, root), /update with: git pull in /)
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
