import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const syncScript = fileURLToPath(new URL('../src/sync.mjs', import.meta.url))

/**
 * Runs the sync on a temporary config file. PATH holds only the given fake
 * OpenCode commands (name -> what `--version` prints), so that the result does
 * not depend on what this machine has.
 */
function trySync(config, args, { installed = {}, mode } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-test-'))
  const file = path.join(dir, 'opencode.json')
  const bin = path.join(dir, 'bin')
  try {
    mkdirSync(bin)
    for (const [command, printed] of Object.entries(installed)) {
      writeFileSync(path.join(bin, command), `#!/bin/sh\necho '${printed}'\n`, { mode: 0o755 })
    }
    if (config) writeFileSync(file, JSON.stringify(config))
    if (mode) chmodSync(file, mode)
    const env = { ...process.env, PATH: bin }
    delete env.VENICE_WEB_PORT
    delete env.VENICE_WEB_PROVIDER_ID
    // --no-catalogue: these tests must not ask a proxy
    const run = spawnSync(process.execPath, [syncScript, '--config', file, '--no-catalogue', ...args], { encoding: 'utf8', env })
    const written = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    return { status: run.status, output: run.stdout + run.stderr, written, mode: written && statSync(file).mode & 0o777 }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** What a sync that has to succeed wrote. */
function runSync(config, ...args) {
  const { status, output, written } = trySync(config, args)
  assert.equal(status, 0, output)
  return written
}

const withBase = (baseURL) => ({ provider: { 'venice-web': { options: { baseURL }, models: {} }, other: { keep: true } } })
const baseOf = (config) => config.provider['venice-web'].options.baseURL

test('sync writes the local proxy address by default and keeps other providers', () => {
  assert.equal(baseOf(runSync(null)), 'http://127.0.0.1:3456/v1')
  const written = runSync(withBase('http://localhost:9999/v1'))
  assert.equal(baseOf(written), 'http://127.0.0.1:3456/v1')
  assert.deepEqual(written.provider.other, { keep: true })
})

test('sync keeps a base URL that points at another machine', () => {
  assert.equal(baseOf(runSync(withBase('http://192.168.1.20:3456/v1'))), 'http://192.168.1.20:3456/v1')
  assert.equal(baseOf(runSync(withBase('not a url'))), 'http://127.0.0.1:3456/v1')
})

test('sync --base-url replaces whatever was there', () => {
  assert.equal(baseOf(runSync(withBase('http://192.168.1.20:3456/v1'), '--base-url', 'http://10.0.0.5:4000/v1')), 'http://10.0.0.5:4000/v1')
  assert.equal(baseOf(runSync(null, '--base-url', 'http://10.0.0.5:4000/v1')), 'http://10.0.0.5:4000/v1')
})

// ------------------------------------------------------- the venice-mcp agent

const ONE = '1.19.5'
const TWO = 'opencode v2.6.7'

test('sync adds the MCP agent only where OpenCode 2 is installed', () => {
  for (const installed of [{}, { opencode: ONE }]) {
    const { status, written, output } = trySync({ agent: { mine: { mode: 'subagent' } } }, [], { installed })
    assert.equal(status, 0, output)
    assert.deepEqual(written.agent, { mine: { mode: 'subagent' } })
    assert.doesNotMatch(output, /venice-mcp/)
  }
  // its package installs opencode2 as well, next to an OpenCode 1 that stays
  for (const installed of [{ opencode: TWO }, { opencode: ONE, opencode2: TWO }]) {
    const { written, output } = trySync({ agent: { mine: { mode: 'subagent' } } }, [], { installed })
    assert.deepEqual(Object.keys(written.agent), ['mine', 'venice-mcp'])
    const rules = written.agent['venice-mcp'].permission
    assert.deepEqual(Object.keys(rules), ['execute', 'automation_*', 'generate_*', 'opencode_*', 'classify'])
    // anything but a denial would win over a global deny of the user
    assert.deepEqual([...new Set(Object.values(rules))], ['deny'])
    assert.match(output, /added the "venice-mcp" agent/)
  }
})

test('the agent is written in the shape both OpenCode versions read', () => {
  const written = runSync(null, '--agent-only')
  assert.deepEqual(Object.keys(written), ['agent'])
  assert.equal(written.agent['venice-mcp'].mode, 'primary')
  // OpenCode 1 refuses the whole file for a `permissions` key in it (1.19.5)
  assert.doesNotMatch(JSON.stringify(written), /"permissions"|"agents"/)
})

test('--agent-only changes nothing else, and --remove takes the agent out again', () => {
  const config = {
    default_agent: 'build', model: 'other/model', agent: { build: { mode: 'primary' } },
    mcp: { servers: { docs: { type: 'local', command: ['example'] } } },
    providers: { custom: { name: 'keep' } },
  }
  const written = runSync(config, '--agent-only')
  const { 'venice-mcp': added, ...agent } = written.agent
  assert.ok(added)
  assert.deepEqual({ ...written, agent }, config)
  // a second run, or a full sync, leaves it as it is
  assert.deepEqual(runSync(written, '--agent-only'), written)
  assert.deepEqual(runSync(written).agent, written.agent)
  assert.deepEqual(runSync(written, '--remove'), config)
  assert.deepEqual(runSync(runSync(null, '--agent-only'), '--remove'), {})
})

test('an agent the user changed or made the default is kept', () => {
  // `agents` is where OpenCode 2 itself keeps them
  for (const key of ['agent', 'agents']) {
    const custom = { [key]: { 'venice-mcp': { mode: 'primary', description: 'mine' } } }
    const { written, output } = trySync(custom, [], { installed: { opencode: TWO } })
    assert.deepEqual({ agent: written.agent, agents: written.agents }, { agent: undefined, agents: undefined, ...custom })
    assert.match(output, /kept your own "venice-mcp" agent/)
    assert.deepEqual(runSync(custom, '--remove'), custom)
  }
  const chosen = { default_agent: 'venice-mcp', ...runSync(null, '--agent-only') }
  assert.deepEqual(runSync(chosen, '--remove'), chosen)
})

test('--agent-only does not go with --remove or --default', () => {
  for (const other of ['--remove', '--default']) {
    const { status, output, written } = trySync({ model: 'other/model' }, ['--agent-only', other])
    assert.equal(status, 2)
    assert.match(output, /cannot be combined/)
    assert.deepEqual(written, { model: 'other/model' })
  }
})

test('sync keeps the permissions of the config file, and makes a new one private', () => {
  assert.equal(trySync({}, [], { mode: 0o600 }).mode, 0o600)
  assert.equal(trySync({}, [], { mode: 0o644 }).mode, 0o644)
  assert.equal(trySync(null, []).mode, 0o600)
})
