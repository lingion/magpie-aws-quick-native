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

test('a thread abandoned because the tool set changed releases its device at once', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    // First request: the thread answers with a tool call that stays outstanding.
    const first = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0, { call: { id: 'call-1' } })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.tool_calls.length, 1, 'the first turn asked for a client tool')
    assert.equal(h.bridge.deviceCount, 1, 'the thread waits for the tool result')

    // Second request: the same conversation with the tool result, plus one tool
    // the thread never had. The bridge starts a fresh thread.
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
    await h.serve(1, {})
    const res = await second

    assert.ok(res, 'the second request was served by the bridge')
    assert.ok(h.logs.some((l) => l.includes('not resuming: tool names changed')), 'the thread was not resumed')
    assert.ok(h.unregistered().includes(h.registered()[0].id), 'the abandoned device was unregistered')
    // The second thread's turn ended with its answer, and a finished thread
    // stays resumable (its next request continues it instead of replaying the
    // history); only the abandoned one was released.
    assert.equal(h.bridge.deviceCount, 1, 'the abandoned device is gone, the finished thread keeps its own')
    assert.deepEqual(h.unregistered(), [h.registered()[0].id], 'exactly one device was unregistered')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a new thread never fails for capacity while an older thread is only waiting for a tool result', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    // Four conversations each stop at an outstanding tool call and are never
    // continued, the shape of a client that gives up on a turn.
    for (let i = 0; i < 4; i++) {
      const pending = h.bridge.handle(request(`request ${i}`, [tool('Read')]))
      await h.serve(i, { call: { id: `call-${i}` } })
      assert.ok(await pending, `request ${i} was served`)
    }
    assert.equal(h.bridge.deviceCount, 4, 'four threads are waiting for tool results')

    const fifth = h.bridge.handle(request('request 4', [tool('Read')]))
    await h.serve(4, {})
    const res = await fifth

    assert.ok(res, 'the fifth request was served by the bridge')
    assert.ok(!h.logs.some((l) => l.includes('too many threads')), 'no request was refused for capacity')
    assert.ok(h.unregistered().includes(h.registered()[0].id), 'the least recently used device was released')
    // Three older threads still wait for tool results, and the fifth one's
    // thread ended with an answer: a finished thread stays resumable, so it
    // holds its own device (four in all).
    assert.equal(h.bridge.deviceCount, 4, 'the finished thread keeps its device for its next request')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
