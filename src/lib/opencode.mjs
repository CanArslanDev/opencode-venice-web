/**
 * MCP tools under OpenCode 2. It puts them behind `execute` (Code Mode), which
 * the proxy hides from the models because it confuses them (docs/PROTOCOL.md
 * §4), so a Venice model never sees an MCP tool there. An agent that denies
 * `execute` gets them listed directly. OpenCode 1 always lists them directly
 * and needs no agent.
 */
import { execFileSync } from 'node:child_process'

export const MCP_AGENT = 'venice-mcp'

/**
 * Written under `agent` in OpenCode 1's shape, which OpenCode 2 reads as well.
 * OpenCode 2's own shape (`agents` with a `permissions` list) makes OpenCode 1
 * refuse the whole file, and both versions read the same one (checked with
 * 1.19.5 and 2.6.7).
 *
 * It only denies. The rules of an agent come after the user's global ones and
 * the last match wins, so an `ask` or `allow` here would undo a global `deny`.
 */
export const mcpAgent = {
  description: 'Use Venice Web with direct MCP tools',
  mode: 'primary',
  permission: {
    execute: 'deny',
    // OpenCode 2's own tools that otherwise sit behind `execute` too: listed
    // directly they are 20 tools and 25,000 characters in every request
    'automation_*': 'deny',
    'generate_*': 'deny',
    'opencode_*': 'deny',
    classify: 'deny',
  },
}

/**
 * The command that starts OpenCode 2 on this machine, or null. Its package
 * installs `opencode2` next to `opencode`, so that OpenCode 1 can stay.
 */
export function findOpenCode2() {
  const isTwo = (command) => {
    try {
      // prints "opencode v2.6.7", where OpenCode 1 prints "1.19.5"
      const printed = execFileSync(command, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
      return Number(/(\d+)\.\d+\.\d+/.exec(printed)?.[1]) >= 2
    } catch {
      return false // not installed
    }
  }
  return ['opencode2', 'opencode'].find(isTwo) ?? null
}
