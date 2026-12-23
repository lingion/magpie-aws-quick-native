// A refresh token is spent once, and several plugin processes share the file
// it lives in. Each backend below stands for one process: its own store object
// and its own memory over the same directory.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, statSync, utimesSync, existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as oauth from '../lib/oauth.mjs'
const { createSessionStore, createDirectBackend, storedSession } = oauth

const dirFor = () => mkdtempSync(join(tmpdir(), 'oauth-lock-'))
const nowS = () => Math.floor(Date.now() / 1000)
const record = (rt, left = -10, extra = {}) => ({ jwt: `jwt-of-${rt}`, usable_until: nowS() + left, tokens: { refresh_token: rt }, tenant_url: '', ws_host: 'ws.example', ...extra })
const json = (status, body) => new Response(JSON.stringify(body), { status })

// An OIDC token endpoint that accepts each refresh token once.
function issuer({ delay = 20, valid = 'rt-0' } = {}) {
  let n = 0
  const o = { calls: [], valid, reply: null }
  o.fetch = async (url, init) => {
    const { refreshToken } = JSON.parse(init.body)
    o.calls.push(refreshToken)
    await new Promise((r) => { setTimeout(r, delay) })
    if (o.reply) return o.reply()
    if (refreshToken !== o.valid) return json(400, { error: 'invalid_grant' })
    o.valid = `rt-${++n}`
    return json(200, { accessToken: `at-${n}`, idToken: `id-${n}`, refreshToken: o.valid, expiresIn: 3600 })
  }
  return o
}
function host(dir, key, iss, storeOpts = {}) {
  const store = createSessionStore({ dir, ...storeOpts })
  const logs = []
  const log = (l) => logs.push(l)
  return { store, logs, backend: createDirectBackend({ ...storedSession(store, key, log), fetchImpl: iss.fetch, log }) }
}

test('two processes refreshing one account spend the token once', async () => {
  const dir = dirFor(); const iss = issuer()
  createSessionStore({ dir }).set('a', record('rt-0', -10, { device_id: 'keep' }))
  const [x, y] = [host(dir, 'a', iss), host(dir, 'a', iss)]
  const got = await Promise.all([x.backend.session(), y.backend.session()])
  assert.deepEqual(iss.calls, ['rt-0'])
  assert.deepEqual(got.map((s) => s.id_token), ['id-1', 'id-1'])
  assert.equal(x.store.get('a').tokens.refresh_token, 'rt-1')
  assert.deepEqual(readdirSync(dir), ['oauth-sessions.json'], 'no lock or temp file is left')
  assert.equal(statSync(x.store.file).mode & 0o777, 0o600)
})

test('a process that still remembers a spent token reads the new one', async () => {
  const dir = dirFor(); const iss = issuer()
  createSessionStore({ dir }).set('a', record('rt-0', 121))
  const x = host(dir, 'a', iss)
  await x.backend.session()
  x.store.set('a', record('rt-9', 3600))
  const real = Date.now
  Date.now = () => real() + 10_000
  try { assert.equal((await x.backend.session()).id_token, 'jwt-of-rt-9') } finally { Date.now = real }
  assert.deepEqual(iss.calls, [])
})

test('refreshes of two accounts at once keep both new tokens', async () => {
  const dir = dirFor(); const s = createSessionStore({ dir })
  s.set('a', record('rt-0')); s.set('b', record('rt-0'))
  await Promise.all([host(dir, 'a', issuer()).backend.session(), host(dir, 'b', issuer()).backend.session()])
  assert.equal(s.get('a').tokens.refresh_token, 'rt-1')
  assert.equal(s.get('b').tokens.refresh_token, 'rt-1')
})

test('a login that lands during a refresh is not overwritten, a removed account not revived', async () => {
  for (const [act, check] of [
    [(s) => s.set('a', record('rt-login', 3600)), (s, got) => { assert.equal(s.get('a').tokens.refresh_token, 'rt-login'); assert.equal(got.id_token, 'jwt-of-rt-login') }],
    [(s) => s.remove('a'), (s) => assert.equal(s.get('a'), undefined)],
  ]) {
    const dir = dirFor(); const iss = issuer({ delay: 60 })
    const x = host(dir, 'a', iss)
    x.store.set('a', record('rt-0'))
    const p = x.backend.session()
    while (!iss.calls.length) await new Promise((r) => { setTimeout(r, 2) })
    act(x.store)
    check(x.store, await p)
  }
})

