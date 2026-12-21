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

// A thread whose previous turn is still generating when the client sends its
// next request must not be replayed into a new thread.
//
// Replaying writes the whole transcript into a fresh thread, and a transcript
// written that way is what the model reads as somebody else's record (the
// user's own words for it: a forwarded record). The reuse check waited
// BUSY_WAIT_MS for the old turn and then gave the thread up, so a client that
// sent a turn while the previous one was still streaming (live 2026-12-21:
// Claude Code on a long audit) got its history replayed and answered as
// pasted content. The old turn is stopped on its own thread instead, and the
// request continues there.
test('a thread still generating at the deadline is stopped and continued, never replayed', { timeout: 60_000 }, async () => {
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
    busyWaitMs: 900,
  })
  let pump
  try {
    const tools = [tool('Write')]
    const sys = { role: 'system', content: 'You are a test client.' }
    // The first turn ends with a tool call and the client never sends its
    // result: the thread is stored with the call pending, so the next request
    // resumes it.
    const first = bridge.handle({ model: 'smart', stream: false, tools, messages: [sys, { role: 'user', content: 'write f1.txt' }] }, { sessionKey: 'sess-stuck' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('write f1.txt')), 'the request turn')
    const wires = await until(() => {
      const reg = calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
      return reg && reg.capabilities[0].tools.find((t) => /Write/.test(t.name))?.name
    }, 'the registered tool name')
    // The old turn ends with its call, and the client leaves that call
    // unanswered: the thread waits for its result (not generating yet), then
    // starts generating again while the next request arrives.
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wires, tool_call_id: 'call_1', arguments: { file_path: 'f1.txt' } } })
    const firstRes = await Promise.race([first, new Promise((r) => setTimeout(() => r(null), 4000))])
    if (firstRes) await firstRes.json().catch(() => {})
    // The old turn comes back to life and streams without ever ending.
    pump = setInterval(() => ws.emit({ type: 'thinking_delta', thread_id: ask.thread_id, payload: { delta: '.' } }), 250)
    const second = bridge.handle({
      model: 'smart',
      stream: false,
      tools,
      messages: [
        sys,
        { role: 'user', content: 'write f1.txt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Write', arguments: '{"file_path":"f1.txt"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'File written' },
        { role: 'user', content: 'now also write f2.txt' },
      ],
    }, { sessionKey: 'sess-stuck' })
    const next = await until(() => ws.of('user_message').find((m) => String(m.text).includes('now also write f2.txt')), 'the new question', 20_000)
    assert.equal(next.thread_id, ask.thread_id, 'the new question continues the same thread')
    assert.ok(!logs.some((l) => /replaying into a new thread/.test(l)), 'the transcript was not replayed into a new thread')
    assert.ok(ws.of('stop_generation').some((p) => p.thread_id === ask.thread_id), 'the old turn is stopped on its own thread')
    clearInterval(pump)
    pump = null
    ws.emit({ type: 'text_delta', thread_id: ask.thread_id, payload: { delta: 'F2-DONE' } })
    ws.emit({ type: 'message_complete', thread_id: ask.thread_id, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'F2-DONE')
  } catch (e) {
    console.log('LOGS:\n' + logs.join('\n'))
    throw e
  } finally {
    if (pump) clearInterval(pump)
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
