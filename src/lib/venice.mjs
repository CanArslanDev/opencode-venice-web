/**
 * Venice web client: session file handling, Clerk JWT minting, Cloudflare-safe
 * request headers, client attestation and the upstream inference call.
 *
 * The web app authenticates with a long lived Clerk `__client` cookie, which is
 * exchanged for a ~60 second session JWT. This module owns that exchange and
 * keeps the cookie rotation that Clerk performs while it happens. Wallet
 * sign-ins have no Clerk session: they carry Venice's own
 * `__venice-auth.session-token` cookie instead and authenticate by cookie alone.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  apiBase,
  attestationTtlMs,
  clerkBase,
  clerkVersion,
  cloudflareRetries,
  cloudflareRetryDelayMs,
  middlefaceVersion,
  requestTimeoutMs,
  sessionFile,
  tokenRefreshSkewMs,
  transport,
} from './config.mjs'
import { curlFetch, findCurl, isCloudflareBlock, retryCloudflareBlock } from './curl.mjs'
import { log, warn } from './log.mjs'

const INFERENCE_PATH = '/api/inference/chat/agents/ad-hoc'
/** Venice's own agent, which makes images; `paidImagesMode=block` keeps it on free models (docs/PROTOCOL.md §5b). */
const AGENT_IMAGE_PATH = '/api/inference/chat/agents/venice?paidImagesMode=block'

let state = null
/** The login in the session file as this process last read or wrote it (`loginOf()`). */
let fileLogin = null
/** Why the session file cannot be used, as last logged. */
let complaint = null
/** Of each session: the token request that is running, and the last attestation. */
const tokenFlights = new WeakMap()
const attestations = new WeakMap()

/** An upstream error that means "the user must sign in again". */
export class SignInError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SignInError'
    this.signIn = 'expired'
  }
}

/** Wallet sign-ins carry Venice's own session cookie instead of a Clerk session. */
export const isWalletSession = (session) => session.authType === 'venice-auth'

/**
 * True when a failed Clerk check at login says the `__client` cookie carries no
 * usable session, as after a wallet sign-in, so the wallet cookie may stand in.
 * A network error, a rate limit, a server error or a Cloudflare challenge says
 * nothing about the session, and neither does a token mint that failed after
 * Clerk found an active session: none of those may switch the login to the
 * wallet account.
 *
 * @param {{ noSession?: boolean, status?: number, challenged?: boolean }} failure
 */
export function clerkHasNoSession(failure) {
  if (failure?.noSession) return true
  const status = failure?.status
  if (!status || failure.challenged) return false
  return status >= 400 && status < 500 && status !== 429
}

export function sessionCookie(session) {
  const parts = []
  if (session.client) parts.push(`__client=${session.client}`)
  if (session.veniceAuth) parts.push(`__venice-auth.session-token=${session.veniceAuth}`)
  return parts.join('; ')
}

/**
 * Keeps rotated session cookies from a response (Clerk rotates `__client`
 * while it is used; Venice may rotate the wallet cookie the same way).
 * Returns true when a stored value changed.
 */
export function captureRotatedCookies(session, headers) {
  let changed = false
  for (const cookie of headers.getSetCookie()) {
    for (const [name, field] of [['__client', 'client'], ['__venice-auth.session-token', 'veniceAuth']]) {
      if (!cookie.startsWith(`${name}=`)) continue
      const value = cookie.slice(name.length + 1).split(';')[0]
      if (value && value !== session[field]) {
        session[field] = value
        changed = true
      }
    }
  }
  return changed
}

/**
 * Identifies a wallet session via venice.ai's Auth.js session endpoint
 * (answers `{ user, expires, address, chainId }` for a wallet sign-in).
 */
