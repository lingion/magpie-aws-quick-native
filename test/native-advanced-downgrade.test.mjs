// advanced plan-gating on the native path.
//
// Seen in production on 2026-12-16: on accounts whose plan no longer serves
// advanced, every native turn sent with agent_mode "advanced" failed with
// "Something went wrong — please try again.", the priming turn included. The
// bridge then fell back to the text-convention handler on every request, so
// the native path served nothing for the rest of the day, while the same
// account answered smart turns normally. The text-convention handler already
// retries such a 502 once as smart and caches the downgrade per account (#23);
// the native path must do the same.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const REFUSAL = 'Something went wrong — please try again.'
const QUOTA_SENTENCE = "You've reached your usage limit. Check your profile for details."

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

function harness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const socket = (i) => until(() => FakeSocket.open[i], `socket ${i}`)
  // The priming turn on socket i, as sent (not yet answered).
  const priming = async (i) => {
    const ws = await socket(i)
    await until(() => ws.userMessages().length >= 1, `the priming turn on socket ${i}`)
    return { ws, tid: ws.userMessages()[0].thread_id, payload: ws.userMessages()[0] }
  }
  const refuse = (ws, tid) => ws.emit({ type: 'error', thread_id: tid, payload: { message: REFUSAL } })
  const loadSkill = async (ws, tid) => {
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
  }
  const say = (ws, tid, text) => {
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  }
  return { bridge, logs, restore, priming, refuse, loadSkill, say }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, model = 'advanced') => ({ model, stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: text }] })

test('advanced refused with "Something went wrong" is retried once as smart on the native path, and the downgrade is kept', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    assert.equal(p0.payload.agent_mode, 'advanced', 'the first attempt asks for advanced')
    h.refuse(p0.ws, p0.tid)

    const p1 = await h.priming(1)
    assert.equal(p1.payload.agent_mode, 'smart', 'the retry asks for smart')
    await h.loadSkill(p1.ws, p1.tid)
    assert.equal(p1.ws.userMessages()[1].agent_mode, 'smart', 'the request turn is smart too')
    h.say(p1.ws, p1.tid, 'done')
    const res = await pending

    assert.ok(res, 'the native path served the request instead of falling back')
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'done')
    assert.equal(p0.ws.userMessages().length, 1, 'no request turn was sent as advanced after the refused priming turn')

    // Next request on the same account: smart from the start, no doomed advanced turn.
    const again = h.bridge.handle(request('read another file'))
    const p2 = await h.priming(2)
    assert.equal(p2.payload.agent_mode, 'smart', 'the downgrade is cached for this account')
    await h.loadSkill(p2.ws, p2.tid)
    h.say(p2.ws, p2.tid, 'done again')
    assert.equal((await again).status, 200)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('an exhausted account found by the smart retry answers 429, and advanced is not marked unsupported', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    h.refuse(p0.ws, p0.tid)
    const p1 = await h.priming(1)
    h.say(p1.ws, p1.tid, QUOTA_SENTENCE)
    const res = await pending

    assert.ok(res)
    assert.equal(res.status, 429, 'quota exhaustion still fails fast so the gateway moves on')
    assert.equal(h.bridge.deviceCount, 0)
    assert.ok(!h.logs.some((l) => /downgraded to smart/.test(l)), 'a quota answer does not cache the downgrade')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('when smart is refused too, the request fails and advanced is tried again next time', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    h.refuse(p0.ws, p0.tid)
    const p1 = await h.priming(1)
    h.refuse(p1.ws, p1.tid) // smart priming refused: the request turn is still sent
    await until(() => p1.ws.userMessages().length >= 2, 'the smart request turn')
    h.refuse(p1.ws, p1.tid)
    // The request turn is already on the thread: no other path may send it.
    assert.equal((await pending)?.status, 502)

    const again = h.bridge.handle(request('read another file'))
    const p2 = await h.priming(2)
    assert.equal(p2.payload.agent_mode, 'advanced', 'no downgrade was cached')
    h.refuse(p2.ws, p2.tid)
    const p3 = await h.priming(3)
    await h.loadSkill(p3.ws, p3.tid)
    h.say(p3.ws, p3.tid, 'ok')
    assert.equal((await again).status, 200)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a smart request refused with "Something went wrong" is not retried', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file', 'smart'))
    const p0 = await h.priming(0)
    h.refuse(p0.ws, p0.tid)
    await until(() => p0.ws.userMessages().length >= 2, 'the request turn')
    h.refuse(p0.ws, p0.tid)
    assert.equal((await pending)?.status, 502)
    await tick()
    assert.equal(h.bridge.deviceCount, 0)
    assert.ok(!h.logs.some((l) => /retrying once as smart/.test(l)))
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
