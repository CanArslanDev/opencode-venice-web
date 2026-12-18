import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { compareVersions, checkCandidate, checkoutState, fetchNewest, installedVersion } from '../src/lib/update.mjs'

/** Builds a throwaway git repository with a package.json version. */
function repoWith(version, files = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'venice-update-test-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir })
  mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true })
  writeFileSync(path.join(dir, 'src', 'proxy.mjs'), '// proxy\n')
  writeFileSync(path.join(dir, 'src', 'lib', 'server.mjs'), '// server\n')
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }))
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body)
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir })
  return dir
}

test('compareVersions orders numerically and treats tags as releases', () => {
  assert.equal(compareVersions('0.3.0', '0.2.9'), 1)
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0)
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1)
  assert.equal(compareVersions('1.0.0-beta', '1.0.0'), 0)
  assert.equal(compareVersions(null, '0.0.1'), -1)
})

test('checkCandidate refuses a directory that is not this project', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'venice-not-a-project-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"version":"1.0.0"}')
    assert.throws(() => checkCandidate(dir), /not this project/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCandidate refuses a foreign remote and a broken package.json', () => {
  const dir = repoWith('1.0.0')
  const repo = 'https://github.com/CanArslanDev/opencode-venice-web.git'
  try {
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/someone/other.git'], { cwd: dir })
    assert.throws(() => checkCandidate(dir, { repo }), /comes from/)
    execFileSync('git', ['remote', 'set-url', 'origin', repo], { cwd: dir })
    writeFileSync(path.join(dir, 'package.json'), 'not json')
    assert.throws(() => checkCandidate(dir, { repo }), /no version/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkoutState sees local changes but not untracked files', () => {
  const dir = repoWith('1.0.0')
  try {
    assert.equal(checkoutState(dir).ok, true)
    writeFileSync(path.join(dir, 'untracked.txt'), 'x')
    assert.equal(checkoutState(dir).ok, true)
    writeFileSync(path.join(dir, 'package.json'), '{"version":"1.0.1"}')
    const state = checkoutState(dir)
    assert.equal(state.ok, false)
    assert.match(state.reason, /local changes/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchNewest clones a checkout and its version is checked', () => {
  const remote = repoWith('1.1.0')
  const fetched = fetchNewest({ repo: remote, version: null })
  try {
    assert.equal(checkCandidate(fetched.dir, { repo: remote }), '1.1.0')
  } finally {
    fetched.cleanup()
  }
  rmSync(remote, { recursive: true, force: true })
})

test('fetchNewest falls back to the branch when the tag is missing', () => {
  const remote = repoWith('1.2.0')
  const fetched = fetchNewest({ repo: remote, version: '0.0.1' })
  try {
    assert.equal(checkCandidate(fetched.dir, { repo: remote }), '1.2.0')
  } finally {
    fetched.cleanup()
  }
  rmSync(remote, { recursive: true, force: true })
})

test('the installed version is read from package.json', () => {
  assert.match(installedVersion(), /^\d+\.\d+\.\d+$/)
})
