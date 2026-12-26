import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const syncScript = fileURLToPath(new URL('../src/sync.mjs', import.meta.url))

/** Runs the sync on a temporary config file and returns what it wrote. */
function runSync(config, ...args) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sync-test-'))
  const file = path.join(dir, 'opencode.json')
  try {
    if (config) writeFileSync(file, JSON.stringify(config))
    const env = { ...process.env }
    delete env.VENICE_WEB_PORT
    delete env.VENICE_WEB_PROVIDER_ID
    // --no-catalogue: these tests are about the address, and must not ask a proxy on it
    const run = spawnSync(process.execPath, [syncScript, '--config', file, '--no-catalogue', ...args], { encoding: 'utf8', env })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(readFileSync(file, 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

test('sync adds direct MCP only to the Venice agent, without changing user defaults', () => {
  const config = {
    default_agent: 'build', model: 'other/model', agents: { build: { mode: 'primary' } },
    mcp: { servers: { docs: { type: 'local', command: ['example'] } } },
    providers: { custom: { name: 'keep' } },
  }
  const written = runSync(config, '--agent-only')
  const { 'venice-mcp': agent, ...agents } = written.agents
  assert.deepEqual({ ...written, agents }, config)
  assert.equal(agent.mode, 'primary')
  assert.deepEqual(agent.permissions.find((rule) => rule.action === 'execute'), { action: 'execute', resource: '*', effect: 'deny' })
  assert.deepEqual(runSync(written).agents, written.agents)
  assert.deepEqual(runSync(written, '--remove').agents, config.agents)
})

test('sync preserves customized and selected MCP agents', () => {
  const custom = { agents: { 'venice-mcp': { disabled: true } } }
  assert.deepEqual(runSync(custom).agents, custom.agents)
  assert.deepEqual(runSync(custom, '--remove').agents, custom.agents)
  const config = runSync({ default_agent: 'venice-mcp' })
  assert.deepEqual(runSync(config, '--remove').agents, config.agents)
})