export async function fetchWalletIdentity(veniceAuth, userAgent) {
  // Direct call, not veneziaFetch: this runs before any session file exists
  // (login), and venice.ai itself is outside veneziaFetch's allowlist. Fetch
  // first (login historically needed no curl), curl on a Cloudflare challenge
  // or when fetch cannot reach the host.
  const url = 'https://venice.ai/api/auth/session'
  const headers = {
    'user-agent': userAgent,
    origin: 'https://venice.ai',
    referer: 'https://venice.ai/',
    cookie: `__venice-auth.session-token=${veniceAuth}`,
  }
  const viaCurl = () => curlFetch(url, { headers, signal: AbortSignal.timeout(30000) })
  let response
  try {
    response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(30000) })
  } catch (error) {
    if (!findCurl()) throw new SignInError(`wallet session check failed (${error.message}); sign in to venice.ai again`)
    response = await viaCurl()
  }
  if (isCloudflareBlock(response.status, response.headers)) {
    await response.body?.cancel().catch(() => {})
    if (!findCurl()) {
      throw new SignInError('wallet session check was challenged by Cloudflare; install curl or try again later')
    }
    response = await viaCurl()
    if (isCloudflareBlock(response.status, response.headers)) {
      await response.body?.cancel().catch(() => {})
      throw new SignInError('wallet session check was challenged by Cloudflare; try again later')
    }
  }
  if (!response.ok) throw new SignInError(`wallet session check failed (HTTP ${response.status}); sign in to venice.ai again`)
  const data = await response.json().catch(() => null)
  const uid = data?.address ?? data?.user?.id ?? null
  if (!uid) throw new SignInError('no wallet session found; sign in to venice.ai with your wallet, then run the login command again')
  return { uid, email: data?.user?.email ?? '' }
}

/** The session in the session file; throws when it does not hold a complete one. */
export function readSession() {
  const data = JSON.parse(readFileSync(sessionFile, 'utf8'))
  if (!data?.userAgent || (!data.client && !data.veniceAuth)) {
    throw new SignInError(`session file is incomplete (${sessionFile}); run the login command again`)
  }
  return data
}

/** A session without its token, which is new every minute: two that differ here are two logins. */
const loginOf = ({ access, expires, ...login }) => JSON.stringify(login)

function useSession(session) {
  state = session
  fileLogin = loginOf(session)
}

/**
 * Whether someone else put a login into the session file since this process last
 * read or wrote it: `login.mjs`, or a file copied from another computer. It is
 * taken over. A file that cannot be used counts as well, it may be a copy that
 * is still being written: the session in memory goes on, and the file is left alone.
 */
function sessionReplaced() {
  let session
  try {
    session = readSession()
  } catch (error) {
    // a deleted file is written again
    if (error.code === 'ENOENT') return false
    // the message of a SyntaxError can quote the file, and with it the cookie
    const reason = error instanceof SyntaxError ? 'it is not valid JSON' : error.message
    if (reason !== complaint) warn(`the new session file cannot be used (${reason}), going on with the session before it`)
    complaint = reason
    return true
  }
  complaint = null
  if (loginOf(session) === fileLogin) {
    // a newer token for the same login, from `login.mjs` or another proxy, is as good as an own one
    if (session.expires > (state.expires ?? 0)) Object.assign(state, { access: session.access, expires: session.expires })
    return false
  }
  useSession(session)
  log(`new login in the session file, going on as ${session.email || session.uid || 'unknown'}`)
  return true
}

/**
 * The session in use. A new login counts from the next call on, without a
 * restart, so a request that needs the session more than once passes it along.
 */
export async function loadSession({ force = false } = {}) {
  if (force || !state) useSession(readSession())
  else sessionReplaced()
  return state
}

/** Stores `session`, unless a new login has taken its place. */
function saveSession(session) {
  if (session !== state) return
  const tmp = `${sessionFile}.${randomUUID()}.tmp`
  mkdirSync(path.dirname(sessionFile), { recursive: true })
  writeFileSync(tmp, JSON.stringify(session, null, 1), { mode: 0o600 })
  // looked at last: a login between this and the rename would be lost
  if (sessionReplaced()) return rmSync(tmp, { force: true })
  renameSync(tmp, sessionFile)
  fileLogin = loginOf(session)
}

/** Only venice.ai and its Clerk backend are ever contacted. */
function assertDestination(url) {
  const origin = new URL(url).origin
  if (origin !== clerkBase && origin !== apiBase) throw new Error(`unexpected upstream: ${origin}`)
}

