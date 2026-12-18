// Regression checks for three failures seen on real Codex runs against the
// production gateway (2026-12-04, six runs):
//
// 1. Bookkeeping after a finished turn (session entry, logging) ran unprotected:
//    any throw there surfaced as a 502 to the client AFTER the turn's items,
//    skipped the finished-device cleanup, and drove the client's retry into the
//    text-convention fallback. A completed turn must reach the client as a
//    success and release its device no matter what the bookkeeping does.
// 2. Device registration (putOutpost) hit a connection reset exactly 5 s after
//    the request, six times out of six runs, and the bridge gave up on the
//    first failure and fell back. A connection reset must be retried.
// 3. Two clients on the same account registered devices concurrently; Quick
//    then loaded the quickway skill with only web_search in it and no client
//    tool was callable. Registration plus priming must be serialized per
//    bridge so a second device is never registered while another thread is
//    still priming.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

// Wall-clock wait, not a tick count: the retry path sleeps real
// milliseconds, and on a fast machine (or under Bun) 20k setImmediate ticks
// can run out before a 400 ms sleep finishes.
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

// One AWS event-stream frame carrying a rawOutputEvent, as the Quick socket
// decodes it (the socket does not verify the checksums).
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

// harness({ fetchFail, sessions, log }) — fetchFail(eventType, attempt) may
// throw to simulate a transport failure on that call.
function harness({ fetchFail, sessions = createSessionStore(), log } = {}) {
  FakeSocket.open = []
  const calls = []
  const attempts = new Map()
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    const n = (attempts.get(body.eventType) ?? 0) + 1
    attempts.set(body.eventType, n)
    if (fetchFail) fetchFail(body.eventType, n)
    calls.push({ url, body })
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions,
    identity: 'test',
    log: (l) => { logs.push(l); if (log) log(l) },
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const of = (type) => calls.filter((c) => c.body.eventType === type).map((c) => c.body.eventBody[type])
  const registered = () => of('putOutpost').map((b) => ({ id: b.outpostId, tools: b.capabilities[0].tools.map((t) => t.name) }))
  const attemptCount = (type) => attempts.get(type) ?? 0
  // Answer a new thread's priming turn, then its request turn with a final
  // text message.
  const serve = async (index) => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    await until(() => registered()[index], `device registration ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    return ws
  }
  return { bridge, logs, registered, attemptCount, serve, restore }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, tools) => ({ model: 'smart', stream: false, tools, messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: text }] })

test('a finished turn reaches the client and releases its device even when the session store throws', { timeout: 30_000 }, async () => {
  const inner = createSessionStore()
  const hostile = { ...inner, set() { throw new Error('store exploded') }, findEntry: inner.findEntry.bind(inner), take: inner.take.bind(inner) }
  const h = harness({ sessions: hostile })
  try {
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0)
    const res = await pending

    assert.ok(res, 'the request was served by the bridge')
    assert.equal(res.status, 200, 'a completed turn is a success even when bookkeeping fails')
    const data = await res.json()
    assert.equal(data.choices[0].message.content, 'done', 'the turn text reached the client')
    // A finished thread stays resumable; the device is still accounted for.
    assert.equal(h.bridge.deviceCount, 1, 'the finished thread keeps its device')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a finished turn survives a log function that throws', { timeout: 30_000 }, async () => {
  const h = harness({ log: () => { throw new Error('log sink exploded') } })
  try {
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0)
    const res = await pending

    assert.ok(res, 'the request was served by the bridge')
    assert.equal(res.status, 200, 'logging can never fail a completed turn')
    const data = await res.json()
    assert.equal(data.choices[0].message.content, 'done')
    assert.equal(h.bridge.deviceCount, 1, 'the finished thread keeps its device')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('device registration retries after a connection reset instead of falling back', { timeout: 30_000 }, async () => {
  const reset = () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET' }; return e }
  const h = harness({ fetchFail: (type, attempt) => { if (type === 'putOutpost' && attempt === 1) throw reset() } })
  try {
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0)
    const res = await pending

    assert.ok(res, 'the request was served by the bridge, not the fallback')
    assert.equal(res.status, 200)
    assert.equal(h.attemptCount('putOutpost'), 2, 'the reset registration was retried once')
    assert.ok(!h.logs.some((l) => l.includes('setup failed')), 'no fallback happened')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a second device is not registered while another thread is still priming', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle(request('first request', [tool('Read')]))
    const second = h.bridge.handle(request('second request', [tool('Write')]))

    // The first thread has its device and its priming turn is outstanding.
    const ws0 = await until(() => FakeSocket.open[0], 'socket 0')
    await until(() => h.registered()[0], 'device registration 0')
    await until(() => ws0.userMessages().length >= 1, 'the first priming turn')
    for (let i = 0; i < 50; i++) await tick()
    assert.equal(h.registered().length, 1, 'the second registration waits for the first priming turn')

    // Let the first priming turn and request turn finish, then serve the second.
    const tid0 = ws0.userMessages()[0].thread_id
    ws0.emit({ type: 'thinking_delta', thread_id: tid0, payload: { delta: 'calling load_skill for quickway' } })
    ws0.emit({ type: 'message_complete', thread_id: tid0, payload: {} })
    await until(() => ws0.userMessages().length >= 2, 'the first request turn')
    ws0.emit({ type: 'text_delta', thread_id: tid0, payload: { delta: 'done' } })
    ws0.emit({ type: 'message_complete', thread_id: tid0, payload: {} })
    await h.serve(1)

    const [r1, r2] = await Promise.all([first, second])
    assert.ok(r1 && r2, 'both requests were served by the bridge')
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(h.registered().length, 2)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
