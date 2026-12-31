#!/usr/bin/env node
/**
 * venice-web proxy - exposes the venice.ai web session as a local
 * OpenAI-compatible endpoint.
 *
 *   node src/proxy.mjs            # listens on 127.0.0.1:3456
 *
 * Environment: see src/lib/config.mjs (VENICE_WEB_PORT, VENICE_WEB_CONFIG_DIR, …)
 */
import { createServer as createHttpServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/server.mjs'
import { host, port, requestTimeoutMs, sessionFile } from './lib/config.mjs'
import { log, warn } from './lib/log.mjs'
import { loadSession, mintToken } from './lib/venice.mjs'
import { modelIds } from './lib/models.mjs'
import { watchCatalogue } from './lib/catalogue.mjs'
import { idleGate, watchReleases } from './lib/update.mjs'

const loginCmd = fileURLToPath(new URL('./login.mjs', import.meta.url))

const http = createHttpServer({ requestTimeout: 0, headersTimeout: 0 })
const handler = createServer()

// requests of every session: an automatic update restarts only after a quiet minute
const gate = idleGate()

http.on('request', (req, res) => {
  // a health check (doctor, monitoring) is not a session and must not hold the restart off
  if (!/^\/(health)?(\?|$)/.test(req.url ?? '')) {
    gate.start()
    res.once('close', () => gate.end())
  }
  handler(req, res).catch((error) => {
    warn('unhandled error:', error.stack ?? error.message)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: error.message } }))
    } else res.end()
  })
})

/**
 * After an automatic update (update.mjs `watchReleases`): exit once no request
 * of any session has run for a minute (`idleGate()`). The service manager (launchd `KeepAlive`, systemd
 * `Restart=always`) starts the new code; nothing here calls launchctl, which
 * would stop this process before it could start the new one.
 */
function restartWhenIdle() {
  const timer = setInterval(() => {
    if (!gate.idle()) return
    clearInterval(timer)
    log('restarting into the new version')
    http.close()
    process.exit(0)
  }, 1000)
}

http.listen(port, host, async () => {
  log(`venice-web proxy on http://${host}:${port}/v1 - ${modelIds.length} free web models`)
  watchReleases({ restart: restartWhenIdle })
  log(`session: ${sessionFile}`)
  const session = await loadSession().catch((error) => {
    warn('could not read the session:', error.message)
    return null
  })
  if (!session) {
    warn(`no usable session yet - sign in with: node ${loginCmd}  (or run the login command)`)
    // the installer starts the service first and signs in after that
    const signedIn = setInterval(async () => {
      if (!(await loadSession().catch(() => null))) return
      clearInterval(signedIn)
      watchCatalogue()
    }, 2_000).unref()
    return
  }
  log(`account: ${session.email || session.uid || 'unknown'} (UA: ${session.userAgent.slice(0, 40)}…)`)
  mintToken()
    .then((token) => log(token ? 'Clerk session token ready' : 'wallet session: requests carry the session cookie, no token to mint'))
    .catch((error) => warn('token mint failed:', error.message))
    // after the token, so the catalogue read does not mint a second one at the same time
    .finally(() => watchCatalogue())
})

http.keepAliveTimeout = 65_000
http.requestTimeout = 0
http.setTimeout?.(Math.max(requestTimeoutMs, 0))

const shutdown = () => http.close(() => process.exit(0))
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
