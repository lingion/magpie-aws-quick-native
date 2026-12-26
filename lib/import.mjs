// Bulk account import for magpie's own auth.import hook ("Import accounts
// from a file…"). Each picked text is one credential JSON — the camelCase
// exporter shape (email/accessToken/refreshToken/clientId/clientSecret/
// issuerUrl/wsHost/…), one of this plugin's own session records, a whole
// oauth-sessions.json dump ({accounts:{…}}), or a JSON array of any of
// these (the exporter's multi-account file). A row that wraps its sign-in in
// an apiKey — the exporter's own file keeps "apiKey": "oauth:<base64 JSON>"
// next to email/accountId — is unwrapped into the camelCase shape first, and
// a row holding nothing but that key is accepted on its own. A text that is
// an existing directory path imports every .json file inside it.
//
// Every record is checked with the vendor exactly as a sign-in is checked:
// a real OIDC refresh (refreshSession), which also rotates the refresh token
// and fills user_info. The refreshed session is persisted under upstream's
// own key (keyForSession) with a stable device id — re-import keeps the old
// one — and the success result handed to magpie carries the same fields
// upstream's saveOAuthSession returns, so the host saves plugin-auth.json
// itself and the account is usable without a restart.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  createSessionStore as createOAuthStore, defaultStoreDir, maskAccount, keyForSession, accountIdentity, refreshSession, isRejected, isDeviceId,
} from './oauth.mjs'

const str = (v) => (typeof v === 'string' ? v.trim() : '')

/**
 * The camelCase credential a row's `apiKey` holds, when it holds one: the
 * exporter packs its sign-in as "oauth:" + base64(JSON of the camelCase
 * fields) and leaves email/accountId/region beside it. Returns null for any
 * other key shape; a key that does not decode is an error, not a fallback —
 * the row carries no other tokens, so calling it unrecognized would hide why.
 */
