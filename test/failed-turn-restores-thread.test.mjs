// A turn that fails must not cost the conversation its thread.
//
// Matching a request to its thread claims the entry so two requests cannot
// append to one thread. The native bridge then threw the claim away with the
// failed turn, while the text-convention handler puts it back. One failure —
// a stream error, a socket drop, an empty turn — therefore lost the thread,
// and the next request matched nothing and replayed the whole transcript,
// which the model answers as somebody else's record (live Claude Code
// session, 2026-12-19: a 513-message session replayed, the replay was cut at
// 11 of 40 turns by its time budget, and the next request replayed again).
//
// Locks: a conversation that already has a thread keeps it across a failed
// turn; the retry continues that thread with only its new message.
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
  // Every user turn of the conversation, across every device the bridge
  // opened for it (a failed turn closes its device; the retry rebinds).
  static all() { return FakeSocket.open.flatMap((s) => s.userMessages()) }
  // The socket that carried the conversation's n-th user turn: a failed turn
  // closes its device, so the retry's turns arrive on a newer one.
  static socketOf(n) {
    let seen = 0
    for (const s of FakeSocket.open) {
      seen += s.userMessages().length
      if (seen >= n) return s
    }
    return undefined
  }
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
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  // The priming turn loads the skill; the request turn then arrives. Called
  // on a socket that has just opened, so the priming turn is that socket's
  // first message whether or not it is already there when the test first
  // looks. Counting from what has arrived so far would, when the bridge got
  // there first, wait for a second message that only comes after the reply
  // sent below.
  const primeAndWait = async (ws) => {
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    return tid
  }
  return { bridge, logs, restore, primeAndWait }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const FILTER = "The model's content filter stopped this reply. Rephrase, or start a new chat."

test('a failed turn keeps the conversation’s thread for the retry', { timeout: 40_000 }, async () => {
  const h = harness()
  try {
    // 1. A complete turn stores the thread.
    const first = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: 'first request' }] })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await h.primeAndWait(ws)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'first answer' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.content, 'first answer')

    // 2. The next turn is claimed and then stopped by Quick's check. Nothing
    //    was added to the thread, so the thread is still where the client
    //    left it.
    const history = [{ role: 'user', content: 'first request' }, reply]
    const second = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [...history, { role: 'user', content: 'second request' }] })
    await until(() => ws.userMessages().length >= 3, 'the second turn')
    ws.emit({ type: 'guardrail_blocked', thread_id: tid, payload: { message: FILTER } })
    const res = await second
    assert.ok(res, 'answered here, not handed to the text-convention handler')
    assert.ok(res.status >= 400, 'the failed turn reaches the client as an error')

    // 3. The client retries the same request. It must continue the thread it
    //    already had, with only its new message — not replay the history.
    const third = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [...history, { role: 'user', content: 'second request' }] })
    await until(() => FakeSocket.all().length >= 4, 'the retried turn')
    const retried = FakeSocket.all()[3]
    assert.equal(retried.thread_id, tid, 'the retry runs on the thread the conversation already had')
    assert.equal(retried.text.trim(), 'second request', 'only the new message is sent')
    assert.ok(h.logs.some((l) => l.includes('continued thread')), 'the thread was continued')
    assert.ok(!h.logs.some((l) => l.includes('replaying into a new thread')), 'nothing was replayed')
    const retrySocket = FakeSocket.socketOf(4)
    assert.ok(retrySocket, 'the retry reached a device')
    retrySocket.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'second answer' } })
    retrySocket.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await third
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
