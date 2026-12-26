// Bulk account import through magpie's own auth.import hook: the user picks
// one or more credential JSON files ("Import accounts from a file…"), the
// plugin parses each, checks it with the vendor exactly as a sign-in is
// checked (real OIDC refresh), persists the session under the same key
// upstream's saveOAuthSession uses, and hands magpie one success result per
// account — the host then saves plugin-auth.json itself, no restart.
// Accepted shapes: the camelCase exporter JSON (email/accessToken/
// refreshToken/clientId/clientSecret/issuerUrl/wsHost/…) and this plugin's
// own oauth-sessions.json records (single record or {accounts:{…}} dump).
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AwsQuickNativePlugin } from '../index.mjs'
import { createSessionStore as createOAuthStore, keyForSession, isDeviceId } from '../lib/oauth.mjs'

function camelRecord(email, over = {}) {
  return {
    email,
    region: 'us-east-1',
    createdAt: '',
    accessToken: `aoa-test-${email}`,
    refreshToken: `rt-test-${email}`,
    tokenType: 'Bearer',
    expiresIn: 3600,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    expiresAtMs: Date.now() + 3600_000,
    clientId: `cid-${email}`,
    clientSecret: `secret-${email}`,
    issuerUrl: 'https://identitycenter.amazonaws.com/ssoins-test0001',
    wsHost: `qbs-celltest.dp.appintegrations.us-east-1.prod.example.dev`,
    accountId: '123456789012',
    authorizedAt: new Date().toISOString(),
    chatAgentId: '',
    ...over,
  }
}

// The vendor endpoints refreshSession talks to, faked at the fetch boundary
// only — parsing, session building, key derivation and persistence are real.
function fakeVendorFetch({ failRefreshFor = new Set(), infoEmail = null } = {}) {
  const calls = { discovery: 0, refresh: [], userInfo: [] }
  const json = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) })
  return {
    calls,
    fetchImpl: async (url, init = {}) => {
      const u = String(url)
      if (u.includes('/.well-known/openid-configuration')) {
        calls.discovery++
        return json({ token_endpoint: 'https://oidc.us-east-1.amazonaws.com/token' })
      }
      if (u.includes('/token')) {
        const body = JSON.parse(init.body)
        calls.refresh.push(body)
        if (failRefreshFor.has(body.refreshToken)) return json({ error: 'invalid_grant' }, 400)
        return json({
          accessToken: `aoa-fresh-${body.refreshToken}`,
          refreshToken: `rotated-${body.refreshToken}`,
          expiresIn: 3600,
        })
      }
      if (u.includes('/integration/quick-work/user-info')) {
        calls.userInfo.push(u)
        // the fake vendor resolves the account from the (possibly rotated)
        // refresh-token lineage: everything after the last rt-test- marker
        const rt = String(init.headers?.Authorization || '').split('rt-test-').pop()
        return json({
          email: infoEmail ?? rt,
          userName: infoEmail ?? rt,
          displayName: 'Test User',
          userArn: 'arn:aws:quicksight:us-east-1:123456789012:user/default/test',
          role: 'EXPLORER',
          awsAccountId: '123456789012',
        })
      }
      throw new Error(`unexpected fetch: ${u}`)
    },
  }
}

async function hooksWith(dir, vendor) {
  return AwsQuickNativePlugin({}, { sessionDir: dir, fetchImpl: vendor.fetchImpl, log: () => {} })
}