/** Which client talks to `url`: curl for the inference host (see config `transport`), fetch otherwise. */
export function transportFor(url) {
  if (new URL(url).origin !== apiBase || transport === 'fetch') return 'fetch'
  if (transport === 'curl') return 'curl'
  return findCurl() ? 'curl' : 'fetch'
}

/**
 * Fetch with the headers the Venice web app sends, as `session` (the one in use
 * when not given). Only the session cookie(s) are sent, so Cloudflare's
 * `cf_clearance` (which is bound to the browser) cannot invalidate the session.
 */
export async function veneziaFetch(url, { session, ...init } = {}) {
  assertDestination(url)
  session ??= await loadSession()
  const signal = init.signal ?? AbortSignal.timeout(requestTimeoutMs)
  const client = transportFor(url)

  const send = async () => {
    const headers = new Headers(init.headers)
    headers.set('user-agent', session.userAgent)
    headers.set('origin', 'https://venice.ai')
    headers.set('referer', 'https://venice.ai/')
    headers.set('cookie', sessionCookie(session))

    const response =
      client === 'curl'
        ? await curlFetch(url, { method: init.method, headers, body: init.body, signal })
        : await fetch(url, { ...init, headers, redirect: 'error', signal })

    // Clerk rotates __client while it is used; keep the newer value.
    if (captureRotatedCookies(session, response.headers)) saveSession(session)
    return response
  }

  // A block on curl (or on Clerk) is often a one-off and the next request passes;
  // Node fetch on the inference host is blocked every time, so it is not retried.
  const transient = client === 'curl' || new URL(url).origin === clerkBase
  const retries = transient ? cloudflareRetries : 0
  const response = await retryCloudflareBlock(send, { retries, delayMs: cloudflareRetryDelayMs, signal })

  if (isCloudflareBlock(response.status, response.headers)) {
    await response.body?.cancel()
    const tries = retries ? ` (${retries + 1} attempts)` : ''
    const hint =
      client === 'curl'
        ? 'refresh the cookies (login command)'
        : 'Node fetch is blocked on this route; install curl or set VENICE_WEB_TRANSPORT=curl'
    throw new SignInError(`Venice asked for a Cloudflare challenge (${client})${tries}; ${hint}`)
  }

  return response
}

/** Reads the active session id and account from Clerk (wallet sessions via venice.ai's own auth). */
async function ensureSessionIdentity(session) {
  if (isWalletSession(session)) {
    const identity = await fetchWalletIdentity(session.veniceAuth, session.userAgent)
    session.uid = identity.uid
    if (identity.email) session.email = identity.email
    return session
  }
  const response = await veneziaFetch(`${clerkBase}/v1/client${clerkVersion}`, { session })
  if (!response.ok) throw new SignInError(`Clerk rejected the stored session (HTTP ${response.status})`)
  const data = await response.json()
  const sessions = (data.response?.sessions ?? data.client?.sessions ?? []).filter((item) => item.status === 'active')
  const chosen = (session.uid && sessions.find((item) => item.user?.id === session.uid)) || sessions[0]
  if (!chosen) throw new SignInError('no active Venice session in the stored cookies')
  session.sessionId = chosen.id
  session.uid = chosen.user?.id ?? session.uid
  session.email =
    chosen.user?.email_addresses?.find((item) => item.id === chosen.user?.primary_email_address_id)?.email_address ??
    session.email
  return session
}

/**
 * Mints (or reuses) a Clerk session JWT for `session` (the one in use when not
 * given). Single-flight: concurrent requests of one session wait for the same
 * token instead of minting several.
 */
