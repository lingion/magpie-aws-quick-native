// A refresh token the server refuses must not be posted on every request.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore, createDirectBackend, storedSession, keyForSession } from '../lib/oauth.mjs'
import { importAccountTexts } from '../lib/import.mjs'

const dirFor = () => mkdtempSync(join(tmpdir(), 'oauth-refused-'))
const nowS = () => Math.floor(Date.now() / 1000)
const record = (rt, left = -10, extra = {}) => ({ jwt: `jwt-of-${rt}`, usable_until: nowS() + left, tokens: { refresh_token: rt }, tenant_url: '', ws_host: 'ws.example', ...extra })
const json = (status, body) => new Response(JSON.stringify(body), { status })

// A token endpoint that always gives the same answer.
function refusing(status, body) {
  const o = { posts: 0 }
  o.fetch = async () => { o.posts++; return typeof body === 'string' ? new Response(body, { status }) : json(status, body) }
  return o
}
function host(rt, iss, left = -10) {
  const store = createSessionStore({ dir: dirFor() })
  store.set('a', record(rt, left))
  const make = () => createDirectBackend({ ...storedSession(store, 'a', () => {}), fetchImpl: iss.fetch })
  return { store, make, backend: make() }
}
async function atTime(fn) {
  const real = Date.now
  let at = real()
  Date.now = () => at
  try { return await fn((ms) => { at += ms }) } finally { Date.now = real }
}

test('a refresh refused with 403 is rested longer each time and reported as a lost sign-in', async () => {
  const iss = refusing(403, { error: 'access_denied' })
  const { backend } = host('rt-403', iss)
  await atTime(async (pass) => {
    for (let i = 0; i < 180; i++) {
      await assert.rejects(backend.session(), (e) => e.status === 401 && e.kind === 'auth')
      pass(20_000)
    }
  })
  assert.ok(iss.posts >= 2 && iss.posts <= 5, `${iss.posts} posts in one hour`)
})

test('a permanently refused token is never sent again until the stored one changes', async () => {
  const iss = refusing(400, { error: 'invalid_grant' })
  const { store, backend } = host('rt-gone', iss)
  await atTime(async (pass) => {
    for (let i = 0; i < 10; i++) { await assert.rejects(backend.session()); pass(24 * 3600_000) }
    assert.equal(iss.posts, 1)
    store.set('a', record('rt-gone-2'))
    await assert.rejects(backend.session())
  })
  assert.equal(iss.posts, 2)
})

test('a throttled or unexplained refusal is rested even after the access token ran out', async () => {
  for (const [status, body] of [[429, {}], [403, '<html>blocked</html>']]) {
    const iss = refusing(status, body)
    const { backend } = host(`rt-slow-${status}`, iss)
    await atTime(async (pass) => {
      await assert.rejects(backend.session(), (e) => e.status === status)
      pass(1000)
      await assert.rejects(backend.session(), (e) => e.status === status)
      assert.equal(iss.posts, 1)
      pass(60_000)
      await assert.rejects(backend.session())
    })
    assert.equal(iss.posts, 2)
  }
})

test('import repairs an account whose stored token is refused with 403', async () => {
  const dir = dirFor(); const s = createSessionStore({ dir })
  const email = 'someone@example.com'; const key = keyForSession({ email })
  s.set(key, record('rt-dead', -10, { email }))
  const sent = []
  const fetchImpl = async (url, init) => {
    if (String(url).includes('well-known')) return json(404, {})
    if (String(url).includes('user-info')) return json(200, { email })
    const t = JSON.parse(init.body).refreshToken; sent.push(t)
    return t === 'rt-fresh' ? json(200, { accessToken: 'at', refreshToken: 'rt-next', expiresIn: 3600 }) : json(403, { error: 'access_denied' })
  }
  const [r] = await importAccountTexts([JSON.stringify({ email, accessToken: 'a', refreshToken: 'rt-fresh', clientId: 'c', clientSecret: 'cs', issuerUrl: 'https://i.example', wsHost: 'ws.example' })], { dir, fetchImpl })
  assert.equal(r.type, 'success')
  assert.deepEqual(sent, ['rt-dead', 'rt-fresh'])
  assert.equal(s.get(key).tokens.refresh_token, 'rt-next')
})

test('the rest holds for every backend built for the same account', async () => {
  const iss = refusing(400, { error: 'invalid_grant' })
  const { make } = host('rt-shared', iss)
  for (let i = 0; i < 10; i++) await assert.rejects(make().session(), (e) => e.status === 401)
  assert.equal(iss.posts, 1)
})

test('one account\'s rest does not hold another account back', async () => {
  const iss = refusing(400, { error: 'invalid_grant' })
  await assert.rejects(host('rt-same', iss).backend.session())
  await assert.rejects(host('rt-same', iss).backend.session())
  assert.equal(iss.posts, 2)
})