function camelFromApiKey(d) {
  const raw = str(d.apiKey)
  if (!raw.startsWith('oauth:')) return null
  const body = raw.slice('oauth:'.length).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64').toString('utf8'))
  } catch (e) {
    throw new Error(`apiKey 无法解码为凭证 / apiKey is not base64 JSON: ${String(e?.message ?? e).slice(0, 120)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('apiKey 里不是凭证对象 / apiKey does not hold a credential object')
  }
  return parsed
}

/** One camelCase exporter JSON → the session record shape refreshSession expects. */
function fromCamel(d) {
  // The exporter's own row: the sign-in is in apiKey, the labels beside it are
  // what the account is shown as — kept only where the packed copy lacks them.
  const packed = camelFromApiKey(d)
  if (packed) {
    d = {
      ...packed,
      email: str(packed.email) || str(d.email),
      accountId: str(packed.accountId) || str(d.accountId),
      region: str(packed.region) || str(d.region),
    }
  }
  const email = str(d.email)
  const access = str(d.accessToken)
  const refresh = str(d.refreshToken)
  const wsHost = str(d.wsHost)
  const clientId = str(d.clientId)
  const clientSecret = str(d.clientSecret)
  const issuer = str(d.issuerUrl).replace(/\/+$/, '')
  if (!email || !email.includes('@')) throw new Error('缺少 email 字段 / missing email')
  if (!access || !refresh) throw new Error('缺少 accessToken 或 refreshToken / missing accessToken or refreshToken')
  if (!wsHost) throw new Error('缺少 wsHost 字段 / missing wsHost')
  if (!clientId || !clientSecret || !issuer) throw new Error('缺少 clientId/clientSecret/issuerUrl，无法续期 / missing clientId, clientSecret or issuerUrl')
  const region = str(d.region) || 'us-east-1'
  const tenant = `https://${wsHost}`
  const expiresAtMs = Number(d.expiresAtMs) || Date.parse(str(d.expiresAt)) || 0
  return {
    provider: 'social',
    stage: 'prod',
    tenant_url: tenant,
    ws_host: wsHost,
    jwt: access,
    actor_arn: '',
    aws_account_id: str(d.accountId),
    account_name: str(d.accountId),
    email,
    display_name: '',
    region,
    usable_until: expiresAtMs ? Math.floor(expiresAtMs / 1000) : 0,
    obtained_at: Math.floor(Date.parse(str(d.authorizedAt)) / 1000) || Math.floor(Date.now() / 1000),
    user_info: { email, aws_account_id: str(d.accountId) },
    tokens: { access_token: access, refresh_token: refresh, id_token: '', expires_in: Number(d.expiresIn) || 0 },
    client: { client_id: clientId, client_secret: clientSecret, idc_region: region, issuer_url: issuer },
    discovery: {
      issuer_url: issuer,
      tenant_url: tenant,
      account: str(d.accountId),
      idc_instance_id: issuer.split('/').filter(Boolean).pop() || '',
      idc_region: region,
    },
  }
}

/** One stored session record (this plugin's / upstream's own shape), normalized. */
function fromSession(d) {
  const email = str(d.email) || str(d.user_info?.email)
  const access = str(d.tokens?.access_token) || str(d.jwt)
  const refresh = str(d.tokens?.refresh_token)
  const wsHost = str(d.ws_host) || str(d.tenant_url).replace(/^https?:\/\//, '').replace(/\/+$/, '')
  if (!email || !email.includes('@')) throw new Error('缺少 email 字段 / missing email')
  if (!access || !refresh) throw new Error('缺少 access_token 或 refresh_token / missing access_token or refresh_token')
  if (!wsHost) throw new Error('缺少 ws_host/tenant_url / missing ws_host or tenant_url')
  if (!str(d.client?.client_id) || !str(d.client?.client_secret) || !str(d.client?.issuer_url)) {
    throw new Error('缺少 client.client_id/client_secret/issuer_url，无法续期 / missing client credentials')
  }
  const tenant = `https://${wsHost}`
  return {
    provider: str(d.provider) || 'social',
    stage: str(d.stage) || 'prod',
    tenant_url: tenant,
    ws_host: wsHost,
    jwt: access,
    actor_arn: str(d.actor_arn),
    aws_account_id: str(d.aws_account_id),
    account_name: str(d.account_name),
    email,
    display_name: str(d.display_name),
    region: str(d.region) || 'us-east-1',
    usable_until: Number(d.usable_until) || 0,
    obtained_at: Number(d.obtained_at) || Math.floor(Date.now() / 1000),
    user_info: d.user_info && typeof d.user_info === 'object' ? d.user_info : { email },
    tokens: {
      access_token: access,
      refresh_token: refresh,
      id_token: str(d.tokens?.id_token),
      expires_in: Number(d.tokens?.expires_in) || 0,
    },
    client: {
      client_id: str(d.client.client_id),
      client_secret: str(d.client.client_secret),
      idc_region: str(d.client.idc_region) || str(d.region) || 'us-east-1',
      issuer_url: str(d.client.issuer_url),
    },
    discovery: d.discovery && typeof d.discovery === 'object' ? d.discovery : {},
    ...(isDeviceId(d.device_id) ? { device_id: d.device_id.trim() } : {}),
  }
}

/** One parsed JSON value → the session records it holds (a dump holds many). */
export function recordsFromJson(value) {
  if (typeof value === 'string') {
    // A bare exporter key, one per line in a hand-kept file.
    if (str(value).startsWith('oauth:')) return [fromCamel({ apiKey: value })]
    throw new Error('不是 JSON 对象 / not a JSON object')
  }
  if (!value || typeof value !== 'object') throw new Error('不是 JSON 对象 / not a JSON object')
  if (value.accounts && typeof value.accounts === 'object') {
    const records = Object.values(value.accounts).filter((v) => v && typeof v === 'object')
    if (!records.length) throw new Error('accounts 为空 / empty accounts map')
    return records.map(fromSession)
  }
  if (value.tokens && typeof value.tokens === 'object') return [fromSession(value)]
  if (typeof value.accessToken === 'string' || typeof value.refreshToken === 'string' || str(value.apiKey).startsWith('oauth:')) return [fromCamel(value)]
  throw new Error('无法识别的凭证格式：需要 accessToken/refreshToken、oauth: 开头的 apiKey 或 tokens 会话记录 / unrecognized credential shape (accessToken/refreshToken, an apiKey starting with "oauth:", or a tokens session record)')
}

/** Texts magpie hands the hook: JSON contents, or a directory path to scan. */
export function expandTexts(texts) {
  const out = []
  for (const t of Array.isArray(texts) ? texts : [texts]) {
    const text = typeof t === 'string' ? t.trim() : ''
    if (!text) continue
    if (!text.startsWith('{') && !text.startsWith('[')) {
      let st = null
      try { st = statSync(text) } catch {}
      if (st?.isDirectory()) {
        for (const name of readdirSync(text).sort()) {
          if (!name.toLowerCase().endsWith('.json')) continue
          const file = path.join(text, name)
          try {
            if (statSync(file).isFile()) out.push(readFileSync(file, 'utf8'))
          } catch (e) {
            out.push(JSON.stringify({ __readError: `${name}: ${String(e?.message ?? e)}` }))
          }
        }
        continue
      }
      if (st?.isFile()) { out.push(readFileSync(text, 'utf8')); continue }
    }
    out.push(text)
  }
  return out
}

/** A refreshed credential that no account record may take. Returns the file name, '' when it cannot be written. */
function keepAside(dir, sess) {
  const name = `unmatched-import-${createHash('sha256').update(sess.tokens.refresh_token).digest('hex').slice(0, 16)}.json`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, name), JSON.stringify(sess, null, 2) + '\n', { mode: 0o600 })
    return name
  } catch {
    return ''
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length) {
      const idx = i++
      out[idx] = await fn(items[idx], idx)
    }
  }))
  return out
}

