// Native Amazon Quick account login (browser OAuth, no desktop app needed).
//
// Replays the same OIDC dance the desktop app performs at sign-in:
//
//   https://quick.aws.com/sn?qwSurface=desktop:<nonce>:<port>:<appVersion>
//     → browser login (Amazon resolves the account/tenant)
//     → GET 127.0.0.1:<port>/callback?nonce&issuerUrl&tenantUrl&idcRegion…
//     → POST oidc.<idcRegion>.amazonaws.com/client/register  (dynamic client)
//     → 302 → oidc.<idcRegion>.amazonaws.com/authorize (PKCE)
//     → GET 127.0.0.1:<port>/?code&state
//     → POST oidc.<idcRegion>.amazonaws.com/token          (code exchange)
//     → POST <tenant>/integration/quick-work/user-info
//     → session {jwt:id_token, ws_host, actor_arn, …} saved to a config file
//
// The saved session drives the chat WS directly — no outpost, no desktop app.
// Refresh uses grantType:"refresh_token" on the same OIDC token endpoint and
// is written back to the file so rotated refresh tokens survive restarts.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, rmSync, rmdirSync, statSync, utimesSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { withFileLock } from './sessions.mjs'

export class OAuthError extends Error {
  constructor(message, { status, kind } = {}) {
    super(message)
    this.name = 'OAuthError'
    this.status = status
    this.kind = kind // 'auth' | 'timeout' | 'http' | 'abort' | 'mismatch' | 'paste' | 'discovery-saved'
  }
}

/** An account name fit for the log: the first character and the domain of any address in it. */
export const maskAccount = (s) => String(s ?? '').replace(/([^\s@:/])[^\s@:/]*@([^\s@:/]+)/g, '$1***@$2')

const APP_VERSION = '1.2.4660'
const SURFACE = 'QUICK_WORK_DESKTOP_WINDOWS'
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

const SOCIAL_DISCOVERY = {
  prod: 'https://quick.aws.com/sn',
  beta: 'https://devtest.quicksuite.aws.dev/sn',
  integ: 'https://devtest.quicksuite.aws.dev/sn',
  dev: 'https://devtest.quicksuite.aws.dev/sn',
}
const SOCIAL_DATA_PLANE = {
  prod: 'https://cell001.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev',
  beta: 'https://cell001.dp.appintegrations.us-west-2.beta.plato.ai.aws.dev',
  integ: 'https://cell001.dp.appintegrations.us-west-2.beta.plato.ai.aws.dev',
  dev: 'https://cell001.dp.appintegrations.us-west-2.beta.plato.ai.aws.dev',
}
const SOCIAL_SCOPES = { prod: 'quicksight:read_write', beta: 'quicksight_test:read_write', integ: 'quicksight_test:read_write', dev: 'quicksight_test:read_write' }

const b64url = (buf) => Buffer.from(buf).toString('base64url')
const rand = () => b64url(randomBytes(32))
const pkce = () => {
  const verifier = rand()
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

function decodeJwt(token) {
  try {
    const part = token.split('.')[1]
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

const oneLine = (v) => String(v ?? '').split(/\s+/).join(' ').trim()

async function postJson(fetchImpl, url, body, headers = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new OAuthError(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 300)}`, { status: res.status, kind: 'http' })
  let parsed
  try { parsed = JSON.parse(text) } catch (e) { throw new OAuthError(`invalid JSON from ${new URL(url).host}: ${e?.message}`, { kind: 'http' }) }
  if (!parsed || typeof parsed !== 'object') throw new OAuthError(`unexpected JSON from ${new URL(url).host}`, { kind: 'http' })
  return parsed
}

function normalizeUserInfo(raw) {
  if (raw && typeof raw.userInfo === 'object') raw = raw.userInfo
  const pick = (...keys) => {
    for (const k of keys) {
      const v = raw?.[k]
      if (v != null && v !== '') return oneLine(v)
    }
    return ''
  }
  return {
    email: pick('email', 'emailAddress'),
    user_name: pick('userName', 'user_name', 'username'),
    first_name: pick('firstName', 'first_name'),
    last_name: pick('lastName', 'last_name'),
    display_name: pick('displayName', 'display_name'),
    user_arn: pick('userArn', 'user_arn'),
    quicksight_external_user_arn: pick('quicksightExternalUserArn', 'quicksight_external_user_arn'),
    role: pick('role'),
    identity_type: pick('identityType', 'identity_type'),
    aws_account_id: pick('awsAccountId', 'aws_account_id', 'accountId'),
    account_name: pick('accountName', 'account_name'),
    external_id: pick('externalId', 'external_id'),
    account_ownership: pick('accountOwnership', 'account_ownership'),
  }
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

// Result pages are a small branded card (dark glass panel + status badge) —
// kept deliberately distinct from a stock browser/system page.
const page = ({ icon, tone, title, children }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1rem;
 font-family:"Avenir Next","Segoe UI",system-ui,sans-serif;color:#e8ecf4;
 background:radial-gradient(900px 480px at 50% -12%,rgba(59,130,246,.35),transparent 65%),#0a0f1c}
.card{width:min(26rem,100%);padding:2.4rem 2rem 2rem;border-radius:1.25rem;text-align:center;
 background:rgba(17,24,39,.72);border:1px solid rgba(148,163,184,.16);
 box-shadow:0 24px 70px rgba(0,0,0,.5);backdrop-filter:blur(10px)}
.ring{width:3.4rem;height:3.4rem;margin:0 auto 1.1rem;border-radius:50%;
 display:grid;place-items:center;font-size:1.5rem;font-weight:700}
.ok{background:rgba(52,211,153,.12);color:#6ee7b7;border:1px solid rgba(52,211,153,.35)}
.bad{background:rgba(248,113,113,.12);color:#fca5a5;border:1px solid rgba(248,113,113,.35)}
.wait{background:rgba(96,165,250,.12);color:#93c5fd;border:1px solid rgba(96,165,250,.35)}
h1{font-size:1.2rem;margin:.1rem 0 .55rem;font-weight:650;letter-spacing:.01em}
.sub{color:#8b96ab;font-size:.86rem;line-height:1.55}
.acct{display:inline-block;margin:.35rem 0 .8rem;padding:.28rem .7rem;border-radius:999px;
 background:rgba(59,130,246,.12);border:1px solid rgba(96,165,250,.25);
 color:#bfdbfe;font-size:.82rem;word-break:break-all}
.err{margin-top:.4rem;padding:.6rem .8rem;border-radius:.6rem;text-align:left;
 background:rgba(248,113,113,.08);border:1px solid rgba(248,113,113,.22);
 color:#fecaca;font-size:.78rem;line-height:1.45;word-break:break-word}
</style></head><body><main class="card"><div class="ring ${tone}">${icon}</div><h1>${esc(title)}</h1>${children}</main></body></html>`

const successPage = (who) => page({
  icon: '✓', tone: 'ok', title: 'Signed in to Amazon Quick',
  children: `${who ? `<span class="acct">${esc(who)}</span>` : ''}<p class="sub">Login complete — you can return to magpie now; this window is no longer needed.</p>`,
})
const failPage = (msg) => page({
  icon: '!', tone: 'bad', title: 'Sign-in did not complete',
  children: `<div class="err">${esc(msg)}</div><p class="sub">Close this window and start the login again from magpie.</p>`,
})
const waitingPage = () => page({
  icon: '…', tone: 'wait', title: 'Finish signing in',
  children: `<p class="sub">Complete the Amazon login in the tab that opened <code>quick.aws.com</code> — this page only confirms the result.</p>`,
})

// ---------------------------------------------------------------- store ----

/** Where OAuth sessions live (contains refresh tokens — keep private). */
export function defaultStoreDir() {
  const home = os.homedir()
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'magpie-aws-quick')
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'magpie-aws-quick')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'magpie-aws-quick')
}

