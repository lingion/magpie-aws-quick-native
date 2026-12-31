// What the identity service refused must still be known after a restart: with
// many dead sign-ins, asking each of them again held the first request up for
// a minute.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const nowS = () => Math.floor(Date.now() / 1000)
const record = (rt) => ({ jwt: `jwt-of-${rt}`, usable_until: nowS() - 10, tokens: { refresh_token: rt }, tenant_url: '', ws_host: 'ws.example' })
const json = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const NOT_AUTHORIZED = { Context: null, Message: 'User: anonymous is not authorized to perform: sso-oauth:CreateTokenWithIAM on resource: arn:aws:sso::111122223333:oauthClient/ssoins-1/abc' }
const MIN = 60_000

let starts = 0
/** A plugin process: its own copy of the module, so nothing is remembered but what is on disk. */
const start = () => import(`../lib/oauth.mjs?start=${++starts}`)

/** One store with one account, and a token endpoint whose answer can be changed. */
function setting(rt, status, body) {
  const dir = mkdtempSync(join(tmpdir(), 'oauth-rests-'))
  const it = {
    dir, posts: 0, status, body, logs: [],
    file: join(dir, 'refused-sign-ins.json'),
    fetchImpl: async () => { it.posts++; return json(it.status, it.body) },
    async process() {
      const { createSessionStore, createDirectBackend, storedSession } = await start()
      const store = createSessionStore({ dir })
      if (!store.get('a')) store.set('a', record(rt))
      return { store, backend: createDirectBackend({ ...storedSession(store, 'a', () => {}), fetchImpl: it.fetchImpl, log: (l) => it.logs.push(l) }) }
    },
  }
  return it
}
async function atTime(fn) {
  const real = Date.now
  let at = real()
  Date.now = () => at
  try { return await fn((ms) => { at += ms }) } finally { Date.now = real }
}
const refusal = async (backend) => {
  try { await backend.session() } catch (e) { return { status: e.status, kind: e.kind, message: e.message } }
  assert.fail('the refused sign-in was served')
}

test('a restarted plugin does not ask again about a sign-in that is gone', async () => {
  const s = setting('rt-gone', 400, { error: 'invalid_grant' })
  const first = await refusal((await s.process()).backend)
  await atTime(async (pass) => {
    pass(20 * 24 * 60 * MIN)
    assert.deepEqual(await refusal((await s.process()).backend), first, 'the client is told the same as before')
  })
  assert.equal(s.posts, 1)
})

test('a sign-in the service does not authorize rests for half an hour at first, restart or not', async () => {
  const s = setting('rt-anon', 403, NOT_AUTHORIZED)
  await atTime(async (pass) => {
    const { backend } = await s.process()
    const first = await refusal(backend)
    assert.equal(first.status, 403)
    pass(29 * MIN)
    assert.deepEqual(await refusal(backend), first)
    assert.deepEqual(await refusal((await s.process()).backend), first)
    assert.equal(s.posts, 1)
    pass(1 * MIN)
    await refusal((await s.process()).backend)
    assert.equal(s.posts, 2, 'it is asked again in the end')
  })
})

test('the wait keeps growing across restarts, up to twelve hours', async () => {
  const s = setting('rt-grow', 403, NOT_AUTHORIZED)
  await atTime(async (pass) => {
    for (const [i, rest] of [30, 60, 120, 240, 480, 720, 720].entries()) {
      await refusal((await s.process()).backend)
      assert.equal(s.posts, i + 1, `restart ${i + 1}: the previous rest was too long`)
      pass((rest - 1) * MIN)
      await refusal((await s.process()).backend)
      assert.equal(s.posts, i + 1, `restart ${i + 1}: rested less than ${rest} minutes`)
      pass(1 * MIN)
    }
  })
})

test('a 403 without that reason still rests only briefly', async () => {
  const s = setting('rt-html', 403, '<html>blocked</html>')
  await atTime(async (pass) => {
    const { backend } = await s.process()
    await refusal(backend)
    pass(15_000)
    await refusal(backend)
  })
  assert.equal(s.posts, 2)
  assert.equal(existsSync(s.file), false, 'a passing fault is not written down')
})

test('an account that signed in again is used at once after a restart', async () => {
  const s = setting('rt-old', 400, { error: 'invalid_grant' })
  await refusal((await s.process()).backend)
  s.status = 200; s.body = { accessToken: 'at-new', refreshToken: 'rt-next', expiresIn: 3600 }
  const { store, backend } = await s.process()
  store.set('a', record('rt-signed-in-again'))
  assert.equal((await backend.session()).id_token, 'at-new')
})

test('a sign-in that works again is no longer on record', async () => {
  const s = setting('rt-back', 403, NOT_AUTHORIZED)
  await atTime(async (pass) => {
    await refusal((await s.process()).backend)
    assert.equal(Object.keys(JSON.parse(readFileSync(s.file, 'utf8'))).length, 1)
    pass(30 * MIN)
    s.status = 200; s.body = { accessToken: 'at', refreshToken: 'rt-back', expiresIn: 3600 }
    await (await s.process()).backend.session()
  })
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), {})
})

test('two processes keep each other\'s records', async () => {
  const s = setting('rt-two', 400, { error: 'invalid_grant' })
  const one = await s.process(); const two = await s.process()
  one.store.set('b', record('rt-two-b'))
  const { createDirectBackend, storedSession } = await start()
  await refusal(one.backend)
  await refusal(createDirectBackend({ ...storedSession(two.store, 'b', () => {}), fetchImpl: s.fetchImpl }))
  await refusal(two.backend)
  assert.equal(s.posts, 2, 'the second process reads what the first one learned')
  assert.equal(Object.keys(JSON.parse(readFileSync(s.file, 'utf8'))).length, 2)
})

test('a broken record is ignored and replaced', async () => {
  for (const text of ['{"half', '[]', 'null', '{"x":1,"y":{"until":"soon"}}']) {
    const s = setting('rt-broken', 400, { error: 'invalid_grant' })
    writeFileSync(s.file, text)
    await refusal((await s.process()).backend)
    await refusal((await s.process()).backend)
    assert.equal(s.posts, 1, text)
  }
})

test('the record names neither the token nor the account, and only its owner can read it', async () => {
  const s = setting('rt-secret-token', 400, { error: 'invalid_grant' })
  await refusal((await s.process()).backend)
  const text = readFileSync(s.file, 'utf8')
  assert.doesNotMatch(text, /rt-secret-token|jwt-of|ws\.example/)
  if (process.platform !== 'win32') assert.equal(statSync(s.file).mode & 0o777, 0o600)
})
