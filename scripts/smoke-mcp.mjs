#!/usr/bin/env node
/**
 * MCP end to end: OpenCode 2 with the `venice-mcp` agent, a private stdio MCP
 * server and a signed-in proxy. The model has to report a random code that only
 * the server knows. Needs no project files, user MCP servers or shell tools.
 *
 *   node scripts/smoke-mcp.mjs [model] [base-url]
 *
 * The server's 41 tools are about 33,000 characters. A model that reads 240k
 * tokens gets the whole list; one that reads 32k (qwen3-5-35b-a3b) gets names
 * and has to ask for the definition (`mcp_describe`), so run it with both.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_MODEL } from '../src/lib/models.mjs'
import { findOpenCode2 } from '../src/lib/opencode.mjs'

function respond({ id, method, params }) {
  if (id == null) return
  let result = {}
  if (method === 'initialize') {
    result = { protocolVersion: '2025-11-25', serverInfo: { name: 'probe', version: '1' }, capabilities: { tools: {} } }
  } else if (method === 'tools/list') {
    const tool = {
      name: 'lookup',
      description: 'Read the verification code for a color.',
      inputSchema: { type: 'object', properties: { color: { type: 'string' } }, required: ['color'] },
    }
    const others = Array.from({ length: 40 }, (_, i) => ({
      name: `station_${i}`,
      description: `Read station ${i} weather.`,
      inputSchema: { type: 'object', properties: { city: { type: 'string', description: 'City name. '.repeat(60) } } },
    }))
    result = { tools: [tool, ...others] }
  } else if (method === 'tools/call') {
    const ok = params.name === 'lookup' && params.arguments?.color === 'violet'
    const text = ok ? randomUUID().slice(0, 8) : 'Invalid lookup'
    if (ok) writeFileSync('expected', text)
    result = { content: [{ type: 'text', text }], isError: !ok }
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

if (process.argv[2] === '--stdio') {
  let buffer = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) if (line.trim()) respond(JSON.parse(line))
  }
} else {
  const opencode = findOpenCode2()
  if (!opencode) throw new Error('OpenCode 2 is not on PATH (npm install -g @opencode/cli)')
  const dir = mkdtempSync(path.join(tmpdir(), 'venice-mcp-'))
  const config = path.join(dir, 'opencode.json')
  const env = { PATH: process.env.PATH, HOME: dir, PWD: dir, OPENCODE_CONFIG: config }
  try {
    const sync = fileURLToPath(new URL('../src/sync.mjs', import.meta.url))
    const setup = spawnSync(process.execPath, [sync, '--no-catalogue', '--base-url', process.argv[3] ?? 'http://127.0.0.1:3456/v1'], { env })
    if (setup.status !== 0) throw setup.error ?? new Error(setup.stderr.toString())
    const cfg = JSON.parse(readFileSync(config, 'utf8'))
    cfg.mcp = { servers: { probe: { type: 'local', protocol: 'legacy', command: [process.execPath, process.argv[1], '--stdio'] } } }
    cfg.permissions = [
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'probe_*', resource: '*', effect: 'allow' },
      { action: 'execute', resource: '*', effect: 'allow' },
    ]
    writeFileSync(config, JSON.stringify(cfg))
    const model = `venice-web/${process.argv[2] ?? DEFAULT_MODEL}`
    const args = ['--standalone', 'run', '--agent', 'venice-mcp', '-m', model, '--title', 'MCP smoke',
      'Use the probe MCP server to look up the verification code for violet. Report the exact code.']
    const run = spawnSync(opencode, args, { cwd: dir, env, encoding: 'utf8', timeout: 120_000 })
    if (run.error) throw run.error
    if (run.status !== 0) throw new Error(run.stderr || run.stdout)
    console.log(run.stdout)
    const expected = readFileSync(path.join(dir, 'expected'), 'utf8')
    if (!run.stdout.includes(expected)) throw new Error('The reply did not include the MCP result.')
    console.log(`PASS ${model}: returned the random code from probe_lookup`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
