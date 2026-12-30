#!/usr/bin/env node
/**
 * venice-web update - installs the newest release over this install.
 *
 *   node src/update.mjs              # install the newest release, restart the background service
 *   node src/update.mjs --check      # only say whether a newer release exists
 *   node src/update.mjs --no-restart # install it, leave restarting to you
 *
 * Run it from the install directory (`~/.local/share/opencode-venice-web` by
 * default). A git checkout is fast-forwarded to the release, so its history and
 * branch stay; one with local changes or its own commits is left as it is.
 */
import path from 'node:path'
import { log, warn } from './lib/log.mjs'
import { checkForUpdate, hasService, installDir, update } from './lib/update.mjs'

const args = process.argv.slice(2)

function main() {
  if (args.includes('--check')) {
    const result = checkForUpdate()
    if (result.available) log(`update available: ${result.from ?? 'unknown'} -> ${result.to}`)
    else log(result.reason ?? `up to date (${result.from})`)
    return
  }

  const restart = !args.includes('--no-restart') && hasService()
  const result = update({ restart })
  if (!result.updated) {
    log(`not updated: ${result.reason}`)
    return
  }
  log(`updated venice-web ${result.from ?? 'unknown'} -> ${result.to}`)
  if (result.restarted) log('the background service was restarted')
  else warn(`a proxy that runs from ${installDir} has to be restarted to load the new code`)
  log(`if the release changed the model list, run: node ${path.join(installDir, 'src', 'sync.mjs')}`)
}

try {
  main()
} catch (error) {
  warn(`update failed: ${error.message}`)
  process.exitCode = 1
}
