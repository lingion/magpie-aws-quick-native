// A rotated refresh token is the only one the server still takes, so it has to
// reach the store (or stay in memory) whatever happens next.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore, createDirectBackend, storedSession } from '../lib/oauth.mjs'

const dirFor = () => mkdtempSync(join(tmpdir(), 'oauth-rotated-'))
const nowS = () => Math.floor(Date.now() / 1000)
const record = (rt, extra = {}) => ({ jwt: `jwt-of-${rt}`, usable_until: nowS() - 10, tokens: { refresh_token: rt }, tenant_url: '', ws_host: 'ws.example', ...extra })
const json = (status, body) => new Response(JSON.stringify(body), { status })

function issuer({ valid = 'rt-0', userInfo = async () => json(200, { email: 'a@example.com' }) } = {}) {
  let n = 0
  const o = { calls: [], valid }
  o.fetch = async (url, init) => {
    if (String(url).includes('user-info')) return userInfo()
    const { refreshToken } = JSON.parse(init.body)
    o.calls.push(refreshToken)
    if (refreshToken !== o.valid) return json(400, { error: 'invalid_grant' })
    o.valid = `rt-${++n}`
    return json(200, { accessToken: `at-${n}`, idToken: `id-${n}`, refreshToken: o.valid, expiresIn: 3600 })
  }
  return o
}

test('the rotated token is stored before the account description is fetched', async () => {
  const store = createSessionStore({ dir: dirFor() })
  store.set('a', record('rt-0', { tenant_url: 'https://t.example' }))
  let during
  const iss = issuer({ userInfo: async () => { during = store.get('a').tokens.refresh_token; return json(200, { email: 'a@example.com' }) } })
  await createDirectBackend({ ...storedSession(store, 'a', () => {}), fetchImpl: iss.fetch }).session()
  assert.equal(during, 'rt-1')
  assert.equal(store.get('a').tokens.refresh_token, 'rt-1')
  assert.equal(store.get('a').user_info.email, 'a@example.com')
})

test('a token one backend could not save is used by the next backend of that account', async () => {
  const store = createSessionStore({ dir: dirFor() })
  store.set('a', record('rt-0'))
  const iss = issuer()
  const opts = storedSession(store, 'a', () => {})
  const first = createDirectBackend({ ...opts, fetchImpl: iss.fetch, persist: () => { throw Object.assign(new Error('x'), { code: 'ENOSPC' }) } })
  await first.session()
  const got = await createDirectBackend({ ...opts, fetchImpl: iss.fetch }).session()
  assert.equal(got.id_token, 'id-1')
  assert.deepEqual(iss.calls, ['rt-0'])
  assert.equal(store.get('a').tokens.refresh_token, 'rt-1', 'and it is saved once the disk takes it')
})
