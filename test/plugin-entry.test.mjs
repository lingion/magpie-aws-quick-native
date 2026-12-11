// Third-review lock for magpie-community/plugins#2307 (2026-12-11):
// the package must work loaded the way magpie's host loads it — the plugin
// export, then auth.loader, then the fetch the loader returns. 0.1.2 passed
// its bridge-level tests but threw on every new thread through this path
// (index.mjs passes a synchronous deviceId resolver; the bridge called
// .catch on its string return value), silently falling back to the text
// convention. This test drives the real entry with a real on-disk session
// store holding a device_id, and requires a registered device and a native
// response id — a fallback cannot pass it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AwsQuickNativePlugin } from '../index.mjs'
import { createSessionStore as createOAuthStore } from 'magpie-aws-quick/lib/oauth.mjs'

const tick = () => new Promise((r) => setTimeout(r, 1))
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}

function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => {
    const n = Buffer.from(name)
    const v = Buffer.from(value)
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7, v.length >> 8, v.length & 255]), v])
  }
  const headers = Buffer.concat([header(':event-type', 'rawOutputEvent'), header(':message-type', 'event')])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}

class FakeSocket {
  static open = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.frames = []
    FakeSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

test('loaded through index.mjs and auth.loader, a tool request registers a device and answers natively', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-entry-test-'))
  const key = 'entry-test-account'
  const store = createOAuthStore({ dir })
  store.set(key, {
    jwt: 'test-jwt',
    ws_host: 'ws.example',
    tenant_url: 'https://tenant.example',
    actor_arn: '',
    provider: 'social',
    usable_until: Math.floor(Date.now() / 1000) + 3600,
    device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
  const puts = []
  const logs = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  FakeSocket.open = []
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.eventType === 'putOutpost') puts.push(body.eventBody.putOutpost)
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  try {
    const hooks = await AwsQuickNativePlugin({}, {
      sessionDir: dir,
      identityKey: key,
      log: (l) => logs.push(l),
    })
    const made = await hooks.auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
    assert.equal(typeof made.fetch, 'function', 'the loader returned a fetch')

    const pending = made.fetch('https://quick.aws.com/magpie-aws-quick/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'smart',
        stream: false,
        tools: [{ type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object', properties: {} } } }],
        messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'read the file' }],
      }),
    })

    const failure = () => logs.find((l) => l.includes('setup failed'))
    const ws = await until(() => FakeSocket.open[0] || failure(), 'a device socket (a fallback opens none)')
    assert.ok(!failure(), `the native path must not fall back: ${failure()}`)
    await until(() => puts.length >= 1 || failure(), 'device registration through the plugin entry')
    assert.ok(!failure(), `the native path must not fall back: ${failure()}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })

    const res = await pending
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.choices[0].message.content, 'done')
    assert.ok(String(data.id).startsWith('chatcmpl-native'), 'the answer came from the native bridge, not the text-convention fallback')
    assert.ok(!logs.some((l) => l.includes('setup failed')), 'no setup failure was logged')
    assert.equal(puts[0].name, 'QuickWay Client 1', 'the registered device keeps the neutral name')
  } finally {
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
    rmSync(dir, { recursive: true, force: true })
  }
})