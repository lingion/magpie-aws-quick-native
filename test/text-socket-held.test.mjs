// A replaced socket stays usable for the requests that already hold it, and
// every account ends up with one open socket.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { handleChatCompletions } from '../lib/handler.mjs'
import { AwsQuickAuthPlugin } from '../lib/provider.mjs'
import { createSessionStore as createOAuthStore } from '../lib/oauth.mjs'
import { FakeSocket, installFakes, fakeOutpost, userMessage, until } from './helpers/fake-quick-socket.mjs'

const ok = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
const rules = `Contents of /work/CLAUDE.md:\n\n${'Keep this project rule in mind.\n'.repeat(4000)}`
const tools = [{ type: 'function', function: { name: 'Read', parameters: { type: 'object', properties: {} } } }]
const open = () => FakeSocket.all.filter((s) => s.readyState === 1)

// Holds the first attachment upload until the test lets it fail.
function heldUpload() {
  const gate = { waiting: false }
  gate.fetch = (url) => {
    if (!String(url).includes('upload-attachment') || gate.waiting) return Promise.resolve(ok())
    gate.waiting = true
    return new Promise((resolve) => { gate.release = () => resolve(new Response('no', { status: 500 })) })
  }
  return gate
}

test('a request still uploading keeps its socket when another request replaces it', { timeout: 4_000 }, async () => {
  const upload = heldUpload()
  const restore = installFakes(upload.fetch)
  try {
    let device = 'device-1'
    const outpost = fakeOutpost('a', () => device)
    const ask = (messages) => handleChatCompletions({
      body: { model: 'smart', tools, messages },
      outpostMgr: { ensure: async () => outpost },
      options: { identity: 'held-socket', instructionsAttachment: true },
    })
    const slow = ask([{ role: 'system', content: rules }, { role: 'user', content: 'slow' }])
    await until(() => upload.waiting, 'the upload')
    device = 'device-2'
    const fresh = fakeOutpost('a', () => device)
    const quick = handleChatCompletions({
      body: { model: 'smart', messages: [{ role: 'user', content: 'quick' }] },
      outpostMgr: { ensure: async () => fresh },
      options: { identity: 'held-socket' },
    })
    const one = await userMessage(1)
    one.ws.say(one.m.thread_id, 'ok')
    assert.equal((await quick).status, 200)

    upload.release()
    const two = await Promise.race([userMessage(2), slow.then(async (r) => assert.fail(await r.text()))])
    assert.match(two.m.text, /slow/)
    two.ws.say(two.m.thread_id, 'ok')
    const res = await slow
    assert.equal(res.status, 200)
    assert.equal(two.ws.readyState, 3, 'the replaced socket is closed after its last request')
    assert.equal(open().length, 1)
  } finally { restore() }
})

test('a failed set-up between two requests does not leave a second socket open', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    const ask = (outpost, text) => handleChatCompletions({
      body: { model: 'smart', messages: [{ role: 'user', content: text }] },
      outpostMgr: { ensure: async () => outpost },
      options: { identity: 'failed-between' },
    })
    const first = ask(fakeOutpost('a', () => 'device-1'), 'one')
    const one = await userMessage(1)
    one.ws.say(one.m.thread_id, 'ok')
    assert.equal((await first).status, 200)

    const broken = { ...fakeOutpost(), outpostId: async () => { throw new Error('outpost is restarting') } }
    const failing = ask(broken, 'two')
    const third = ask(fakeOutpost('a', () => 'device-1'), 'three')
    assert.ok((await failing).status >= 400)
    await until(() => FakeSocket.all.flatMap((s) => s.userMessages()).length >= 2, 'the third request')
    const ws = FakeSocket.all.find((s) => s.userMessages().some((m) => /three/.test(m.text)))
    ws.say(ws.userMessages().at(-1).thread_id, 'ok')
    assert.equal((await third).status, 200)
    assert.equal(FakeSocket.all.length, 1)
  } finally { restore() }
})

async function withProvider(account, fetchImpl, options, run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-held-test-'))
  const store = createOAuthStore({ dir })
  store.set(account, {
    jwt: 'test-jwt', ws_host: 'ws.example', tenant_url: 'https://tenant.example',
    usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
  const restore = installFakes(fetchImpl)
  try {
    const hooks = await AwsQuickAuthPlugin({}, { sessionDir: dir, log: () => {}, ...options })
    const ask = async (messages, extra = {}) => {
      const made = await hooks.auth.loader(async () => ({ type: 'api', key: account, metadata: { mode: 'oauth' } }))
      return made.fetch('https://quick.aws.com/magpie-aws-quick/v1/chat/completions', {
        method: 'POST', body: JSON.stringify({ model: 'smart', stream: false, messages, ...extra }),
      })
    }
    await run({ ask })
  } finally {
    restore()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('two first requests of one account through the plugin open one socket', { timeout: 4_000 }, async () => {
  await withProvider('together-account', undefined, {}, async ({ ask }) => {
    const pending = [ask([{ role: 'user', content: 'one' }]), ask([{ role: 'user', content: 'two' }])]
    for (let i = 1; i <= 2; i++) {
      const { ws, m } = await userMessage(i)
      ws.say(m.thread_id, 'ok')
    }
    for (const res of await Promise.all(pending)) assert.equal(res.status, 200)
    assert.equal(FakeSocket.all.length, 1)
  })
})

test('a socket found closing does not fail the plugin request still uploading on it', { timeout: 4_000 }, async () => {
  const upload = heldUpload()
  await withProvider('closing-account', upload.fetch, { instructionsAttachment: true }, async ({ ask }) => {
    const first = ask([{ role: 'user', content: 'first' }])
    const a = await userMessage(1)
    a.ws.say(a.m.thread_id, 'ok')
    assert.equal((await first).status, 200)

    const slow = ask([{ role: 'system', content: rules }, { role: 'user', content: 'slow' }], { tools })
    await until(() => upload.waiting, 'the upload')
    a.ws.readyState = 2 // closing, its close event not delivered yet
    const quick = ask([{ role: 'user', content: 'quick' }])
    const b = await userMessage(2)
    b.ws.say(b.m.thread_id, 'ok')
    assert.equal((await quick).status, 200)

    upload.release()
    const c = await Promise.race([userMessage(3), slow.then(async (r) => assert.fail(await r.text()))])
    c.ws.say(c.m.thread_id, 'ok')
    const res = await slow
    assert.equal(res.status, 200)
    assert.equal(open().length, 1)
  })
})
