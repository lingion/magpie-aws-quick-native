// Regression checks for device slots held by threads nobody will continue.
//
// Amazon Quick allows five connections per account, so the bridge keeps at most
// four devices open. A real Codex run adds three tools between its first and
// second request. The bridge refuses to resume the thread (the loaded skill
// keeps the first tool list) and starts a fresh one, but the abandoned thread
// still has a tool call outstanding: left open it holds a slot until the idle
// timer fires, and after four of them every later request fails to open a
// device and falls back to the plugin's text-convention handler, where Quick
// reports a prompt injection and calls no client tool.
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
  results() { return this.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload) }
}

function harness() {
  FakeSocket.open = []
  const calls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const of = (type) => calls.filter((c) => c.body.eventType === type).map((c) => c.body.eventBody[type])
  const registered = () => of('putOutpost').map((b) => ({ id: b.outpostId, tools: b.capabilities[0].tools.map((t) => t.name) }))
  const unregistered = () => of('unregisterOutpost').map((b) => b.outpostId)
  // Answer a new thread's priming turn, then its request turn with a tool call
  // (left outstanding) or a final text message.
  const serve = async (index, turn) => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    const reg = await until(() => registered()[index], `device registration ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    if (turn.call) ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: turn.call.wire || reg.tools[0], tool_call_id: turn.call.id, arguments: {} } })
    else {
      ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
      ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    }
  }
  return { bridge, logs, registered, unregistered, serve, restore }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, tools) => ({ model: 'smart', stream: false, tools, messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: text }] })

// The thread a conversation lives on is not tied to the device that carried
// it: Quick keeps the thread's history on its side, and the same thread id
// continues on any device of the account (verified live against a real
// account: unregister + re-register of the outpost, and a different outpost id
// altogether, both continued the model's own history, tool calls included).
//
// Before this, a request whose device was gone (host restart, idle close,
// eviction) replayed the whole transcript on a fresh thread. A replayed
// transcript is what the model read as a forwarded record instead of its own
// context.
test('a request continues the cached thread on a new device when its own is gone', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0, {})
    const reply = (await (await first).json()).choices[0].message
    const tid = FakeSocket.open[0].userMessages()[0].thread_id
    assert.equal(reply.tool_calls?.length ?? 0, 0, 'the first turn answered with text')
    assert.equal(h.bridge.deviceCount, 1, 'the finished thread keeps its device')

    // Its device goes away the way a host restart or an idle close leaves it.
    // The cached thread stays behind, and that is all the next request needs.
    await h.bridge.close()
    assert.equal(h.bridge.deviceCount, 0, 'no device is left')

    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: [tool('Read')],
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'user', content: 'and now the next step' },
      ],
    })
    const rebound = await until(() => FakeSocket.open[1], 'the rebound socket')
    await until(() => rebound.userMessages().length >= 1, 'the continuation')
    const t = rebound.userMessages()[0].thread_id
    rebound.emit({ type: 'text_delta', thread_id: t, payload: { delta: 'done' } })
    rebound.emit({ type: 'message_complete', thread_id: t, payload: {} })

    assert.ok(await second, 'the second request was served by the bridge')
    assert.equal(t, tid, 'the cached thread was reused, not replaced')
    assert.ok(h.logs.some((l) => l.includes('rebinding thread')), 'the bridge rebound the thread')
    assert.ok(!h.logs.some((l) => l.includes('not resuming')), 'the thread was not abandoned')
    // The thread already has the skill: the only message the new device got is
    // the continuation itself, with no priming turn and no first-step note.
    assert.equal(rebound.userMessages().length, 1, 'the rebound device got the continuation only')
    assert.ok(!/^\[Required first step/.test(rebound.userMessages()[0].text), 'no first-step directive was re-sent')
    assert.ok(!/\[conversation so far\]|^user: |^assistant: /m.test(rebound.userMessages()[0].text), 'the transcript was not replayed')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// A thread Quick is still waiting on moves too. It used to start a fresh
// thread with the transcript, and that replay is what the model answers as
// somebody else's record ("Noted that a prior turn already ran this — but I
// don't have a verified result from my own tool call for that", live
// 2026-12-20). The call ids belong to the thread, not to the outpost: a new
// device that binds the thread adopts them and delivers the results.
//
// One limit is not this test's to prove: an outpost that is already
// unregistered cannot answer its call any more (Quick answers the same thread
// with "SNCS outpost invoke error … 404", live probe8). That is why a device
// waiting on a result is never closed for idleness or evicted (see
// abandoned-device.test.mjs); a device that is gone anyway still keeps the
// thread, which is all this bridge can do.
test('a thread waiting on a tool result rebinds to a new device instead of starting a new thread', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0, { call: { id: 'call-1' } })
    const reply = (await (await first).json()).choices[0].message
    const oldTid = FakeSocket.open[0].userMessages()[0].thread_id
    assert.equal(reply.tool_calls.length, 1, 'the first turn asked for a client tool')

    await h.bridge.close()

    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: [tool('Read')],
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'tool', tool_call_id: 'call-1', content: 'file content' },
      ],
    })
    // The new device binds the old thread and delivers the result on it: no
    // priming turn, no replay.
    const fresh = await until(() => FakeSocket.open[1], 'the new socket')
    const result = await until(() => fresh.results()[0], 'the tool result on the new device')
    assert.equal(result.tool_call_id, 'call-1')
    const t2 = fresh.userMessages()[0]?.thread_id ?? oldTid
    fresh.emit({ type: 'text_delta', thread_id: t2, payload: { delta: 'done' } })
    fresh.emit({ type: 'message_complete', thread_id: t2, payload: {} })

    assert.ok(await second, 'the second request was served by the bridge')
    assert.ok(h.logs.some((l) => l.includes('rebinding thread')), 'the thread was rebound')
    assert.ok(h.logs.some((l) => l.includes('still waits on 1 tool result(s)')), 'the new device adopted the call')
    assert.equal(t2, oldTid, 'the same thread continued')
    assert.ok(!h.logs.some((l) => l.includes('replaying into a new thread')), 'nothing was replayed')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
