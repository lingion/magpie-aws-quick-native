// A request that carries the results of its last tool call and nothing else
// is waiting for that turn's answer. The answer arrives on the same thread.
// Settling first consumed it (the wait reads the text and throws it away),
// nothing was sent, and the client waited on an idle socket until it
// cancelled the request (live 2026-12-20, every second turn).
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
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  of(type) { return this.frames.filter((f) => f.type === type).map((f) => f.payload) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('a request carrying only the tool results delivers that turn\'s answer', { timeout: 30_000 }, async () => {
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
    busyWaitMs: 20_000,
  })
  try {
    const tools = [tool('Write')]
    const sys = { role: 'system', content: 'You are a test client.' }
    const first = bridge.handle({ model: 'smart', stream: false, tools, messages: [sys, { role: 'user', content: 'write f1.txt' }] }, { sessionKey: 'sess-results' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('write f1.txt')), 'the request turn')
    const wires = await until(() => {
      const reg = calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
      return reg && reg.capabilities[0].tools.find((t) => /Write/.test(t.name))?.name
    }, 'the registered tool name')
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wires, tool_call_id: 'call_1', arguments: { file_path: 'f1.txt' } } })
    const firstRes = await Promise.race([first, new Promise((r) => setTimeout(() => r(null), 5000))])
    if (firstRes) await firstRes.json().catch(() => {})
    // Only the result: no new user message after it.
    const second = bridge.handle({
      model: 'smart',
      stream: false,
      tools,
      messages: [
        sys,
        { role: 'user', content: 'write f1.txt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Write', arguments: '{"file_path":"f1.txt"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'File written' },
      ],
    }, { sessionKey: 'sess-results' })
    // The result goes in, and the turn answers it.
    await until(() => ws.of('tool_result').find((p) => p.tool_call_id === 'call_1'), 'the result on the thread', 10_000)
    ws.emit({ type: 'text_delta', thread_id: ask.thread_id, payload: { delta: 'W1-333' } })
    ws.emit({ type: 'message_complete', thread_id: ask.thread_id, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'W1-333')
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