/**
 * The auth.import implementation. Returns one magpie sign-in result per
 * credential record; a bad file never sinks the others.
 */
export async function importAccountTexts(texts, { dir, fetchImpl = fetch, signal, concurrency = 4, log = () => {} } = {}) {
  const store = createOAuthStore({ dir })
  const jobs = []
  for (const text of expandTexts(texts)) {
    let value
    const trimmed = text.trim()
    try {
      value = trimmed.startsWith('oauth:') ? { apiKey: trimmed } : JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch (e) {
      jobs.push({ error: `JSON 解析失败 / invalid JSON: ${String(e?.message ?? e).slice(0, 160)}` })
      continue
    }
    if (value && typeof value === 'object' && typeof value.__readError === 'string') {
      jobs.push({ error: value.__readError })
      continue
    }
    // A top-level array is the exporter's multi-account file: each element is
    // one credential of any accepted shape, and a bad element fails alone.
    if (Array.isArray(value) && !value.length) {
      jobs.push({ error: 'JSON 数组为空 / empty JSON array' })
      continue
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      try {
        if (Array.isArray(item)) throw new Error('不支持嵌套数组 / nested arrays are not supported')
        for (const sess of recordsFromJson(item)) jobs.push({ sess })
      } catch (e) {
        jobs.push({ error: String(e?.message ?? e).slice(0, 220), email: str(item?.email) })
      }
    }
  }
  const results = await mapLimit(jobs, concurrency, async (job) => {
    if (signal?.aborted) return { type: 'failed', error: '导入已取消 / import cancelled' }
    if (job.error) return { type: 'failed', error: job.error, ...(job.email ? { accountId: job.email } : {}) }
    const sess = job.sess
    try {
      let key = keyForSession(sess)
      // A running host may be refreshing this account: both would spend the
      // same stored token.
      return await store.withRefreshLock(key, async () => {
        // A store that cannot be read fails here, before a token is spent.
        store.update(key, () => undefined)
        let prev = store.get(key)
        // Re-import of a known account: the stored refresh token is newer than
        // any export (each refresh rotates it; the file's may already be spent).
        const own = str(sess.tokens.refresh_token)
        const kept = str(prev?.tokens?.refresh_token)
        if (kept) sess.tokens.refresh_token = kept
        // A known account takes its rotated token at once: the old one is dead
        // as of the answer, whatever happens next.
        const onTokens = () => {
          if (!kept) return
          try {
            store.update(key, (cur) => (cur?.tokens?.refresh_token === kept
              ? { ...cur, tokens: { ...sess.tokens }, jwt: sess.jwt, usable_until: sess.usable_until }
              : undefined))
          } catch { /* the save below reports it */ }
        }
        try {
          await refreshSession(sess, { fetchImpl, onTokens })
        } catch (e) {
          // The stored one is dead: importing a fresh credential is how the
          // user repairs such an account.
          if (!(isRejected(e) && kept && own && own !== kept)) throw e
          log('[import] the stored refresh token was refused; using the one in the file')
          sess.tokens.refresh_token = own
          await refreshSession(sess, { fetchImpl })
        }
        const infoEmail = str(sess.user_info?.email)
        // The identity is the key itself (keyForSession hashes the email), so
        // user-info is cross-checked against the key, not the parsed field —
        // a refresh token that turns out to belong to another account fails.
        if (infoEmail && keyForSession({ email: infoEmail }) !== key) {
          if (infoEmail.toLowerCase() !== sess.email.toLowerCase()) {
            const file = keepAside(dir || defaultStoreDir(), { ...sess, email: infoEmail })
            throw new Error(`账号邮箱与凭证不符：凭证写 ${sess.email}，服务端返回 ${infoEmail} / vendor email mismatch${file ? `；换发的新凭证已另存为 ${file}` : ''}`)
          }
          // Only the letter case differs: file it as a sign-in would.
          if (!prev) {
            sess.email = infoEmail
            key = keyForSession(sess)
            prev = store.get(key)
          }
        }
        if (!sess.email) sess.email = infoEmail
        sess.device_id = isDeviceId(prev?.device_id) ? prev.device_id.trim()
          : isDeviceId(sess.device_id) ? sess.device_id.trim() : randomUUID()
        store.set(key, sess)
        const id = accountIdentity(sess, key)
        log(`[import] ${maskAccount(sess.email)} ready (${prev ? 'updated' : 'added'})`)
        return { type: 'success', key, ...(id.accountId ? { accountId: id.accountId } : {}), metadata: { mode: 'oauth', ...id.metadata } }
      }, log)
    } catch (e) {
      return { type: 'failed', error: String(e?.message ?? e).slice(0, 300), accountId: sess.email || undefined }
    }
  })
  return results
}