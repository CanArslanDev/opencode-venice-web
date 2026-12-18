#!/usr/bin/env node
/**
 * venice-web update - fetches the newest release and installs it.
 *
 *   node src/update.mjs            # update and restart the background service
 *   node src/update.mjs --check    # only say whether an update exists
 *   node src/update.mjs --force    # update a checkout with local changes / older release
 *   node src/update.mjs --timer    # install the periodic automatic check
 *   node src/update.mjs --timer --every 12   # ... every 12 hours (default 24)
 *   node src/update.mjs --timer-off          # remove the periodic check
 */
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { updateCheckHours, updateRepo } from './lib/config.mjs'
import { log, warn } from './lib/log.mjs'
import { checkCandidate, compareVersions, fetchNewest, hasService, installedVersion, update } from './lib/update.mjs'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : fallback
}

const LABEL = 'ai.opencode.venice-web'
const SELF = fileURLToPath(new URL('./update.mjs', import.meta.url))
const XDG_CONFIG = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config')

/** Writes the timer that runs `--check` + update every N hours (systemd or launchd). */
function installTimer(hours) {
  const seconds = Math.round(hours * 3600)
  const node = process.execPath
  if (process.platform === 'darwin') {
    const dir = path.join(homedir(), 'Library', 'LaunchAgents')
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${LABEL}.update.plist`)
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${LABEL}.update</string>\n  <key>ProgramArguments</key>\n  <array><string>${node}</string><string>${SELF}</string></array>\n  <key>StartInterval</key>\n  <integer>${seconds}</integer>\n  <key>RunAtLoad</key>\n  <false/>\n</dict>\n</plist>\n`
    writeFileSync(file, plist)
    try {
      execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}.update`], { stdio: 'ignore' })
    } catch {
      /* not loaded yet */
    }
    execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, file], { stdio: 'ignore' })
    return file
  }
  const dir = path.join(XDG_CONFIG, 'systemd', 'user')
  mkdirSync(dir, { recursive: true })
  const service = path.join(dir, `${LABEL}.update.service`)
  const timer = path.join(dir, `${LABEL}.update.timer`)
  writeFileSync(service, `[Unit]\nDescription=venice-web self-update\n\n[Service]\nType=oneshot\nExecStart=${node} ${SELF}\n`)
  writeFileSync(timer, `[Unit]\nDescription=venice-web self-update timer\n\n[Timer]\nOnBootSec=10min\nOnUnitActiveSec=${hours}h\n\n[Install]\nWantedBy=timers.target\n`)
  execFileSync('systemctl', ['--user', 'daemon-reload'])
  execFileSync('systemctl', ['--user', 'enable', '--now', `${LABEL}.update.timer`])
  return timer
}

function removeTimer() {
  if (process.platform === 'darwin') {
    const file = path.join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.update.plist`)
    try {
      execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}.update`], { stdio: 'ignore' })
    } catch {
      /* not loaded */
    }
    if (existsSync(file)) execFileSync('rm', ['-f', file])
    return
  }
  try {
    execFileSync('systemctl', ['--user', 'disable', '--now', `${LABEL}.update.timer`], { stdio: 'ignore' })
  } catch {
    /* not installed */
  }
  for (const name of [`${LABEL}.update.timer`, `${LABEL}.update.service`]) {
    const file = path.join(XDG_CONFIG, 'systemd', 'user', name)
    if (existsSync(file)) execFileSync('rm', ['-f', file])
  }
}

function main() {
  if (args.includes('--timer-off')) {
    removeTimer()
    log('automatic update check removed')
    return
  }
  if (args.includes('--timer')) {
    const hours = Math.max(1, Number(flag('every', updateCheckHours)) || updateCheckHours)
    log(`automatic update check every ${hours}h (timer: ${installTimer(hours)})`)
    return
  }

  if (args.includes('--check')) {
    const from = installedVersion()
    const fetched = fetchNewest({ version: from, repo: updateRepo })
    try {
      const to = checkCandidate(fetched.dir)
      if (from && compareVersions(to, from) <= 0) log(`up to date (${from})`)
      else log(`update available: ${from} -> ${to}`)
    } finally {
      fetched.cleanup()
    }
    return
  }

  const restart = hasService() && !args.includes('--no-restart')
  const result = update({ force: args.includes('--force'), restart })
  if (!result.updated) {
    log(`not updated: ${result.reason}`)
    return
  }
  log(`updated venice-web ${result.from} -> ${result.to}`)
  if (restart) log('the background service was restarted; run `venice-web-doctor` if something looks wrong')
  else warn('restart the proxy yourself so the new code is loaded')
}

main()
