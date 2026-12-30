#!/usr/bin/env node
/**
 * venice-web sync - writes the `venice-web` provider into an OpenCode config
 * file, pointing it at the local proxy, and the `venice-mcp` agent when
 * OpenCode 2 is installed. Existing settings are preserved.
 *
 *   node src/sync.mjs                 # add/update the provider (and the agent for OpenCode 2)
 *   node src/sync.mjs --default       # also make it the default + small model
 *   node src/sync.mjs --remove        # remove provider and agent (and default if ours)
 *   node src/sync.mjs --config <path> # target another config file
 *   node src/sync.mjs --base-url <url> # proxy on another machine (kept on later syncs)
 *   node src/sync.mjs --no-catalogue  # write the built-in model list without asking the proxy
 *   node src/sync.mjs --agent-only    # add only the MCP agent, whatever version is installed
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import os from 'node:os'
import { port, providerID } from './lib/config.mjs'
import { DEFAULT_MODEL, DEFAULT_SMALL_MODEL, MODELS, openCodeLimit } from './lib/models.mjs'
import { withSummary } from './lib/catalogue.mjs'
import { MCP_AGENT, findOpenCode2, mcpAgent } from './lib/opencode.mjs'
import { log, warn } from './lib/log.mjs'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : fallback
}

const configPath = path.resolve(
  flag('config') ?? process.env.OPENCODE_CONFIG ?? path.join(os.homedir(), '.config', 'opencode', 'opencode.json'),
)

/**
 * `--base-url` wins; else a base URL the user pointed at another machine (the
 * proxy on a VM or server) is kept, so a later sync does not cut OpenCode off;
 * else the local proxy on `port`.
 */
function providerBaseURL(current, wanted) {
  if (wanted) return wanted
  try {
    const { hostname } = new URL(current)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) {
      log(`keeping baseURL ${current} (pass --base-url to change it)`)
      return current
    }
  } catch {
    /* no or broken base URL: write the default */
  }
  return `http://127.0.0.1:${port}/v1`
}

/**
 * What the proxy at `baseURL` took away from the built-in list after reading
 * Venice's live catalogue (`/health`, src/lib/catalogue.mjs), or null when it
 * does not answer or has not read the catalogue.
 */
async function catalogueOf(baseURL) {
  try {
    const response = await fetch(new URL('/health', baseURL), { signal: AbortSignal.timeout(3000) })
    const summary = response.ok ? (await response.json())?.catalogue : null
    return summary?.checked ? summary : null
  } catch {
    return null
  }
}

/**
 * Adds the `venice-mcp` agent (lib/opencode.mjs) when it is asked for or
 * OpenCode 2 is installed. One that is there already is never changed, in
 * either of the two places OpenCode reads agents from.
 */
function addAgent(config, asked) {
  const existing = config.agent?.[MCP_AGENT] ?? config.agents?.[MCP_AGENT]
  if (existing) {
    if (!isDeepStrictEqual(existing, mcpAgent)) log(`kept your own "${MCP_AGENT}" agent`)
    else if (asked) log(`the "${MCP_AGENT}" agent is there already`)
    return
  }
  if (!asked && !findOpenCode2()) return
  config.agent = { ...config.agent, [MCP_AGENT]: mcpAgent }
  log(`added the "${MCP_AGENT}" agent: select it with a ${providerID} model to use MCP tools in OpenCode 2`)
}

/** Takes the agent out again, unless it was changed or is the default agent. */
function removeAgent(config) {
  if (!config.agent?.[MCP_AGENT]) return
  if (!isDeepStrictEqual(config.agent[MCP_AGENT], mcpAgent) || config.default_agent === MCP_AGENT) {
    log(`kept the "${MCP_AGENT}" agent: it was changed or is your default agent`)
    return
  }
  delete config.agent[MCP_AGENT]
  if (!Object.keys(config.agent).length) delete config.agent
}

const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {}
const agentOnly = args.includes('--agent-only')
if (agentOnly && (args.includes('--remove') || args.includes('--default'))) {
  warn('--agent-only cannot be combined with --remove or --default')
  process.exit(2)
}
let written = Object.keys(MODELS).length

if (args.includes('--remove')) {
  removeAgent(config)
  delete config.provider?.[providerID]
  if (String(config.model ?? '').startsWith(`${providerID}/`)) delete config.model
  if (String(config.small_model ?? '').startsWith(`${providerID}/`)) delete config.small_model
} else if (!agentOnly) {
  config.$schema ??= 'https://opencode.ai/config.json'
  config.provider ??= {}
  const baseURL = providerBaseURL(config.provider[providerID]?.options?.baseURL, flag('base-url'))
  const summary = args.includes('--no-catalogue') ? null : await catalogueOf(baseURL)
  const models = Object.entries(MODELS)
    .map(([id, model]) => [id, withSummary(id, model, summary)])
    .filter(([, model]) => model)
  written = models.length
  if (summary) {
    if (summary.refused.length) log(`left out, no longer free on Venice: ${summary.refused.join(', ')}`)
    if (summary.classic.length) log(`on the classic route now: ${summary.classic.join(', ')}`)
  } else if (!args.includes('--no-catalogue')) {
    log('the proxy has not read Venice\'s catalogue (not running yet?): writing the built-in model list')
  }
  config.provider[providerID] = {
    name: 'Venice Web (unlimited)',
    npm: '@ai-sdk/openai-compatible',
    options: { baseURL, apiKey: providerID },
    models: Object.fromEntries(
      models.map(([id, model]) => [
        id,
        {
          name: model.name,
          tool_call: true,
          reasoning: model.reasoning,
          // without image input OpenCode refuses to send an attached picture
          ...(model.vision ? { attachment: true, modalities: { input: ['text', 'image'], output: ['text'] } } : {}),
          // what the model's route really reads, not the catalogue's claim
          limit: openCodeLimit(model),
        },
      ]),
    ),
  }
  if (args.includes('--default')) {
    config.model = `${providerID}/${DEFAULT_MODEL}`
    config.small_model = `${providerID}/${DEFAULT_SMALL_MODEL}`
  }
}

if (!args.includes('--remove')) addAgent(config, agentOnly)

mkdirSync(path.dirname(configPath), { recursive: true })
const tmp = `${configPath}.${process.pid}.tmp`
// it can hold API keys: a private file stays private, a new one starts so
const mode = existsSync(configPath) ? statSync(configPath).mode & 0o777 : 0o600
try {
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode })
  chmodSync(tmp, mode) // the umask may have taken some of it
  renameSync(tmp, configPath)
} catch (error) {
  rmSync(tmp, { force: true })
  throw error
}

if (!agentOnly) log(`updated ${configPath} - provider "${providerID}" with ${written} models`)
if (args.includes('--default')) log(`default model: ${providerID}/${DEFAULT_MODEL}`)
if (args.includes('--remove')) warn(`provider "${providerID}" removed`)