/**
 * JSON file store for OAuth sessions, keyed by magpie account key.
 * Persisting refresh tokens locally is required — OIDC refresh tokens can
 * rotate, so refreshed credentials must survive a magpie restart.
 */
export function createSessionStore({ dir, lockStaleMs = 30_000, lockWaitMs = 60_000 } = {}) {
  const d = dir || defaultStoreDir()
  const file = path.join(d, 'oauth-sessions.json')
  const read = () => {
    try {
      const db = JSON.parse(readFileSync(file, 'utf8'))
      return db && typeof db === 'object' && db.accounts && typeof db.accounts === 'object' ? db : { accounts: {} }
    } catch {
      return { accounts: {} }
    }
  }
  // For a change, an unreadable file is not an empty one: writing over it
  // would erase every other account.
  const readForChange = () => {
    let text
    try { text = readFileSync(file, 'utf8') } catch (e) {
      if (e?.code === 'ENOENT') return { accounts: {} }
      throw e
    }
    try {
      const db = JSON.parse(text)
      if (db?.accounts && typeof db.accounts === 'object') return db
    } catch {}
    if (text.trim()) renameSync(file, `${file}.bad-${Date.now()}`) // kept for a manual repair
    return { accounts: {} }
  }
  const write = (db) => {
    mkdirSync(d, { recursive: true })
    // One name per writer: two processes sharing it renamed each other's
    // half-written file into place.
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, file)
    } catch (e) {
      try { rmSync(tmp, { force: true }) } catch {}
      throw e
    }
    try { chmodSync(file, 0o600) } catch {}
  }
  // Read, change one account, write back, with every other process kept out in
  // between: they all share this one file, and a write built on an older read
  // put back the tokens another account had just replaced.
  const change = (fn) => {
    let ran = false
    const step = () => {
      ran = true
      const db = readForChange()
      const before = JSON.stringify(db)
      const out = fn(db.accounts)
      if (JSON.stringify(db) !== before) write(db)
      return out
    }
    try {
      return withFileLock(`${file}.lock`, step)
    } catch (e) {
      // Losing a fresh token is worse than writing without the lock.
      if (ran) throw e
      return step()
    }
  }
  return {
    file,
    get: (key) => read().accounts[key],
    set: (key, sess) => { change((a) => { a[key] = sess }) },
    remove: (key) => { change((a) => { delete a[key] }) },
    list: () => Object.keys(read().accounts),
    /** Every record; throws when the file is there but cannot be read, which `get` and `list` report as empty. */
    all: () => {
      let text
      try { text = readFileSync(file, 'utf8') } catch (e) {
        if (e?.code === 'ENOENT') return {}
        throw e
      }
      return JSON.parse(text)?.accounts ?? {}
    },
    /** Replace one record by what `fn(current)` returns; an undefined return leaves it as it is. */
    update: (key, fn) => change((a) => {
      const next = fn(a[key])
      if (next !== undefined) a[key] = next
      return a[key]
    }),
    /**
     * Run `fn` while no other process refreshes this account. The plugin's old
     * and new host overlap after an update, and a refresh token is spent once.
     */
    async withRefreshLock(key, fn, log = () => {}) {
      const lock = path.join(d, `refresh-${createHash('sha256').update(String(key)).digest('hex').slice(0, 16)}.lock`)
      const inode = () => { try { return statSync(lock).ino } catch { return null } }
      let mine = null
      try { mkdirSync(d, { recursive: true }) } catch {}
      for (const end = Date.now() + lockWaitMs; ;) {
        try { mkdirSync(lock); mine = inode(); break } catch (e) {
          if (e?.code !== 'EEXIST') { log(`[oauth] refresh lock unavailable (${e?.code ?? 'error'}); refreshing without it`); break }
        }
        let st = null
        try { st = statSync(lock) } catch { continue }
        // A live holder touches its lock; an old one was left by a dead process.
        if (Date.now() - st.mtimeMs > lockStaleMs && inode() === st.ino) { try { rmdirSync(lock); continue } catch {} }
        if (Date.now() >= end) { log('[oauth] refresh lock still held elsewhere; refreshing without it'); break }
        await new Promise((r) => setTimeout(r, 50))
      }
      const beat = mine == null ? null : setInterval(() => {
        if (inode() === mine) try { const t = new Date(); utimesSync(lock, t, t) } catch {}
      }, Math.max(20, lockStaleMs / 4))
      beat?.unref?.()
      try {
        return await fn()
      } finally {
        if (beat) clearInterval(beat)
        if (mine != null && inode() === mine) try { rmdirSync(lock) } catch {}
      }
    },
  }
}