test('a refused token is retried only when the store holds another one', async () => {
  const dir = dirFor(); const iss = issuer({ valid: 'rt-new', delay: 40 })
  const x = host(dir, 'a', iss)
  x.store.set('a', record('rt-old'))
  const p = x.backend.session()
  while (!iss.calls.length) await new Promise((r) => { setTimeout(r, 2) })
  x.store.set('a', record('rt-new'))
  assert.equal((await p).id_token, 'id-1')
  assert.deepEqual(iss.calls, ['rt-old', 'rt-new'])
})

test('a refused token is not sent again until it changes', async () => {
  const dir = dirFor(); const iss = issuer({ valid: 'none' })
  const x = host(dir, 'a', iss)
  x.store.set('a', record('rt-0'))
  await assert.rejects(x.backend.session(), /400/)
  await assert.rejects(x.backend.session(), /400/)
  assert.deepEqual(iss.calls, ['rt-0'])
  iss.valid = 'rt-5'
  x.store.set('a', record('rt-5'))
  assert.equal((await x.backend.session()).id_token, 'id-1')
  assert.ok(!x.logs.join().includes('rt-0') && !x.logs.join().includes('invalid_grant'), 'the log names no token and no reply text')
})

test('a failed refresh keeps the token that still works, and an expired one tries every time', async () => {
  const dir = dirFor(); const iss = issuer()
  iss.reply = () => json(503, {})
  const x = host(dir, 'a', iss)
  x.store.set('a', record('rt-0', 60))
  assert.equal((await x.backend.session()).id_token, 'jwt-of-rt-0')
  assert.equal((await x.backend.session()).id_token, 'jwt-of-rt-0')
  assert.equal(iss.calls.length, 1, 'not asked again right away')
  const y = host(dir, 'b', iss)
  y.store.set('b', record('rt-0', -10))
  await assert.rejects(y.backend.session(), /503/)
  iss.reply = null
  assert.equal((await y.backend.session()).id_token, 'id-1')
})

test('new tokens that cannot be saved are kept and used for the next refresh', async () => {
  const iss = issuer(); let stored = record('rt-0')
  let full = true
  const backend = createDirectBackend({
    load: () => stored, fetchImpl: iss.fetch,
    persist: (s) => { if (full) throw Object.assign(new Error('x'), { code: 'ENOSPC' }); stored = s },
  })
  assert.equal((await backend.session()).id_token, 'id-1')
  full = false
  const real = Date.now
  Date.now = () => real() + 3_600_000
  try { assert.equal((await backend.session()).id_token, 'id-2') } finally { Date.now = real }
  assert.deepEqual(iss.calls, ['rt-0', 'rt-1'])
  assert.equal(stored.tokens.refresh_token, 'rt-2')
})

test('a lock left by a dead process is taken over, a live one is waited for, then passed', async () => {
  const dir = dirFor()
  const s = createSessionStore({ dir, lockStaleMs: 200, lockWaitMs: 300 })
  const order = []
  const slow = s.withRefreshLock('a', async () => { await new Promise((r) => { setTimeout(r, 260) }); order.push('first') })
  await s.withRefreshLock('a', async () => { order.push('second') })
  await slow
  assert.deepEqual(order, ['first', 'second'], 'a holder past the stale limit keeps its lock while it lives')
  let lock
  await s.withRefreshLock('a', async () => { lock = join(dir, readdirSync(dir).find((f) => f.startsWith('refresh-'))) })
  mkdirSync(lock); utimesSync(lock, new Date(0), new Date(0))
  assert.equal(await s.withRefreshLock('a', async () => 1), 1)
  assert.equal(existsSync(lock), false)
  const logs = []
  const held = createSessionStore({ dir, lockStaleMs: 60_000, lockWaitMs: 60 })
  mkdirSync(lock)
  assert.equal(await held.withRefreshLock('a', async () => 2, (l) => logs.push(l)), 2)
  assert.equal(existsSync(lock), true, 'somebody else\'s lock is left alone')
  assert.match(logs.join(), /still held elsewhere/)
})

