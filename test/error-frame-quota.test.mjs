// The usage-limit sentence inside an ERROR frame.
//
// An exhausted account sometimes answers with the fixed sentence "You've reached
// your usage limit. Check your profile for details." as ordinary assistant text
// (the case lib/handler.mjs and lib/native.mjs have always caught), and
// sometimes as the message of an error / guardrail_blocked frame that carries no
// usage_limit field. The second shape was not recognised: the turn failed as an
// ordinary stream error (a 502 on the text path, a fallback to the text path on
// the native bridge), the account was never marked exhausted, and the gateway
// kept sending it requests.
//
// Locks: that frame is the same exhaustion as the other two shapes, so a 429
// rate_limit_error on both channels, with the account marked exhausted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'

const QUOTA = "You've reached your usage limit. Check your profile for details."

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

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text) => ({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: text }] })

async function nativeCase(errorFrame) {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'error-frame-quota',
    log: (l) => logs.push(l),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  try {
    const pending = bridge.handle(request('read the file'))
    const ws = await until(() => FakeSocket.open[0], 'the Quick socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ ...errorFrame, thread_id: tid })
    return { res: await pending, logs }
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
}

for (const [name, errorFrame] of [
  ['an error frame whose payload message is the sentence', { type: 'error', payload: { message: QUOTA } }],
  ['an error frame whose top-level message is the sentence', { type: 'error', message: QUOTA, payload: {} }],
  ['a guardrail_blocked frame carrying the sentence', { type: 'guardrail_blocked', payload: { reason: QUOTA } }],
]) {
  test(`native: ${name} is a 429, with the account marked exhausted`, { timeout: 30_000 }, async () => {
    const { res, logs } = await nativeCase(errorFrame)
    assert.ok(res, 'the bridge answered instead of falling back to the text path on the same account')
    assert.equal(res.status, 429)
    assert.equal((await res.json()).error.type, 'rate_limit_error')
    assert.ok(logs.some((l) => /usage limit reached; failing fast/.test(l)), 'the account is marked exhausted')
  })
}

test('text path: an error frame whose message is the sentence is a 429, not a 502', { timeout: 20_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const outpost = {
    direct: true,
    outpostId: async () => '',
    session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }),
  }
  try {
    const pending = handleChatCompletions({
      body: { model: 'smart', stream: false, messages: [{ role: 'user', content: 'hello' }] },
      outpostMgr: { ensure: async () => outpost },
      sessions: createSessionStore(),
      options: { identity: 'error-frame-quota-text', log: () => {} },
    })
    const ws = await until(() => FakeSocket.open[0], 'the Quick socket', 10_000)
    await until(() => ws.userMessages().length >= 1, 'the request turn', 10_000)
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'error', thread_id: tid, payload: { message: QUOTA } })
    const res = await pending
    assert.equal(res.status, 429)
    assert.equal((await res.json()).error.type, 'rate_limit_error')
  } finally {
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