// ---------------------------------------------------------- discovery ----

const DISCOVERY_FILE = 'oauth-discovery.json'
const DISCOVERY_FIELDS = ['issuer_url', 'tenant_url', 'account', 'idc_instance_id', 'idc_region']

/** The five hop-1 discovery fields, under whichever alias the callback used. */
function discoveryOf(q) {
  return {
    issuer_url: q.get('issuerUrl') || q.get('issuer_url') || q.get('issuer') || '',
    tenant_url: q.get('tenantUrl') || q.get('tenant_url') || '',
    account: q.get('account') || '',
    idc_instance_id: q.get('idcInstanceId') || q.get('idc_instance_id') || '',
    idc_region: q.get('idcRegion') || q.get('idc_region') || '',
  }
}

/**
 * Save hop-1 discovery fields for the next sign-in attempt — a browser on
 * another computer can't reach the 127.0.0.1 callback, so its pasted
 * /callback address is kept here and the retry skips straight to the OIDC
 * authorize URL. No tokens or secrets: just the discovery fields.
 */
export function rememberDiscovery(dir, discovery) {
  const d = dir || defaultStoreDir()
  mkdirSync(d, { recursive: true })
  const file = path.join(d, DISCOVERY_FILE)
  const data = { saved_at: Date.now() }
  for (const k of DISCOVERY_FIELDS) data[k] = String(discovery?.[k] ?? '')
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n')
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, file)
  try { chmodSync(file, 0o600) } catch {}
}

/**
 * One-shot read of a saved hop-1 discovery: deletes the file and returns the
 * fields only while saved_at is within maxAge — a stale entry must not lend
 * one account's identity-center data to a different account's sign-in.
 */
export function takeDiscovery(dir, maxAgeMs = 15 * 60 * 1000) {
  const file = path.join(dir || defaultStoreDir(), DISCOVERY_FILE)
  let raw
  try { raw = readFileSync(file, 'utf8') } catch { return null }
  try { rmSync(file, { force: true }) } catch {}
  let data
  try { data = JSON.parse(raw) } catch { return null }
  const savedAt = Number(data?.saved_at)
  const age = Date.now() - savedAt
  if (!Number.isFinite(savedAt) || age < 0 || age > maxAgeMs) return null
  const out = {}
  for (const k of DISCOVERY_FIELDS) out[k] = String(data?.[k] ?? '')
  return out
}

// ------------------------------------------------------------- refresh ----

const endpointCache = new Map()

/** Resolve the OIDC token endpoint: discovery doc first, regional fallback. */
async function tokenEndpointFor(sess, fetchImpl) {
  const issuer = sess?.client?.issuer_url || sess?.issuer_url || ''
  if (issuer) {
    const hit = endpointCache.get(issuer)
    let ep = hit?.ep ?? null
    // An answer is kept; a failure only for a while, so it is asked again.
    if (!ep && !(Date.now() < hit?.retryAt)) {
      try {
        const r = await fetchImpl(`${issuer}/.well-known/openid-configuration`)
        if (r.ok) ep = (await r.json())?.token_endpoint || null
      } catch {}
      endpointCache.set(issuer, { ep, retryAt: Date.now() + 5 * 60_000 })
    }
    if (ep) return ep
  }
  const idc = sess?.client?.idc_region || sess?.region || 'us-east-1'
  return `https://oidc.${idc}.amazonaws.com/token`
}

/** `fetchImpl` that gives up after `ms`: a refresh that hangs holds up every request of its account. */
const timedFetch = (fetchImpl, ms) => (url, init = {}) => fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(ms) })

/** Refresh the stored OAuth session via grantType:refresh_token; mutates `sess`. */
export async function refreshSession(sess, { fetchImpl: rawFetch = fetch, timeoutMs = 20_000, onTokens } = {}) {
  const fetchImpl = timedFetch(rawFetch, timeoutMs)
  const rt = sess?.tokens?.refresh_token
  if (!rt) throw new OAuthError('stored session has no refresh_token; log in again', { status: 401, kind: 'auth' })
  const endpoint = await tokenEndpointFor(sess, fetchImpl)
  const tok = await postJson(fetchImpl, endpoint, {
    clientId: sess.client?.client_id || '',
    clientSecret: sess.client?.client_secret || '',
    grantType: 'refresh_token',
    refreshToken: rt,
  })
  const access = tok.accessToken || tok.access_token || ''
  if (!access) throw new OAuthError('refresh returned no accessToken; log in again', { status: 401, kind: 'auth' })
  const idToken = tok.idToken || tok.id_token || ''
  const expiresIn = Number(tok.expiresIn ?? tok.expires_in ?? 0)
  const claims = decodeJwt(idToken)
  const now = Math.floor(Date.now() / 1000)
  sess.tokens = {
    access_token: access,
    refresh_token: tok.refreshToken || tok.refresh_token || rt,
    id_token: idToken,
    expires_in: expiresIn,
  }
  sess.jwt = idToken || access
  sess.usable_until = expiresIn ? now + expiresIn : (Number(claims.exp) || sess.usable_until || 0)
  sess.obtained_at = now
  // The server now takes only the new token: hand it over before anything else.
  await onTokens?.(sess)
  // best-effort: refresh the account descriptor too (arn may matter)
  try {
    const base = String(sess.tenant_url || '').replace(/\/+$/, '')
    if (base) sess.user_info = normalizeUserInfo(await postJson(timedFetch(rawFetch, Math.min(timeoutMs, 5_000)), `${base}/integration/quick-work/user-info`, {}, { Authorization: `Bearer ${access}` }))
  } catch {}
  return sess
}

// ------------------------------------------------------------ login flow ----

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

async function defaultOpen(url) {
  const args = process.platform === 'win32' ? ['cmd', '/c', 'start', '""', url]
    : process.platform === 'darwin' ? ['open', url]
      : ['xdg-open', url]
  const child = spawn(args[0], args.slice(1), { detached: true, stdio: 'ignore' })
  child.unref()
}

