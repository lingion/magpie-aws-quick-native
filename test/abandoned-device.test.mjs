// Regression checks for device slots, thread reuse and tool-list changes.
//
// Amazon Quick allows five connections per account, so the bridge keeps at most
// five devices open (the sixth request is refused so the gateway can move it
// to another account). A real Codex run adds three tools between its first and
// second request. The thread is kept: the device is re-registered in place with
// the new list and the skill is primed again, because releasing the thread and
// replaying its history into a new one is what the model reads as a forwarded
// record (live 2026-12-20, Claude Code). A thread nobody continues must still
// release its device at once, or five of them exhaust the account's slots.
// The release test drives the bridge's own idle timer; the seam is opt-in.
process.env.NATIVE_TEST_SEAM = '1'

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

test('a thread whose tool set changed while it waits for a result keeps its device, re-registered in place', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    // First request: the thread answers with a tool call that stays outstanding.
    const first = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0, { call: { id: 'call-1' } })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.tool_calls.length, 1, 'the first turn asked for a client tool')
    assert.equal(h.bridge.deviceCount, 1, 'the thread waits for the tool result')

    // Second request: the same conversation with the tool result, plus one tool
    // the thread never had. The thread keeps its device: the device is
    // re-registered with the new list and the result is delivered on the same
    // thread, with a note that the tool list changed. The answer to the result
    // is the answer to this request: it used to be read and thrown away, and
    // the request then waited five minutes on a turn nobody had started.
    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: [tool('Read'), tool('Write')],
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'tool', tool_call_id: 'call-1', content: 'file content' },
      ],
    })
    // The result goes back on the same socket and thread.
    const ws = FakeSocket.open[0]
    const tid = ws.userMessages()[0].thread_id
    await until(() => ws.frames.some((f) => f.type === 'tool_result'), 'the tool result on the same thread')
    const result = ws.frames.find((f) => f.type === 'tool_result')
    assert.equal(result.payload.tool_call_id, 'call-1')
    const told = JSON.stringify(result.payload)
    assert.match(told, /file content/)
    assert.match(told, /tool list of this session's device .*was updated.*load_skill/)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'the file says hi' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second

    assert.ok(res, 'the second request was served by the bridge')
    assert.equal((await res.json()).choices[0].message.content, 'the file says hi')
    assert.equal(ws.userMessages().length, 2, 'no turn was started behind the result')
    assert.ok(h.logs.some((l) => l.includes('while waiting for a tool result; re-registering')), 'the thread was kept and re-registered')
    assert.ok(!h.logs.some((l) => l.includes('replaying into a new thread')), 'the history was not replayed')
    assert.equal(FakeSocket.open.length, 1, 'no second socket: the thread kept its device')
    assert.equal(h.bridge.deviceCount, 1, 'the thread kept its device')
    assert.deepEqual(h.unregistered(), [], 'nothing was unregistered')
    assert.equal(h.registered().length, 2, 'the device was re-registered once with the new list')
    assert.deepEqual(h.registered()[1].id, h.registered()[0].id, 'the same outpost id, upserted in place')
    // Two client tools, and the tool the plugin answers itself (instruction-sections).
    assert.equal(h.registered()[1].tools.length, 3, 'the new list replaced the old one')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// A thread waiting on a tool result keeps its device. Quick binds the call it
// issued to the outpost that registered the tool, and an outpost that is
// unregistered cannot answer it any more: the same thread answered the result
// with "SNCS outpost invoke error … 404" on a second device (live 2026-12-20,
// probe8). So such a device is never evicted to make room, and a request that
// would need that slot is refused for capacity — a refused request the client
// can retry costs one turn; an evicted device costs the call the user is
// waiting on, and the replayed history that follows is what the model then
// calls somebody else's record.
test('a thread waiting on a tool result keeps its device: its slot is never taken for room', { timeout: 40_000 }, async () => {
  const h = harness()
  // The capacity retries sleep real milliseconds and their timers are unref'd;
  // without a live timer the loop can drain before the refusal lands.
  const keep = setInterval(() => {}, 1000)
  try {
    // Five conversations each stop at an outstanding tool call and are never
    // continued, the shape of a client that gives up on a turn. Five is the
    // account's whole connection allowance.
    for (let i = 0; i < 5; i++) {
      const pending = h.bridge.handle(request(`request ${i}`, [tool('Read')]))
      await h.serve(i, { call: { id: `call-${i}` } })
      assert.ok(await pending, `request ${i} was served`)
    }
    assert.equal(h.bridge.deviceCount, 5, 'five threads are waiting for tool results')

    // The sixth request cannot get a slot, and nothing is evicted to make room
    // for it. The answer is 429: the text-convention path would send the same
    // request to this account again (with no device at all), while a 429 makes
    // the gateway hand it to the next account.
    const refused = await h.bridge.handle(request('request 5', [tool('Read')]))
    assert.equal(refused.status, 429, 'a full account answers 429 so another account serves')
    assert.equal((await refused.json()).error.type, 'rate_limit_error')
    assert.ok(h.logs.some((l) => l.includes('too many threads awaiting tool results')), 'the refusal names the reason')
    // No wait: all five devices are still waiting on a tool result, which
    // cannot clear in a second or two, and waiting only delayed the move (a
    // sixth concurrent session sat 3.7 s before the 429, live 2026-12-22).
    assert.ok(!h.logs.some((l) => /waiting \d+ ms before trying native setup again/.test(l)), 'this installation\'s own full capacity answers at once')
    assert.deepEqual(h.unregistered(), [], 'no waiting thread lost its device')
    assert.equal(h.bridge.deviceCount, 5, 'the five waiting threads kept their devices')
  } finally {
    clearInterval(keep)
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('an idle thread keeps itself when the tool set changes: the device is re-registered in place', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    // First request: the thread answers and ends idle (no outstanding call).
    const first = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0, {})
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.tool_calls ?? null, null, 'the first turn answered')
    assert.equal(h.bridge.deviceCount, 1)

    // Second request: same conversation, one more tool. The thread and its
    // device stay; the device is re-registered with the new list, the skill is
    // primed again on the same socket, and the history is not replayed.
    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: [tool('Read'), tool('Write')],
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'user', content: 'now write it' },
      ],
    })
    // The re-prime turn on the same thread, then the follow-up.
    const ws = FakeSocket.open[0]
    const tid = ws.userMessages()[0].thread_id
    await until(() => ws.userMessages().length >= 3, 'the re-priming turn')
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 4, 'the follow-up turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second

    assert.ok(res, 'the second request was served by the bridge')
    assert.equal(FakeSocket.open.length, 1, 'no second socket: the thread kept its device')
    assert.equal(h.bridge.deviceCount, 1, 'the thread kept its device')
    assert.deepEqual(h.unregistered(), [], 'nothing was unregistered')
    assert.equal(h.registered().length, 2, 'the device was re-registered once with the new list')
    assert.deepEqual(h.registered()[1].id, h.registered()[0].id, 'the same outpost id, upserted in place')
    // Two client tools, and the tool the plugin answers itself (instruction-sections).
    assert.equal(h.registered()[1].tools.length, 3, 'the new list replaced the old one')
    assert.ok(h.logs.some((l) => l.includes('re-registered 3 tool(s)')), 'the re-registration is logged')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a call nobody answered for twenty minutes gives its slot back; the next request is served', { timeout: 40_000 }, async () => {
  // A client that cancels or crashes after its tool call leaves the call
  // outstanding forever. Quick allows five connections per account, so five
  // such threads would keep the account from serving anything else until the
  // host restarts. The device is released once its oldest pending call is past
  // the limit, and the conversation goes on in a thread of its own.
  const h = harness()
  const keep = setInterval(() => {}, 1000)
  try {
    for (let i = 0; i < 5; i++) {
      const pending = h.bridge.handle(request(`request ${i}`, [tool('Read')]))
      await h.serve(i, { call: { id: `call-${i}` } })
      assert.ok(await pending, `request ${i} was served`)
    }
    assert.equal(h.bridge.deviceCount, 5, 'five threads are waiting for tool results')

    // The idle timer fires fifteen minutes after the last use and finds the
    // calls younger than the limit: the devices stay. Twenty-five minutes
    // after the calls were issued, each release takes its own slot.
    const devices = [...h.bridge._internals.devices.values()]
    for (const d of devices) for (const v of d.pending.values()) v.at -= 25 * 60 * 1000
    for (const d of devices) await h.bridge._internals.idleClose(d)
    assert.ok(h.logs.some((l) => l.includes('waited 25 min for 1 tool result(s)')), 'the release says why')
    assert.equal(h.bridge.deviceCount, 0, 'every abandoned thread released its device')
    assert.equal(h.unregistered().length, 5, 'every abandoned device was unregistered')

    // The account serves a new conversation again.
    const next = h.bridge.handle(request('a new conversation', [tool('Read')]))
    await h.serve(5, {})
    const reply = (await (await next).json()).choices[0].message
    assert.equal(reply.tool_calls ?? null, null, 'the new request was answered')
  } finally {
    clearInterval(keep)
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