test('auth.import takes an array of credential JSON texts and registers every account', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    assert.equal(typeof hooks.auth.import, 'function', 'the plugin exposes magpie\'s auth.import hook')
    assert.ok(hooks.auth.importFrom, 'the picker description is declared')
    const a = camelRecord('alpha@example.com')
    const b = camelRecord('beta@example.com')
    const results = await hooks.auth.import([JSON.stringify(a), JSON.stringify(b)], {})
    assert.equal(results.length, 2)
    const store = createOAuthStore({ dir })
    for (const [i, rec] of [a, b].entries()) {
      const r = results[i]
      assert.equal(r.type, 'success')
      assert.equal(r.accountId, rec.email)
      assert.equal(r.metadata.mode, 'oauth')
      assert.equal(r.metadata.email, rec.email)
      const sess = store.get(r.key)
      assert.ok(sess, 'the session was persisted for the host to load')
      assert.equal(r.key, keyForSession(sess), 'the key follows upstream keyForSession')
      assert.ok(isDeviceId(sess.device_id), 'a stable device id was assigned')
      assert.equal(sess.tokens.refresh_token, `rotated-rt-test-${rec.email}`, 'the rotated refresh token was persisted, not the spent one')
      assert.equal(sess.jwt, `aoa-fresh-rt-test-${rec.email}`)
      assert.ok(sess.usable_until > Math.floor(Date.now() / 1000) + 3000, 'expiry comes from the fresh token')
      assert.equal(sess.ws_host, rec.wsHost)
      assert.equal(sess.client.client_id, rec.clientId)
      assert.equal(sess.client.issuer_url, rec.issuerUrl)
      assert.equal(sess.discovery.idc_instance_id, 'ssoins-test0001')
      assert.equal(sess.user_info.role, 'EXPLORER', 'user-info was fetched with the fresh token')
    }
    assert.equal(vendor.calls.refresh.length, 2, 'each account was checked with the vendor exactly once')
    assert.notEqual(results[0].key, results[1].key)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a single text holding one JSON object is accepted (magpie may pass one file)', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    const results = await hooks.auth.import([JSON.stringify(camelRecord('solo@example.com'))], {})
    assert.equal(results.length, 1)
    assert.equal(results[0].type, 'success')
    assert.equal(results[0].accountId, 'solo@example.com')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an oauth-sessions.json dump ({accounts:{…}}) imports every record it holds', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    const mk = (email) => ({
      provider: 'social', stage: 'prod',
      tenant_url: 'https://qbs-celltest.dp.appintegrations.us-east-1.prod.example.dev',
      ws_host: 'qbs-celltest.dp.appintegrations.us-east-1.prod.example.dev',
      jwt: `aoa-test-${email}`, actor_arn: '', aws_account_id: '123456789012',
      email, region: 'us-east-1', usable_until: Math.floor(Date.now() / 1000) + 3600,
      tokens: { access_token: `aoa-test-${email}`, refresh_token: `rt-test-${email}`, id_token: '', expires_in: 3600 },
      client: { client_id: `cid-${email}`, client_secret: `secret-${email}`, idc_region: 'us-east-1', issuer_url: 'https://identitycenter.amazonaws.com/ssoins-test0001' },
    })
    const dump = { accounts: { 'oauth-aaaaaaaaaaaaaaaa': mk('one@example.com'), 'oauth-bbbbbbbbbbbbbbbb': mk('two@example.com') } }
    const results = await hooks.auth.import([JSON.stringify(dump)], {})
    assert.equal(results.length, 2)
    assert.deepEqual(results.map((r) => r.type), ['success', 'success'])
    assert.deepEqual(new Set(results.map((r) => r.accountId)), new Set(['one@example.com', 'two@example.com']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a file holding a JSON array of camelCase records imports every account in it', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    // the exporter's multi-account file: a top-level array, access tokens long expired
    const old = { expiresAt: new Date(Date.now() - 86_400_000).toISOString(), expiresAtMs: Date.now() - 86_400_000, urlapi: 'https://example.dev/api' }
    const list = ['a1@example.com', 'a2@example.com', 'a3@example.com'].map((e) => camelRecord(e, old))
    const results = await hooks.auth.import([JSON.stringify(list, null, 2)], {})
    assert.equal(results.length, 3)
    assert.deepEqual(results.map((r) => r.type), ['success', 'success', 'success'])
    assert.deepEqual(results.map((r) => r.accountId), ['a1@example.com', 'a2@example.com', 'a3@example.com'])
    assert.equal(createOAuthStore({ dir }).list().length, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('one bad record inside an array fails alone; an empty array is reported', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    const list = [camelRecord('ok1@example.com'), camelRecord('broken@example.com', { wsHost: '' }), 42, camelRecord('ok2@example.com')]
    const results = await hooks.auth.import([JSON.stringify(list), '[]'], {})
    assert.equal(results.length, 5)
    assert.deepEqual(results.map((r) => r.type), ['success', 'failed', 'failed', 'success', 'failed'])
    assert.equal(results[1].accountId, 'broken@example.com')
    assert.match(results[1].error, /wsHost/)
    assert.match(results[4].error, /空|empty/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('one broken file fails alone: bad JSON, missing fields and a vendor refusal keep their own rows', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch({ failRefreshFor: new Set(['rt-test-dead@example.com']) })
  try {
    const hooks = await hooksWith(dir, vendor)
    const good = camelRecord('good@example.com')
    const dead = camelRecord('dead@example.com')
    const noTokens = camelRecord('empty@example.com', { accessToken: '', refreshToken: '' })
    const results = await hooks.auth.import([
      'this is not json',
      JSON.stringify(noTokens),
      JSON.stringify(dead),
      JSON.stringify(good),
    ], {})
    assert.equal(results.length, 4)
    assert.equal(results[0].type, 'failed')
    assert.equal(results[1].type, 'failed')
    assert.equal(results[2].type, 'failed')
    assert.match(results[2].error, /400|invalid_grant/)
    assert.equal(results[3].type, 'success')
    assert.equal(results[3].accountId, 'good@example.com')
    const store = createOAuthStore({ dir })
    assert.deepEqual(store.list(), [results[3].key], 'only the good account was persisted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('re-importing an existing account keeps its device id and lands on the same key', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    const rec = camelRecord('again@example.com')
    const first = await hooks.auth.import([JSON.stringify(rec)], {})
    const store = createOAuthStore({ dir })
    const before = store.get(first[0].key)
    const second = await hooks.auth.import([JSON.stringify(rec)], {})
    assert.equal(second[0].type, 'success')
    assert.equal(second[0].key, first[0].key, 'the same account resolves to the same magpie key')
    const after = store.get(first[0].key)
    assert.equal(after.device_id, before.device_id, 'the device id survives re-import')
    assert.equal(after.tokens.refresh_token, 'rotated-rotated-rt-test-again@example.com', 'the newest rotated token is kept')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a folder path in the text imports every .json file inside it', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const folder = mkdtempSync(path.join(tmpdir(), 'awsq-import-src-'))
  const vendor = fakeVendorFetch()
  try {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(path.join(folder, 'x@example.com.json'), JSON.stringify(camelRecord('x@example.com')))
    writeFileSync(path.join(folder, 'y@example.com.json'), JSON.stringify(camelRecord('y@example.com')))
    writeFileSync(path.join(folder, 'notes.txt'), 'ignore me')
    const hooks = await hooksWith(dir, vendor)
    const results = await hooks.auth.import([folder], {})
    assert.equal(results.length, 2, 'both JSON files were taken, the txt ignored')
    assert.deepEqual(new Set(results.map((r) => r.accountId)), new Set(['x@example.com', 'y@example.com']))
    assert.ok(results.every((r) => r.type === 'success'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a vendor user-info email that contradicts the file fails that account instead of mislabeling it', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch({ infoEmail: 'someone-else@example.com' })
  try {
    const hooks = await hooksWith(dir, vendor)
    const results = await hooks.auth.import([JSON.stringify(camelRecord('claimed@example.com'))], {})
    assert.equal(results[0].type, 'failed')
    assert.match(results[0].error, /someone-else@example\.com/)
    assert.deepEqual(createOAuthStore({ dir }).list(), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('importing a fresh credential repairs an account whose stored token is refused', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const refused = new Set()
  const vendor = fakeVendorFetch({ failRefreshFor: refused })
  try {
    const hooks = await hooksWith(dir, vendor)
    const first = await hooks.auth.import([JSON.stringify(camelRecord('dead@example.com'))], {})
    const store = createOAuthStore({ dir })
    const before = store.get(first[0].key)
    refused.add(before.tokens.refresh_token)
    const rt = 'new-rt-test-dead@example.com'
    const second = await hooks.auth.import([JSON.stringify(camelRecord('dead@example.com', { refreshToken: rt }))], {})
    assert.equal(second[0].type, 'success', second[0].error)
    assert.equal(store.get(first[0].key).tokens.refresh_token, `rotated-${rt}`)
    assert.equal(store.get(first[0].key).device_id, before.device_id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('an import spends no token when the account store cannot be read', { timeout: 30_000, skip: process.getuid?.() === 0 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  const store = createOAuthStore({ dir })
  store.set('kept', { jwt: 'j', tokens: { refresh_token: 'r' } })
  chmodSync(store.file, 0)
  try {
    const hooks = await hooksWith(dir, vendor)
    const res = await hooks.auth.import([JSON.stringify(camelRecord('new@example.com'))], {})
    assert.equal(res[0].type, 'failed')
    assert.deepEqual(vendor.calls.refresh, [])
    chmodSync(store.file, 0o600)
    assert.deepEqual(store.list(), ['kept'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The exporter's own file does not spread the camelCase fields out: each row
// is {accountId, apiKey: "oauth:" + base64(JSON of them), email, password,
// provider, region, status, workspaceUrl}. The sign-in is in the key alone.
function apiKeyRow(email, over = {}) {
  const { email: _drop, ...rest } = camelRecord(email)
  return {
    accountId: '123456789012',
    apiKey: `oauth:${Buffer.from(JSON.stringify({ ...rest, email }), 'utf8').toString('base64')}`,
    email,
    password: 'not-a-token',
    provider: 'QuickSight',
    region: 'us-east-1',
    status: 'success',
    workspaceUrl: 'https://quick.aws.com/sn/account/123456789012/start',
    ...over,
  }
}

test('an exporter array whose rows carry the sign-in in apiKey imports every account', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    const list = ['k1@example.com', 'k2@example.com', 'k3@example.com'].map((e) => apiKeyRow(e))
    const results = await hooks.auth.import([JSON.stringify(list, null, 2)], {})
    assert.deepEqual(results.map((r) => r.type), ['success', 'success', 'success'], results.map((r) => r.error).join(' | '))
    assert.deepEqual(results.map((r) => r.accountId), ['k1@example.com', 'k2@example.com', 'k3@example.com'])
    const store = createOAuthStore({ dir })
    const sess = store.get(results[0].key)
    assert.equal(sess.email, 'k1@example.com')
    assert.equal(sess.tokens.refresh_token, 'rotated-rt-test-k1@example.com', 'the packed refresh token was used and rotated')
    assert.equal(sess.ws_host, 'qbs-celltest.dp.appintegrations.us-east-1.prod.example.dev')
    assert.equal(sess.client.client_id, 'cid-k1@example.com')
    assert.equal(sess.aws_account_id, '123456789012', 'the label beside the key fills what it lacks')
    assert.equal(store.list().length, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a bare oauth: key on its own, with no JSON around it, is one account', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    const key = apiKeyRow('bare@example.com').apiKey
    const results = await hooks.auth.import([key], {})
    assert.equal(results.length, 1)
    assert.equal(results[0].type, 'success', results[0].error)
    assert.equal(results[0].accountId, 'bare@example.com')
    const list = await hooks.auth.import([JSON.stringify([key, key.replace(/^oauth:/, '')])], {})
    assert.equal(list[0].type, 'success', 'an oauth: key inside a JSON array is taken too')
    assert.equal(list[1].type, 'failed', 'a key without the prefix is not guessed at')
    assert.match(list[1].error, /JSON 对象|not a JSON object/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an apiKey that does not decode says so instead of reading as an unknown shape', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-import-test-'))
  const vendor = fakeVendorFetch()
  try {
    const hooks = await hooksWith(dir, vendor)
    const row = apiKeyRow('broken@example.com', { apiKey: 'oauth:!!!not-base64!!!' })
    const results = await hooks.auth.import([JSON.stringify(row)], {})
    assert.equal(results[0].type, 'failed')
    assert.match(results[0].error, /apiKey/)
    assert.equal(results[0].accountId, 'broken@example.com')
    assert.deepEqual(vendor.calls.refresh, [], 'no token was spent on a row that never parsed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
