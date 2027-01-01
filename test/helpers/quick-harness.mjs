// A bridge on a fake Quick socket, for tests that drive whole requests.
import { createNativeBridge } from '../../lib/native.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
export async function until(fn, what, ms = 20_000) {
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
    // The server answers session_connect with session_established; the
    // transport waits for that ack before it sends any user_message.
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established', payload: {} }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}
FakeSocket.open = []

export const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

// One bridge on one account, reading the shared session store.
export function harness(identity, store, { sessionBinding, textPath, status = () => 200, now, keepAliveMs, keepSettleMs, deviceWaitMs } = {}) {
  const mine = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: status() })
  globalThis.WebSocket = class extends FakeSocket {
    constructor(url) { super(url); mine.push(this) }
  }
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: store,
    identity,
    sessionBinding,
    textPath,
    ...(now ? { now } : {}),
    ...(keepAliveMs ? { keepAliveMs } : {}),
    ...(keepSettleMs ? { keepSettleMs } : {}),
    ...(deviceWaitMs ? { deviceWaitMs } : {}),
    log: (l) => { logs.push(l) },
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  return { bridge, logs, restore, sockets: () => mine }
}

// Answer every turn as it arrives, across all sockets, in order: a thread's
// priming turn, the turns a carry writes and the request turn land in order,
// and the bridge waits on each one before it sends the next. The turn that
// carries `untilText` is the request and is left unanswered here.
export async function answerTurns(s, { untilText, maxTurns = 12 } = {}) {
  const answered = new Set()
  // Turns that were already on the wire when this call started belong to an
  // earlier request: answering one again sent a second reply onto a thread
  // the bridge was waiting on for this request, and that reply ended the
  // request turn before the event the caller meant to send (an error frame).
  const baseline = new Map(s.sockets().map((ws) => [ws, ws.userMessages().length]))
  const end = Date.now() + 30_000
  while (Date.now() < end) {
    for (const ws of s.sockets()) {
      const from = baseline.get(ws) ?? 0
      for (const m of ws.userMessages().slice(from)) {
        if (answered.has(m)) continue
        // The turn is marked answered before the check: it is pushed the
        // moment the bridge sends it, and the bridge may not have parked its
        // reader yet. Marked first, the turn the caller gets back is never
        // answered here, so the caller's own event (an error frame) is the
        // first thing that turn sees.
        answered.add(m)
        if (untilText && String(m.text || '').includes(untilText)) {
          await new Promise((r) => setTimeout(r, 10))
          return { ws, tid: m.thread_id, text: m.text }
        }
        ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
        ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
    }
    await tick()
  }
  throw new Error('the request turn never arrived')
}
