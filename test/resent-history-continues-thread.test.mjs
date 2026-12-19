// A client that times out and resends the exact history it already had (no
// new message after its last assistant turn) must continue the thread it was
// on. Replaying that history into a new thread is what the model reads as a
// forwarded record; waiting on a turn that already ended, then asking the last
// question again, is the answer that request asked for (live 2026-12-20,
// Claude Code: the resend of a turn whose answer arrived late replayed the
// whole session).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
async function until(fn, what, ms = 40_000) {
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
  })
  return { bridge, logs, restore: () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket } }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const TOOLS = [tool('Read')]
const sys = { role: 'system', content: 'You are a test client.' }

test('a resent history with nothing new continues the thread instead of replaying', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [sys, { role: 'user', content: 'what is in a.txt?' }],
    }, { sessionKey: 'sess-resend' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.userMessages()[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    // The answer arrives and the turn ends, but the client had already timed
    // out: it now resends exactly the history it had, with nothing new.
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'the file says hi' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await first).json()).choices[0].message

    const second = h.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [sys, { role: 'user', content: 'what is in a.txt?' }, reply],
    }, { sessionKey: 'sess-resend' })
    // No new socket: the thread keeps its device.
    await until(() => h.logs.some((l) => l.includes('resuming thread') && l.includes('by session id')), 'the resend to continue the thread')
    assert.equal(FakeSocket.open.length, 1, 'no new device was opened')
    assert.ok(!h.logs.some((l) => l.includes('replaying into a new thread')), 'the history was not replayed')
    // The turn it waited on had already ended, so the last question is asked
    // again on the same thread.
    await until(() => ws.userMessages().find((m) => String(m.text).startsWith('what is in a.txt?')), 'the last question asked again')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'the file says hi' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'the file says hi')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
