// A thread resumed with its tool results must not wait forever for the old
// turn to finish. A turn that keeps the socket busy without ever ending (a
// long reasoning stream, a turn that only asks for tool calls) yields no item,
// so a deadline checked only after an item never runs: live 2026-12-20 a turn
// resumed with a tool result hung for more than ten minutes on the host, and
// the client sat on the request. The wait is bounded, the old turn is stopped,
// and the new question goes out on the same thread.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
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
  constructor() {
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
  close() { this.readyState = 3 }
  stop(threadId) { (this.stops ??= []).push(threadId) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  of(type) { return this.frames.filter((f) => f.type === type).map((f) => f.payload) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('a turn that never settles is bounded and the question still goes out', { timeout: 30_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const calls = []
  globalThis.fetch = async (url, init) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    busyWaitMs: 1500,
  })
  try {
    const tools = [tool('Write')]
    const sys = { role: 'system', content: 'You are a test client.' }
    const first = bridge.handle({ model: 'smart', stream: false, tools, messages: [sys, { role: 'user', content: 'write f1.txt' }] }, { sessionKey: 'sess-hang' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('write f1.txt')), 'the request turn')
    const wires = await until(() => {
      const reg = calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
      return reg && reg.capabilities[0].tools.find((t) => /Write/.test(t.name))?.name
    }, 'the registered tool name')
    assert.ok(wires, 'the device was registered with the client tools')
    // The first turn ends with its call, so its thread is stored and the next
    // request resumes it. The results then arrive while the old turn is still
    // generating (it keeps producing events and never ends), which is the
    // shape that hung the host.
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wires, tool_call_id: 'call_1', arguments: { file_path: 'f1.txt' } } })
    const firstRes = await Promise.race([first, new Promise((r) => setTimeout(() => r(null), 5000))])
    if (firstRes) await firstRes.json().catch(() => {})
    const started = Date.now()
    // The shape that hung the host: while the wait for the old turn runs, the
    // turn asks for one more call and then streams reasoning for as long as it
    // likes. Every wait for the next event then ends with an event, the turn
    // never ends, and a deadline checked only on a wait that came up empty
    // never runs. The pump has to be live before the request is made: the
    // wait for the old turn happens inside handle(), so a pump started after
    // it never lands in the settling wait.
    const pump = setInterval(() => {
      ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wires, tool_call_id: `call_old_${Date.now()}`, arguments: {} } })
      ws.emit({ type: 'thinking_delta', thread_id: ask.thread_id, payload: { delta: '.' } })
    }, 5)
    const second = bridge.handle({
      model: 'smart',
      stream: false,
      tools,
      messages: [
        sys,
        { role: 'user', content: 'write f1.txt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Write', arguments: '{"file_path":"f1.txt"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'File written' },
        { role: 'user', content: 'what text is in f1.txt?' },
      ],
    }, { sessionKey: 'sess-hang' })
    await until(() => ws.of('user_message').find((m) => String(m.text).startsWith('what text is in f1.txt')), 'the question turn', 15_000)
    clearInterval(pump)
    assert.ok(Date.now() - started < 15_000, 'the wait ended at the deadline, not never')
    assert.ok(logs.some((l) => /settling the previous turn (did not finish in|ended with)/.test(l)), 'the settling timeout is logged')
    // The old turn is stopped on the server: left generating, it keeps
    // producing events after the new question goes out on the same thread,
    // and every later request finds the thread busy again.
    const stops = ws.of('stop_generation').filter((p) => p.thread_id === ask.thread_id)
    assert.equal(stops.length, 1, 'the turn that did not settle is stopped on its own thread')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'H1-111' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'H1-111')
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})

test('a settling turn that ends with an error leaves a stale tail that does not end the next turn', { timeout: 30_000 }, async () => {
  // Live 2026-12-20: four agents of one client session shared an account. One
  // agent's resumed turn ended with "Failed to save permission decision.
  // Please try again."; the settling turn was stopped, its message_complete
  // tail landed right after the next question went out on the same thread,
  // and that request came back as an empty 502 while the other three answered.
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const calls = []
  globalThis.fetch = async (url, init) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    busyWaitMs: 3000,
  })
  try {
    const tools = [tool('Write')]
    const sys = { role: 'system', content: 'You are a test client.' }
    const first = bridge.handle({ model: 'smart', stream: false, tools, messages: [sys, { role: 'user', content: 'write f2.txt' }] }, { sessionKey: 'sess-stale' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('write f2.txt')), 'the request turn')
    const wires = await until(() => {
      const reg = calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
      return reg && reg.capabilities[0].tools.find((t) => /Write/.test(t.name))?.name
    }, 'the registered tool name')
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wires, tool_call_id: 'call_2', arguments: { file_path: 'f2.txt' } } })
    await (await first).json().catch(() => {})
    // The resumed turn ends with a server error: the settling wait logs it and
    // stops the turn. Its tail (a message_complete) then lands on the thread
    // right after the new question went out.
    const second = bridge.handle({
      model: 'smart',
      stream: false,
      tools,
      messages: [
        sys,
        { role: 'user', content: 'write f2.txt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'Write', arguments: '{"file_path":"f2.txt"}' } }] },
        { role: 'tool', tool_call_id: 'call_2', content: 'File written' },
        { role: 'user', content: 'what text is in f2.txt?' },
      ],
    }, { sessionKey: 'sess-stale' })
    // The resumed turn: the tool_result goes out, then the turn errors.
    await until(() => ws.of('tool_result').find((p) => p.tool_call_id === 'call_2'), 'the resumed turn')
    ws.emit({ type: 'error', thread_id: ask.thread_id, payload: { message: 'Failed to save permission decision. Please try again.' } })
    const question = await until(() => ws.of('user_message').find((m) => String(m.text).startsWith('what text is in f2.txt')), 'the question turn', 15_000)
    // The stopped turn's tail, then the answer of the new turn.
    ws.emit({ type: 'message_complete', thread_id: ask.thread_id, payload: {} })
    ws.emit({ type: 'text_delta', thread_id: ask.thread_id, payload: { delta: 'STALE-OK' } })
    ws.emit({ type: 'message_complete', thread_id: ask.thread_id, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'STALE-OK')
    assert.ok(question, 'the question went out on the thread')
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
