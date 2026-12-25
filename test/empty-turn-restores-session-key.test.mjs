// An empty turn must not cost the conversation its session-keyed thread.
//
// The session-keyed entry is the only match left when the client rewrites the
// head of its history on resume (Claude Code re-emits its environment and
// reminder blocks). The entry is taken when used and written back when the
// turn produces something. A turn that ends with no text and no tool call is
// reported as an error and stores nothing, and before the fix it also left the
// taken keys claimed: the session id then matched nothing for the rest of the
// session, every request replayed its whole transcript, and the model answered
// that context as somebody else's record (live Claude Code, 2026-12-19:
// `sid=miss` stayed miss from one empty turn to the end).
//
// Locks: after an empty turn, the next request with the same session id and a
// rewritten history still resumes the thread it had, with only its new
// message, and the history is not handed over again.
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
  static all() { return FakeSocket.open.flatMap((s) => s.userMessages()) }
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
const TOOLS = [tool('Read')]
const request = (messages) => ({ model: 'smart', stream: false, tools: TOOLS, messages })

test('an empty turn keeps the session-keyed thread for the next request', { timeout: 40_000 }, async () => {
  const h = harness()
  try {
    // 1. A complete turn stores the thread under the session id.
    const first = h.bridge.handle(request([
      { role: 'system', content: 'You are a test client.' },
      { role: 'user', content: 'read the file' },
    ]), { sessionKey: 'sess-empty' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await h.primeAndWait(ws)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'the file says 120' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.content, 'the file says 120')

    // 2. The next turn ends with nothing at all: an error for the client, and
    //    nothing added to the thread.
    const history = [
      { role: 'system', content: 'You are a test client.' },
      { role: 'user', content: 'read the file' },
      reply,
    ]
    const second = h.bridge.handle(request([...history, { role: 'user', content: 'now count the lines' }]), { sessionKey: 'sess-empty' })
    await until(() => ws.userMessages().length >= 3, 'the second turn')
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second
    assert.ok(res, 'answered here, not handed to the text-convention handler')
    assert.ok(res.status >= 400, 'the empty turn reaches the client as an error')

    // 3. The client retries with the head of its history rewritten (the
    //    environment block Claude Code re-emits on resume), so only the
    //    session id can identify the conversation. It must continue the
    //    thread it had, with only its new message — nothing replayed.
    const third = h.bridge.handle(request([
      { role: 'system', content: 'You are a test client. Environment: macOS 15.' },
      { role: 'user', content: 'read the file' },
      reply,
      { role: 'user', content: 'now count the lines' },
    ]), { sessionKey: 'sess-empty' })
    await until(() => FakeSocket.all().length >= 4, 'the retried turn')
    const retried = FakeSocket.all()[3]
    assert.equal(retried.thread_id, tid, 'the retry runs on the thread the conversation already had')
    assert.match(retried.text, /now count the lines/, 'the new message is sent')
    assert.doesNotMatch(retried.text, /read the file/, 'the old history is not replayed')
    assert.ok(h.logs.some((l) => l.includes('by session id')), 'the thread was resumed by session id')
    assert.ok(!h.logs.some((l) => l.includes('as a work log')), 'nothing was replayed')
    const socket = FakeSocket.socketOf?.(4) ?? FakeSocket.open[FakeSocket.open.length - 1]
    socket.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'twelve lines' } })
    socket.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await third
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