test('a refresh that never answers is given up', async () => {
  const hang = (url, init) => new Promise((_, no) => {
    const keep = setInterval(() => {}, 1000)
    init.signal?.addEventListener('abort', () => { clearInterval(keep); no(init.signal.reason) })
  })
  await assert.rejects(oauth.refreshSession(record('rt-0'), { fetchImpl: hang, timeoutMs: 30 }))
})

test('two processes asking for the device id of one account get the same one', () => {
  const dir = dirFor(); const s = createSessionStore({ dir })
  s.set('a', record('rt-0'))
  const id = oauth.oauthDeviceId(s, 'a')()
  assert.equal(oauth.oauthDeviceId(createSessionStore({ dir }), 'a')({}), id)
  assert.equal(s.get('a').tokens.refresh_token, 'rt-0')
})

test('after failed saves the next save reaches the store', async () => {
  for (const failures of [1, 2]) {
    const dir = dirFor(); const iss = issuer(); let left = failures
    const x = host(dir, 'a', iss)
    x.store.set('a', record('rt-0'))
    const opts = storedSession(x.store, 'a', () => {})
    const backend = createDirectBackend({
      ...opts, fetchImpl: iss.fetch,
      persist: (...args) => { if (left-- > 0) throw Object.assign(new Error('x'), { code: 'ENOSPC' }); return opts.persist(...args) },
    })
    const real = Date.now
    try {
      for (let i = 0; i <= failures; i++) {
        Date.now = () => real() + i * 3_600_000
        assert.equal((await backend.session()).id_token, `id-${i + 1}`)
      }
    } finally { Date.now = real }
    assert.equal(x.store.get('a').tokens.refresh_token, `rt-${failures + 1}`, `${failures} failed`)
  }
})

test('a token the store refused is saved by a later request, without another refresh', async () => {
  const dir = dirFor(); const iss = issuer(); let full = true
  const x = host(dir, 'a', iss)
  x.store.set('a', record('rt-0'))
  const opts = storedSession(x.store, 'a', () => {})
  const backend = createDirectBackend({
    ...opts, fetchImpl: iss.fetch,
    persist: (...args) => { if (full) throw Object.assign(new Error('x'), { code: 'ENOSPC' }); return opts.persist(...args) },
  })
  const real = Date.now
  try {
    await backend.session()
    assert.equal(x.store.get('a').tokens.refresh_token, 'rt-0')
    full = false
    Date.now = () => real() + 5000
    assert.equal((await backend.session()).id_token, 'id-1')
  } finally { Date.now = real }
  assert.equal(x.store.get('a').tokens.refresh_token, 'rt-1')
  assert.deepEqual(iss.calls, ['rt-0'])
})

test('a store that cannot be read is not written over', { skip: process.getuid?.() === 0 }, () => {
  const dir = dirFor(); const s = createSessionStore({ dir })
  s.set('a', record('rt-a'))
  const before = readFileSync(s.file, 'utf8')
  chmodSync(s.file, 0)
  try { assert.throws(() => s.set('b', record('rt-b')), { code: 'EACCES' }) } finally { chmodSync(s.file, 0o600) }
  assert.equal(readFileSync(s.file, 'utf8'), before)
})

test('a damaged store is set aside before a new one is written', () => {
  const dir = dirFor(); const s = createSessionStore({ dir })
  writeFileSync(s.file, '{"accounts": {"a": ')
  s.set('b', record('rt-b'))
  assert.deepEqual(s.list(), ['b'])
  const kept = readdirSync(dir).filter((n) => n.includes('.bad-'))
  assert.equal(kept.length, 1)
  assert.equal(readFileSync(join(dir, kept[0]), 'utf8'), '{"accounts": {"a": ')
})
