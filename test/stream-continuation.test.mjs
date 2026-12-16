// Ported from upstream magpie-aws-quick 0.1.21 (handler.mjs) to the native
// path, which runs its own turn loop and never reaches upstream's handler:
//
// 1. A turn the server cuts off mid-stream ("Something went wrong" or
//    stream_truncated) while the model has only reasoned so far is continued
//    once on the same thread, anchored on the tail of that reasoning. The
//    stopped turn's stale terminal events must not end the continuation.
// 2. Out of continuations, a reasoning-only cutoff after long thinking fails
//    as a non-retryable 422: re-sending the same request thinks the same way
//    and dies the same way.
// 3. Once visible text or a tool call has reached the client, nothing is
//    continued: the error surfaces as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from 'magpie-aws-quick/lib/sessions.mjs'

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
  stops() { return this.frames.filter((f) => f.type === 'stop_generation').length }
}

function harness(bridgeOpts = {}) {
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
    ...bridgeOpts,
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  // Answer the priming turn and wait until the request turn has been sent.
  const primeAndWait = async () => {
    const ws = await until(() => FakeSocket.open[0], 'socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    return { ws, tid }
  }
  return { bridge, logs, restore, primeAndWait }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (messages, tools = [tool('Read')]) => ({ model: 'smart', stream: false, tools, messages: [{ role: 'system', content: 'You are a test client.' }, ...messages] })

test('a reasoning-only mid-stream cutoff continues once on the same thread', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'step one: read the config file' } })
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'Something went wrong' } })
    await until(() => ws.stops() >= 1, 'stop_generation for the killed turn')
    // the killed turn's tail: settles the stop and must be discarded
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 3, 'the continuation message')
    // a late stale terminal before any new generation must not end the turn
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.choices[0].message.content, 'done', 'the continued turn answered')
    assert.match(data.choices[0].message.reasoning_content, /resuming/i, 'the client sees that the stream was resumed')
    const cont = ws.userMessages()[2]
    assert.equal(cont.thread_id, tid, 'continued on the same thread')
    assert.match(cont.text, /cut off/)
    assert.match(cont.text, /step one: read the config file/, 'anchored on the reasoning already captured')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('out of continuations, a long reasoning-only cutoff fails as a non-retryable 422', { timeout: 30_000 }, async () => {
  const h = harness({ streamContinuations: 0, thinkOnlyStallMs: 0 })
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'thinking for a long time' } })
    ws.emit({ type: 'stream_truncated', thread_id: tid, payload: {} })
    const res = await pending

    assert.equal(res.status, 422)
    const data = await res.json()
    assert.equal(data.error.type, 'invalid_request_error')
    assert.match(data.error.message, /单轮输出上限/)
    assert.equal(ws.userMessages().length, 2, 'nothing was re-sent')
    await until(() => h.bridge.deviceCount === 0, 'the failed device to be released')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a short reasoning-only cutoff out of continuations keeps the plain stream error', { timeout: 30_000 }, async () => {
  const h = harness({ streamContinuations: 0 })
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'brief thought' } })
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'Something went wrong' } })
    const res = await pending
    assert.equal(res.status, 502, 'below the stall threshold the error stays retryable')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a cutoff after visible text is not continued', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'thinking' } })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Here is the plan:' } })
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'Something went wrong' } })
    const res = await pending
    assert.equal(res.status, 502)
    assert.equal(ws.userMessages().length, 2, 'no continuation after visible output')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