export async function mintToken({ force = false, session } = {}) {
  session ??= await loadSession()
  // Wallet sessions authenticate by cookie alone; there is no Clerk JWT to mint.
  if (isWalletSession(session)) return null
  if (!force && session.access && session.expires > Date.now() + tokenRefreshSkewMs) return session.access
  const running = tokenFlights.get(session)
  if (running) return running

  const flight = (async () => {
    try {
      if (!session.sessionId) await ensureSessionIdentity(session)
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await veneziaFetch(
          `${clerkBase}/v1/client/sessions/${encodeURIComponent(session.sessionId)}/tokens${clerkVersion}`,
          {
            session,
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: 'organization_id=&tab_state=focused&force_origin=true',
          },
        )
        if (response.status === 401 && attempt === 0) {
          await ensureSessionIdentity(session)
          continue
        }
        if (!response.ok) throw new SignInError(`could not mint a Venice session token (HTTP ${response.status})`)
        const { jwt } = await response.json()
        const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))
        if (claims.sub && session.uid && claims.sub !== session.uid) {
          throw new SignInError('the signed-in account changed; sign in again')
        }
        session.access = jwt
        session.expires = claims.exp * 1000
        saveSession(session)
        return jwt
      }
      throw new Error('could not mint a Venice session token')
    } finally {
      tokenFlights.delete(session)
    }
  })()
  tokenFlights.set(session, flight)
  return flight
}

/** Some inference requests carry a short-lived client attestation token. */
async function attestationToken(headers, session) {
  const cached = attestations.get(session)
  if (cached && cached.expires > Date.now()) return cached.value
  const response = await veneziaFetch(`${apiBase}/api/app/user/client_attestation/mint`, {
    session,
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ env: {} }),
  })
  if (!response.ok) return null
  const data = await response.json().catch(() => null)
  if (!data?.token) return null
  attestations.set(session, { value: data.token, expires: Date.now() + attestationTtlMs })
  return data.token
}

/**
 * A `FormData` as bytes plus its `multipart/form-data; boundary=…` type. curl
 * reads the body from stdin, so the multipart encoding is done here, by the
 * same encoder `fetch()` uses.
 */
export async function multipartBody(form) {
  const request = new Request('http://localhost/', { method: 'POST', body: form })
  return { body: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get('content-type') }
}

/**
 * Calls the web inference endpoint, retrying once with a freshly minted token on
 * 401 (a rotated or revoked session).
 *
 * `files` (`{ mediaId, mimeType, data }`) turn the request into the multipart
 * form the web client sends with images: the JSON body in `request` and every
 * image in its own `media.<media_id>` field (docs/PROTOCOL.md §2b).
 */
export async function upstreamChat(body, route = INFERENCE_PATH, signal, files = []) {
  const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs)

  let payload = JSON.stringify(body)
  let contentType = 'application/json'
  if (files.length) {
    const form = new FormData()
    form.append('request', payload)
    for (const file of files) form.append(`media.${file.mediaId}`, new Blob([file.data], { type: file.mimeType }), 'image')
    ;({ body: payload, contentType } = await multipartBody(form))
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    // cookie, token and attestation have to be of the same session, also when a login comes in halfway
    const session = await loadSession()
    const access = await mintToken({ force: attempt > 0, session })
    const headers = {
      // Wallet sessions have no Clerk JWT; the session cookie (sent by veneziaFetch) is the credential.
      ...(access ? { authorization: `Bearer ${access}` } : {}),
      'content-type': contentType,
      // no `accept: text/event-stream`: Cloudflare blocks the route with it, and
      // the backend streams SSE without it anyway
      'x-venice-middleface-version': middlefaceVersion,
      'x-venice-request-timestamp-ms': String(Date.now()),
    }
    if (route.startsWith('/api/inference/')) {
      const token = await attestationToken(headers, session)
      if (token) headers['x-venice-client-attestation'] = token
    }
    const response = await veneziaFetch(apiBase + route, {
      session,
      method: 'POST',
      headers,
      body: payload,
      signal: timeout,
    })
    // a wallet session has no token to refresh: a 401 means the cookie itself
    // was turned down, so asking again only repeats the answer
    if (isWalletSession(session) && response.status === 401) {
      await response.body?.cancel()
      throw new SignInError('wallet session expired or rejected; sign in to venice.ai again and run the login command')
    }
    if (response.status === 401 && attempt === 0) {
      await response.body?.cancel()
      continue
    }
    return response
  }
  throw new Error('Venice request failed')
}

/** Small health probe used by `doctor` and `/health`. */
export async function probeAccount() {
  const session = await loadSession()
  await ensureSessionIdentity(session)
  return { email: session.email, uid: session.uid, sessionId: session.sessionId }
}

export { AGENT_IMAGE_PATH, INFERENCE_PATH }
