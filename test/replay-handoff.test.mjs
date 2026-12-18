// A replay the bridge could not avoid hands its thread to the text path.
//
// The bridge replays only when the conversation's thread cannot be reached
// (its device is mid turn or gone, rebinding failed, the session had to
// restart). The replay is a full transcript, and a replayed transcript is what
// the model calls a pasted record. The thread itself is not gone: Quick keeps
// it server-side, and the text path can send a delta on it. So a replay whose
// native setup then fails passes the thread to the text path, which continues
// it instead of rendering the history a second time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

// A plain timer: the bridge's own waits unref, and an unref'd poll would let
// the loop drain while a test is still waiting on it.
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
  // A server-side drop: the peer goes away without a clean close frame, and
  // the next send fails. This is the socket that must be reconnected.
  drop() { this.readyState = 3; this.dropped = true; this.onclose?.({ code: 1006 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const TOOLS = [tool('Read')]
const SYSTEM = { role: 'system', content: 'You are a test client.' }

function harness({ failNextPut = () => false } = {}) {
  FakeSocket.open = []
  const qbsCalls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    qbsCalls.push(body)
    if (body.eventType === 'putOutpost' && failNextPut()) return { status: 503 }
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const backend = { direct: true, session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }), outpostId: async () => '' }
  const sessions = createSessionStore()
  const bridge = createNativeBridge({
    backend,
    sessions,
    identity: 'test',
    log: (l) => logs.push(l),
    textPath: (args) => handleChatCompletions({
      ...args,
      outpostMgr: { ensure: async () => backend },
      sessions,
      options: { ...args.options, identity: 'test' },
    }),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const qbs = (type) => qbsCalls.filter((c) => c.eventType === type)
  // Prime a new thread, then answer its request turn with text.
  const serveText = async (index, text = 'done') => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    return tid
  }
  return { bridge, logs, sessions, backend, serveText, restore, qbs }
}

const ask = (extra) => ({
  model: 'smart', stream: false, tools: TOOLS,
  messages: [SYSTEM, { role: 'user', content: 'read the file' }, extra.reply, { role: 'user', content: 'and now the second question' }],
})

test('a replay whose device cannot be opened continues the old thread on the text path', { timeout: 40_000 }, async () => {
  // The waits below poll with setTimeout, which unrefs: keep the loop alive.
  const keepAlive = setInterval(() => {}, 1000)
  let fail = false
  const h = harness({ failNextPut: () => fail })
  try {
    const first = h.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [SYSTEM, { role: 'user', content: 'read the file' }] })
    const tid = await h.serveText(0, 'the file says 120')
    const reply = (await (await first).json()).choices[0].message

    // The device of this thread is gone (host restart, eviction, an idle
    // close), and the rebind fails (the account's connection limit, a socket
    // that never opened): the request is replayed on a fresh thread, which is
    // the one outcome to avoid.
    const ws0 = FakeSocket.open[0]
    ws0.drop()
    await h.bridge.close()
    fail = true
    const pending = h.bridge.handle(ask({ reply }), { sessionKey: 'sess-1' })
    // The text path opens its own socket and sends the turn; the response is
    // committed only once that turn produces its first item.
    const ws1 = await until(() => FakeSocket.open[1], 'the text-path socket')
    const turns = await until(() => {
      const t = ws1.userMessages()
      return t.length >= 1 ? t : null
    }, 'the text-path turn')
    assert.equal(turns[0].thread_id, tid, 'the text path continued the original thread')
    const text = turns[0].text
    assert.ok(!/^user: read the file/m.test(text), 'the history was not rendered again')
    assert.ok(!text.includes('assistant: the file says 120'), 'the old reply was not rendered again')
    assert.ok(text.includes('and now the second question'), 'the new question rides the turn')
    assert.ok(h.logs.some((l) => l.includes('handing thread')), 'the hand-off is logged')

    // The text path answers; the store now holds the thread under the keys the
    // next request will match.
    ws1.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'it says 120' } })
    ws1.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.ok(res, 'the request was served: ' + h.logs.join(' | '))
    assert.equal(res.status, 200)
  } finally {
    clearInterval(keepAlive)
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a replay with nothing to continue keeps the native path', { timeout: 40_000 }, async () => {
  // No earlier thread for this conversation: the transcript is the only thing
  // there is, so the native path sends it and the text path is not involved.
  const h = harness({ failNextPut: () => true })
  try {
    const res = await h.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [SYSTEM, { role: 'user', content: 'a new question' }] })
    assert.equal(res, null, 'the bridge declines a fresh conversation it cannot set up')
    assert.ok(!h.logs.some((l) => l.includes('handing thread')), 'no thread was handed over')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
