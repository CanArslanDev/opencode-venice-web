import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  checkCandidate,
  checkForUpdate,
  compareVersions,
  fetchRelease,
  installable,
  installedVersion,
  latestRelease,
  update,
} from '../src/lib/update.mjs'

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

test('a git checkout is never updated', () => {
  const remote = repoWithReleases('0.2.0', '0.3.0')
  const checkout = repoWithReleases('0.2.0')
  try {
    assert.equal(installable(checkout).ok, false)
    const result = update({ dir: checkout, repo: remote })
    assert.equal(result.updated, false)
    assert.match(result.reason, /git pull/)
    assert.equal(installedVersion(checkout), '0.2.0')
  } finally {
    rmSync(remote, { recursive: true, force: true })
    rmSync(checkout, { recursive: true, force: true })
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