/**
 * Search params of a pasted sign-in address: a full URL (any scheme, or none),
 * a scheme-less host/path, or a bare query string ("?code=…&state=…" or
 * "code=…&state=…"). Returns null when the text carries no query at all.
 */
function parsePastedQuery(pasted) {
  const s = String(pasted ?? '').trim()
  if (!s) return null
  const noHash = s.split('#', 1)[0]
  const qi = noHash.indexOf('?')
  let query = null
  if (qi >= 0) query = noHash.slice(qi + 1)
  else if (/^[^\s/?#]*=/.test(noHash)) query = noHash
  if (query == null) return null
  return new URLSearchParams(query)
}

/**
 * Start the browser OAuth login without opening a browser. Resolves, once the
 * localhost callback server is listening, to { url, done, cancel, submit }:
 *   url     the quick.aws.com/sn sign-in URL to give the user — or, when
 *           `discovery` is given (a saved hop-1 result), the OIDC authorize
 *           URL directly, skipping the discovery hop
 *   done    Promise<session> — the saved-session object shaped for
 *           createSessionStore().set(key, sess); rejects on failure/timeout/cancel
 *   cancel  abort the wait (same as an AbortSignal: OAuthError kind 'abort',
 *           server closed)
 *   submit  Promise<session> — finish the login from a pasted browser address
 *           (a browser on another computer can't reach the 127.0.0.1 server);
 *           a pasted hop-1 callback instead saves its discovery fields for the
 *           next attempt and throws OAuthError kind 'discovery-saved'
 * Rejects if the callback server cannot listen.
 *
 * @param {object} p
 * @param {string}  [p.stage]       build stage (prod default)
 * @param {number}  [p.port]        callback port (default: free port)
 * @param {number}  [p.timeoutMs]   how long to wait for the browser (default 10min)
 * @param {AbortSignal} [p.signal]  cancel the wait
 * @param {Function} [p.fetchImpl]  injectable fetch (tests)
 * @param {object}  [p.discovery]   saved hop-1 discovery {issuer_url, tenant_url,
 *                                  account, idc_instance_id, idc_region}: skip hop 1
 * @param {string}  [p.dir]         where rememberDiscovery saves hop-1 data
 *                                  (default: platform config dir)
 * @param {Function} [p.log]
 */
export async function startOAuthLogin({ stage = 'prod', port, timeoutMs = LOGIN_TIMEOUT_MS, signal, fetchImpl = fetch, log = () => {}, appVersion = APP_VERSION, surface = SURFACE, discovery: presetDiscovery, dir = defaultStoreDir() } = {}) {
  const state = rand()
  const nonce = rand()
  const { verifier, challenge } = pkce()
  const listenPort = port || (await freePort())
  // AWS OIDC public clients only accept loopback redirect URIs with an empty
  // path — the code lands on "/"; a bare "/" visit (no OAuth params) shows the
  // waiting page instead.
  const redirectUri = `http://127.0.0.1:${listenPort}`
  const scopes = SOCIAL_SCOPES[stage] || SOCIAL_SCOPES.prod

  const params = { discovery: {}, client_id: '', client_secret: '', tokens: {}, user_info: {}, tenant_url: '' }

  // cancel() and an outer AbortSignal share the one abort path.
  const ac = new AbortController()
  const onOuterAbort = () => ac.abort()
  if (signal?.aborted) ac.abort()
  else signal?.addEventListener('abort', onOuterAbort, { once: true })

  let resolveParams, rejectParams
  const paramsDone = new Promise((resolve, reject) => { resolveParams = resolve; rejectParams = reject })
  const done = paramsDone.then((p) => buildSession(p, { stage }))
  done.catch(() => {}) // an un-awaited done must not trip unhandledRejection

  let submit
  const started = new Promise((resolve, reject) => {
    let finished = false
    // A failure before the listen callback rejects startOAuthLogin itself;
    // after it, only `done` (paramsDone) rejects — resolve(url) already ran.
    const failWait = (err) => { rejectParams(err); reject(err) }
    const settle = (fn, arg) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onOuterAbort)
      try { server.close() } catch {}
      fn(arg)
    }
    const reply = (res, status, body) => {
      const data = Buffer.from(body)
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' })
      res.end(data)
    }
    const fail = (res, msg, status = 400) => {
      reply(res, status, failPage(msg))
      log(`[oauth] ${msg}`)
      settle(failWait, new OAuthError(msg, { kind: 'auth', status }))
    }

    // ---- the two callback hops, shared by the HTTP server and submit() ----

    // Register the dynamic OIDC client for params.discovery and build the
    // authorize URL the browser is sent to.
    const registerClient = async () => {
      const idcRegion = params.discovery.idc_region || 'us-east-1'
      const client = await postJson(fetchImpl, `https://oidc.${idcRegion}.amazonaws.com/client/register`, {
        clientName: 'AmazonQuick-Desktop',
        clientType: 'public',
        scopes: [scopes],
        grantTypes: ['authorization_code', 'refresh_token'],
        redirectUris: [redirectUri],
        issuerUrl: params.discovery.issuer_url,
      }).catch((e) => { throw new OAuthError(`client registration failed: ${e?.message ?? e}`, { kind: 'http' }) })
      params.client_id = client.clientId || client.client_id || ''
      params.client_secret = client.clientSecret || client.client_secret || ''
      if (!params.client_id) throw new OAuthError('client registration returned no clientId', { kind: 'http', status: 502 })
      params.discovery.idc_region = idcRegion
      const authUrl = new URL(`https://oidc.${idcRegion}.amazonaws.com/authorize`)
      authUrl.searchParams.set('response_type', 'code')
      authUrl.searchParams.set('client_id', params.client_id)
      authUrl.searchParams.set('redirect_uri', redirectUri)
      authUrl.searchParams.set('scope', scopes)
      authUrl.searchParams.set('state', state)
      authUrl.searchParams.set('code_challenge', challenge)
      authUrl.searchParams.set('code_challenge_method', 'S256')
      return authUrl.toString()
    }

    // Hop 1 (/callback): validate the discovery nonce, record the tenant's
    // discovery fields, register the client — returns the authorize URL.
    const discover = async (q) => {
      if (q.get('nonce') !== nonce) throw new OAuthError('Discovery nonce mismatch (stale login link?)', { kind: 'mismatch', status: 400 })
      if (q.get('error')) throw new OAuthError(`Login failed: ${q.get('error')} ${q.get('error_description') || ''}`.trim(), { kind: 'auth', status: 400 })
      params.discovery = discoveryOf(q)
      params.tenant_url = params.discovery.tenant_url
      if (!params.discovery.issuer_url) throw new OAuthError('discovery callback did not provide issuerUrl', { kind: 'auth', status: 400 })
      return registerClient()
    }

    // Hop 2 (/?code&state): validate state, exchange the code, read
    // user-info — returns the display name for the success page.
    const exchange = async (q) => {
      if (q.get('state') !== state) throw new OAuthError('OAuth state mismatch', { kind: 'mismatch', status: 400 })
      if (q.get('error')) throw new OAuthError(`Sign-in failed: ${q.get('error')} ${q.get('error_description') || ''}`.trim(), { kind: 'auth', status: 400 })
      const code = q.get('code')
      if (!code) throw new OAuthError('OAuth callback has no code', { kind: 'mismatch', status: 400 })
      const idcRegion = params.discovery.idc_region || 'us-east-1'
      const tok = await postJson(fetchImpl, `https://oidc.${idcRegion}.amazonaws.com/token`, {
        clientId: params.client_id,
        clientSecret: params.client_secret,
        grantType: 'authorization_code',
        code,
        redirectUri,
        codeVerifier: verifier,
      }).catch((e) => { throw new OAuthError(`token exchange failed: ${e?.message ?? e}`, { kind: 'http' }) })
      params.tokens = {
        access_token: tok.accessToken || tok.access_token || '',
        refresh_token: tok.refreshToken || tok.refresh_token || '',
        id_token: tok.idToken || tok.id_token || '',
        expires_in: Number(tok.expiresIn ?? tok.expires_in ?? 0),
      }
      if (!params.tokens.id_token && !params.tokens.access_token) throw new OAuthError('token response has no idToken/accessToken', { kind: 'http', status: 502 })
      const base = String(params.tenant_url || '').replace(/\/+$/, '') || SOCIAL_DATA_PLANE[stage] || SOCIAL_DATA_PLANE.prod
      const infoBase = base.includes('dp.appintegrations') ? base : (SOCIAL_DATA_PLANE[stage] || SOCIAL_DATA_PLANE.prod)
      params.user_info = normalizeUserInfo(await postJson(fetchImpl, `${infoBase}/integration/quick-work/user-info`, {}, {
        Authorization: `Bearer ${params.tokens.access_token}`,
      }).catch((e) => { throw new OAuthError(`user-info failed: ${e?.message ?? e}`, { kind: 'http' }) }))
      return params.user_info.email || params.user_info.display_name || params.user_info.user_name || ''
    }

    // Finish the login from an address the user copied out of a browser that
    // can't reach this machine's 127.0.0.1 server.
    const pasteError = () => new OAuthError('这不是登录完成后的地址。请把登录完成后浏览器地址栏里的完整地址粘贴过来。', { kind: 'paste' })
    submit = async (pasted) => {
      if (finished) return done
      const q = parsePastedQuery(pasted)
      if (q?.has('nonce')) {
        // hop 1 reached Amazon but not us: keep the discovery fields so the
        // next attempt can go straight to the authorize URL
        if (q.get('nonce') !== nonce) throw pasteError()
        if (q.get('error')) throw new OAuthError(`Login failed: ${q.get('error')} ${q.get('error_description') || ''}`.trim(), { kind: 'auth', status: 400 })
        rememberDiscovery(dir, discoveryOf(q))
        throw new OAuthError('hop-1 discovery saved for the next attempt', { kind: 'discovery-saved' })
      }
      if (q?.has('code')) {
        try {
          await exchange(q)
        } catch (e) {
          if (e?.kind === 'mismatch') throw pasteError()
          throw e
        }
        settle(resolveParams, params)
        return done
      }
      if (q?.has('error')) {
        throw new OAuthError(`Login failed: ${q.get('error')} ${q.get('error_description') || ''}`.trim(), { kind: 'auth', status: 400 })
      }
      throw pasteError()
    }

    const server = createServer(async (req, res) => {
      try {
        const u = new URL(req.url, `http://127.0.0.1:${listenPort}`)
        if (u.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return }
        if (u.pathname === '/callback') {
          const location = await discover(u.searchParams)
          res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        if (u.pathname === '/' || u.pathname === '/index.html') {
          const q = u.searchParams
          const isCallback = q.has('code') || q.has('state') || q.has('error')
          if (!isCallback) { reply(res, 200, waitingPage()); return }
          const display = await exchange(q)
          reply(res, 200, successPage(display))
          settle(resolveParams, params)
          return
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('not found')
      } catch (e) {
        // a request that isn't this login's own callback (a stale link, a
        // mismatched nonce/state) gets the fail page but the login keeps
        // waiting — only provider errors and exchange failures end it
        if (e?.kind === 'mismatch') {
          const msg = String(e?.message ?? e)
          reply(res, 400, failPage(msg))
          log(`[oauth] ${msg}`)
          return
        }
        fail(res, String(e?.message ?? e), e?.status ?? 502)
      }
    })
    server.on('error', (e) => settle(failWait, new OAuthError(`cannot listen on 127.0.0.1:${listenPort}: ${e?.message ?? e}`, { kind: 'http' })))
    const timer = setTimeout(() => settle(failWait, new OAuthError(`timed out waiting for the browser login (${Math.round(timeoutMs / 60000)} min)`, { kind: 'timeout' })), timeoutMs)
    timer.unref?.()
    const onCancel = () => settle(failWait, new OAuthError('login cancelled', { kind: 'abort' }))
    if (ac.signal.aborted) onCancel()
    else ac.signal.addEventListener('abort', onCancel, { once: true })
    if (!finished) server.listen(listenPort, '127.0.0.1', () => {
      const start = async () => {
        let url
        if (presetDiscovery) {
          // a previous attempt already learned the tenant's discovery
          // fields: skip hop 1 and hand out the OIDC authorize URL
          params.discovery = {
            issuer_url: String(presetDiscovery.issuer_url ?? ''),
            tenant_url: String(presetDiscovery.tenant_url ?? ''),
            account: String(presetDiscovery.account ?? ''),
            idc_instance_id: String(presetDiscovery.idc_instance_id ?? ''),
            idc_region: String(presetDiscovery.idc_region ?? ''),
          }
          params.tenant_url = params.discovery.tenant_url
          if (!params.discovery.issuer_url) throw new OAuthError('saved discovery has no issuer_url', { kind: 'http' })
          url = await registerClient()
          log(`[oauth] sign-in URL (saved discovery, discovery hop skipped): ${url}`)
        } else {
          const discoverBase = SOCIAL_DISCOVERY[stage] || SOCIAL_DISCOVERY.prod
          const surface_ = encodeURIComponent(`desktop:${nonce}:${listenPort}:${appVersion}`)
          url = `${discoverBase}?qwSurface=${surface_}`
          log(`[oauth] sign-in URL (open it in this machine's browser): ${url}`)
        }
        log('[oauth] waiting for the browser login…')
        resolve(url)
      }
      start().catch((e) => settle(failWait, e))
    })
  })

  const url = await started
  return { url, done, cancel: () => ac.abort(), submit }
}

/**
 * Run the full browser OAuth login, opening the sign-in URL in the default
 * browser. Resolves a saved-session object shaped for
 * createSessionStore().set(key, sess).
 *
 * @param {object} p  same options as startOAuthLogin, plus:
 * @param {Function} [p.openBrowser] injectable browser opener (tests; may return the URL)
 */
export async function runOAuthLogin(opts = {}) {
  const { url, done } = await startOAuthLogin(opts)
  const open = opts.openBrowser ?? defaultOpen
  const log = opts.log ?? (() => {})
  Promise.resolve().then(() => open(url)).catch(() => log('[oauth] could not open a browser; use the URL above'))
  return done
}

/** Assemble the stored-session record from a completed login. */
export function buildSession(p, { stage = 'prod' } = {}) {
  let tenant = String(p.tenant_url || p.discovery?.tenant_url || '').replace(/\/+$/, '')
  if (!tenant) tenant = SOCIAL_DATA_PLANE[stage] || SOCIAL_DATA_PLANE.prod
  if (!/^https?:\/\//.test(tenant)) tenant = `https://${tenant}`
  const ws_host = new URL(tenant).host
  if (!ws_host) throw new OAuthError('cannot derive ws_host from tenant_url', { kind: 'auth', status: 401 })
  const jwt = p.tokens.id_token || p.tokens.access_token || ''
  if (!jwt) throw new OAuthError('token response has no id_token/access_token', { kind: 'auth', status: 401 })
  const claims = decodeJwt(p.tokens.id_token || '')
  const now = Math.floor(Date.now() / 1000)
  const expiresIn = Number(p.tokens.expires_in) || 0
  const usable_until = expiresIn ? now + expiresIn : (Number(claims.exp) || 0)
  let actor_arn = p.user_info?.user_arn || ''
  if (!actor_arn && typeof claims.sub === 'string' && claims.sub.startsWith('arn:')) actor_arn = claims.sub
  return {
    provider: 'social',
    stage,
    tenant_url: tenant,
    ws_host,
    jwt,
    actor_arn,
    aws_account_id: p.user_info?.aws_account_id || claims.aws_account_id || '',
    account_name: p.user_info?.account_name || '',
    email: p.user_info?.email || '',
    display_name: p.user_info?.display_name || '',
    region: p.discovery?.idc_region || 'us-east-1',
    usable_until,
    obtained_at: now,
    user_info: p.user_info || {},
    tokens: { ...p.tokens },
    client: {
      client_id: p.client_id || '',
      client_secret: p.client_secret || '',
      idc_region: p.discovery?.idc_region || '',
      issuer_url: p.discovery?.issuer_url || '',
    },
    discovery: { ...p.discovery },
  }
}

const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A Quick device id: the v4-style UUID the desktop writes to profiles/<id>/device_id. */
export function isDeviceId(v) {
  return typeof v === 'string' && DEVICE_ID_RE.test(v.trim())
}

/**
 * Device-id resolver for an OAuth account: the id lives on the account's
 * session record (`device_id`), generated once like the desktop does on first
 * launch and never rotated — a new id would look like a new device. The
 * session object is updated in place so a later refresh persists it too.
 */
export function oauthDeviceId(store, key) {
  return (s) => {
    if (isDeviceId(s?.device_id)) return s.device_id.trim()
    const rec = store.get(key)
    if (isDeviceId(rec?.device_id)) {
      if (s) s.device_id = rec.device_id.trim()
      return rec.device_id.trim()
    }
    // Decided under the store's lock: another process may have written one, or
    // newer tokens, since the read above.
    let id = randomUUID()
    if (rec) id = store.update(key, (cur) => (!cur || isDeviceId(cur.device_id) ? undefined : { ...cur, device_id: id }))?.device_id?.trim() ?? id
    if (s) s.device_id = id
    return id
  }
}

/** Deterministic account key so re-login refreshes the same magpie account. */
export function keyForSession(sess) {
  const who = sess?.email || sess?.actor_arn || sess?.user_info?.user_arn || sess?.tenant_url || ''
  return `oauth-${createHash('sha256').update(who || rand()).digest('hex').slice(0, 16)}`
}

/**
 * The identity magpie uses to keep accounts apart (accountId / metadata.email).
 * Only the email, or failing that the per-account session key, may become the
 * accountId: display names and AWS account ids are not unique per user, and
 * two accounts sharing one would be merged by magpie's settle().
 */
export function accountIdentity(sess, key) {
  const email = typeof sess?.email === 'string' && sess.email.includes('@') ? sess.email : ''
  const account = sess?.email || sess?.display_name || sess?.aws_account_id || ''
  return { accountId: email || key || '', metadata: { account, ...(email ? { email } : {}) } }
}

// ------------------------------------------------------- direct backend ----

/** createDirectBackend's load, persist and lock for one account of a session store. */
export function storedSession(store, key, log) {
  return {
    account: `${store.file}\0${key}`,
    restsFile: path.join(path.dirname(store.file), 'refused-sign-ins.json'),
    load: () => store.get(key),
    // A login or another process's refresh that landed meanwhile is newer than
    // ours and stays; an account removed meanwhile stays removed.
    persist: (fresh, spent) => store.update(key, (cur) => (!cur || cur.tokens?.refresh_token !== spent
      ? undefined
      : { ...fresh, device_id: isDeviceId(cur.device_id) ? cur.device_id : fresh.device_id })),
    withLock: (fn) => store.withRefreshLock(key, fn, log),
  }
}

// The token itself was refused, as opposed to the network or the service failing.
export const isRejected = (e) => e?.kind === 'auth' || e?.status === 401
  || (e?.status >= 400 && e?.status < 500 && /invalid_grant|InvalidGrant|invalid_client|InvalidClient|access_denied|AccessDenied|expired/i.test(String(e?.message ?? '')))

// The service's answer to a sign-in it no longer knows. It reads like a missing
// permission, but none of the accounts that got it was ever renewed again.
const NOT_AUTHORIZED = /not authorized to perform/i
const isUnauthorized = (e) => e?.status === 403 && NOT_AUTHORIZED.test(String(e?.message ?? ''))
/** The sign-in was refused, in either wording: another one is worth trying. */
export const isRefused = (e) => isRejected(e) || isUnauthorized(e)

// Refusals that no amount of waiting changes; only another credential can.
const PERMANENT = /invalid_grant|InvalidGrant|invalid_client|InvalidClient|expired_token|ExpiredToken/

// Shared by every backend of this process: usage() and the loader build a new
// one per call. Keyed by a hash, so no token is held as a key or logged. A new
// sign-in has another key, so no rest ever holds it back.
const rests = new Map()
// Tokens a store could not take, per account: { spent, sess, retryAt }.
const unsavedByAccount = new Map()
const restKey = (account, sess) => createHash('sha256')
  .update(`${account}\0${sess?.client?.client_id ?? ''}\0${sess?.tokens?.refresh_token ?? ''}`).digest('hex')

/**
 * How long a failed refresh is rested. A `hard` rest also holds when the access
 * token has run out. `rejections` and `throttles` count this token's refusals of
 * each kind, and each kind doubles only its own wait.
 */
function restAfter(error, before) {
  const rejected = isRefused(error)
  const hard = rejected || error?.status === 403 || error?.status === 429
  const rejections = (before?.rejections ?? 0) + (rejected ? 1 : 0)
  const throttles = (before?.throttles ?? 0) + (hard && !rejected ? 1 : 0)
  const doubled = (base, cap) => Math.min(base * 2 ** ((rejected ? rejections : throttles) - 1), cap)
  const ms = rejected && error?.status >= 400 && PERMANENT.test(String(error.message)) ? Infinity
    : isUnauthorized(error) ? doubled(30 * 60_000, 12 * 60 * 60_000)
    : rejected ? doubled(5 * 60_000, 60 * 60_000)
      : hard ? doubled(15_000, 5 * 60_000) : 15_000
  return { until: Date.now() + ms, error, hard, rejected, rejections, throttles }
}

// Refused sign-ins are also kept on disk. A restarted plugin that had to ask
// about each of thirty again held its first request up for a minute.
const FORGET_REST_MS = 30 * 24 * 60 * 60_000
const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0)

/** The rows of a rests file by key; whatever is broken or old is left out. */
function readRests(file) {
  let db
  try { db = JSON.parse(readFileSync(file, 'utf8')) } catch { /* none yet, or broken */ }
  const now = Date.now()
  return Object.fromEntries(Object.entries(db && typeof db === 'object' && !Array.isArray(db) ? db : {}).filter(([, row]) =>
    (row?.until === null || Number.isFinite(row?.until)) && typeof row.message === 'string' && row.at <= now && now - row.at < FORGET_REST_MS))
}

/** Put `rest` on disk under `key`, or take the row away when there is none. */
function writeRest(file, key, rest, tries = 20) {
  try {
    if (!rest && !readRests(file)[key]) return
    withFileLock(`${file}.lock`, () => {
      const db = readRests(file)
      if (rest) {
        const { until, error, rejections, throttles } = rest
        // JSON has no Infinity: null is a refusal that waiting does not change.
        db[key] = { at: Date.now(), until: Number.isFinite(until) ? until : null, status: error.status, kind: error.kind, message: error.message, rejections, throttles }
      } else delete db[key]
      writeFileSync(`${file}.tmp`, JSON.stringify(db), { mode: 0o600 })
      renameSync(`${file}.tmp`, file)
    }, { waitMs: 50 })
  } catch (e) {
    // This runs on the request path, so a held lock is not waited out here. Any
    // other failure costs one more question after a restart.
    if (e?.code === 'ELOCKED' && tries > 0) setTimeout(() => { if (rests.get(key) === rest) writeRest(file, key, rest, tries - 1) }, 50).unref?.()
  }
}

/** The rest of `key`: this process's own, or a later one that is on disk. */
function restOf(file, key) {
  const own = rests.get(key)
  if (!file || (own && Date.now() < own.until)) return own
  const row = readRests(file)[key]
  const until = row?.until === null ? Infinity : row?.until
  if (!row || until <= own?.until) return own
  const kept = {
    until, hard: true, rejected: true, rejections: count(row.rejections), throttles: count(row.throttles),
    error: new OAuthError(row.message, { status: row.status, kind: row.kind }),
  }
  rests.set(key, kept)
  return kept
}

/**
 * A session source with the same surface the chat path needs (Outpost-like):
 *   ensure() → self   session() → sncs-session-shaped object   outpostId() → device id
 * The chat WS accepts both token types we can produce (OIDC id_token JWT, or
 * the stored `aoa…` access token). It also accepts an empty outpostId, but
 * the desktop client always sends its profile's device id, so `deviceId(s)`
 * supplies a stable per-account one; without it outpostId() returns ''.
 *
 * `load()` returns the persisted session record (or null); `persist(sess)`
 * writes it back after a refresh so rotated tokens survive restarts; it may
 * return the record now stored. `withLock(fn)` keeps other processes from
 * refreshing the same account meanwhile (see storedSession). `restsFile` keeps
 * the refused sign-ins across restarts; without it they last for this process.
 */
export function createDirectBackend({ load, persist, deviceId, withLock = (fn) => fn(), account = '', restsFile, fetchImpl = fetch, log = () => {} }) {
  let cached = null
  let refreshing = null
  const pending = account ? unsavedByAccount : new Map() // tokens not saved yet
  const nowS = () => Math.floor(Date.now() / 1000)
  const usable = (s, margin = 120) => Boolean(s?.jwt && s.usable_until && s.usable_until - nowS() > margin)

  // What to refresh from: the store, unless it still holds the token we spent.
  const newest = async () => {
    const stored = await load({ fresh: true }) // a refresh needs what is on disk now
    const unsaved = pending.get(account)
    if (unsaved && (!stored || stored.tokens?.refresh_token === unsaved.spent)) return unsaved.sess
    pending.delete(account)
    return stored
  }
  // Until they are saved, a restart loses the login: the store still holds the
  // token that was spent. Tried on every request, at most every two seconds.
  const saveAgain = async () => {
    const u = pending.get(account)
    if (!u || refreshing || Date.now() < u.retryAt) return
    u.retryAt = Date.now() + 2000
    try {
      await persist?.(u.sess, u.spent)
      if (pending.get(account) === u) pending.delete(account)
      log('[oauth] refreshed token saved')
    } catch { /* still in memory; the next request tries again */ }
  }
  async function refreshOnce(from) {
    const spent = from.tokens?.refresh_token
    // The token the store still holds. After a save that failed it is the one
    // spent then, not the one in memory; the store refuses a save that names
    // another token as somebody else's login.
    const unsaved = pending.get(account)
    let held = unsaved && from === unsaved.sess ? unsaved.spent : spent
    const key = restKey(account, from)
    const rested = restOf(restsFile, key)
    if (rested && Date.now() < rested.until && (rested.hard || usable(from, 0))) throw rested.error
    // A copy: a refresh that fails halfway must not leave a mix behind.
    const fresh = { ...from, tokens: { ...from.tokens } }
    let kept
    const save = async () => {
      try {
        kept = await persist?.(fresh, held)
        held = fresh.tokens.refresh_token
        pending.delete(account)
      } catch (e) {
        pending.set(account, { spent: held, sess: fresh, retryAt: 0 })
        log(`[oauth] refreshed token could not be saved (${e?.code ?? e?.name ?? 'error'}); kept in memory`)
      }
    }
    let described
    await refreshSession(fresh, { fetchImpl, onTokens: async () => { described = JSON.stringify(fresh.user_info); await save() } })
    if (JSON.stringify(fresh.user_info) !== described) await save()
    rests.delete(key)
    if (restsFile) writeRest(restsFile, key)
    log('[oauth] token refreshed')
    return usable(kept) ? kept : fresh
  }
  const refresh = (s) => withLock(async () => {
    // Another process may have refreshed while this one waited.
    let from = (await newest()) ?? s
    if (usable(from)) return from
    for (let retried = false; ; retried = true) {
      try {
        return await refreshOnce(from)
      } catch (e) {
        const spent = from.tokens?.refresh_token
        const rejected = isRefused(e)
        const key = restKey(account, from)
        const before = rests.get(key)
        if (e !== before?.error) {
          const rest = restAfter(e, before)
          rests.set(key, rest)
          if (restsFile && rest.rejected) writeRest(restsFile, key, rest)
          log(`[oauth] refresh failed (${e?.kind ?? e?.name ?? 'error'}${e?.status ? ` ${e.status}` : ''})`)
        }
        const now = (await newest()) ?? from
        if (usable(now)) return now
        // Refused because someone else had already spent it: use the new one.
        if (rejected && !retried && now.tokens?.refresh_token && now.tokens.refresh_token !== spent) { from = now; continue }
        // The token in hand still works until it runs out.
        if (usable(from, 0)) return from
        throw e
      }
    }
  })
  const sncsShape = (s) => ({
    id_token: s.jwt,
    ws_host: s.ws_host,
    actor_arn: s.actor_arn || '',
    provider: s.provider || 'social',
    aws_account_id: s.aws_account_id || '',
    account_name: s.account_name || '',
    tenant_url: s.tenant_url || '',
    region: s.region || 'us-east-1',
    usable_until: s.usable_until || 0,
  })
  const backend = {
    direct: true,
    options: {},
    async ensure() {
      const s = await load()
      if (!s) throw new OAuthError('session missing — log in again', { status: 401, kind: 'auth' })
      cached = s
      return backend
    },
    async session() {
      await saveAgain()
      let s = cached || (await load())
      if (!s?.jwt) throw new OAuthError('session missing — log in again', { status: 401, kind: 'auth' })
      if (usable(s)) { cached = s; return sncsShape(s) }
      if (!s.tokens?.refresh_token) {
        // no refresh material: try the stored jwt; the server will 401 if dead
        if (s.jwt) { cached = s; return sncsShape(s) }
        throw new OAuthError('OAuth session expired and no refresh_token — log in again', { status: 401, kind: 'auth' })
      }
      refreshing ??= refresh(s).then((fresh) => { cached = fresh; return fresh }).finally(() => { refreshing = null })
      let fresh
      try { fresh = await refreshing } catch (e) {
        // A refused token answers 400 invalid_grant. To the caller that is an
        // account whose sign-in is gone, not a malformed request.
        if (isRejected(e) && e.kind !== 'auth') throw new OAuthError(e.message, { status: 401, kind: 'auth' })
        throw e
      }
      return sncsShape(fresh)
    },
    async outpostId() {
      if (!deviceId) return ''
      try {
        const id = await deviceId(cached || (await load()))
        return isDeviceId(id) ? id : ''
      } catch (e) {
        log(`[device] ${e?.message ?? e}`)
        return ''
      }
    },
    async status() {
      const s = cached || await Promise.resolve().then(load).catch(() => null)
      return { logged_in: Boolean(s?.jwt), user: s?.email || s?.display_name || '' }
    },
    async stop() {},
  }
  return backend
}
