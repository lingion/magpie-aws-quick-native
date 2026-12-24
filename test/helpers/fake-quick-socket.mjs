// Fake Quick WebSocket for tests of the text path (lib/handler.mjs).

const tick = () => new Promise((r) => setTimeout(r, 1))

export async function until(fn, what, ms = 4_000) {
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

export class FakeSocket {
  static all = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.frames = []
    FakeSocket.all.push(this)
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
  stops() { return this.frames.filter((f) => f.type === 'stop_generation').map((f) => f.payload) }
  say(threadId, text) {
    this.emit({ type: 'text_delta', thread_id: threadId, payload: { delta: text } })
    this.emit({ type: 'message_complete', thread_id: threadId, payload: {} })
  }
}

/** Replace fetch and WebSocket for one test. Returns the restore function. */
export function installFakes(fetchImpl) {
  FakeSocket.all = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = fetchImpl ?? (async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
  globalThis.WebSocket = FakeSocket
  return () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
}

export function fakeOutpost(tag = 'a', deviceId = () => '') {
  return {
    direct: true,
    outpostId: async () => deviceId(),
    session: async () => ({ tenant_url: 'https://tenant.example', id_token: `token-${tag}`, ws_host: `ws-${tag}.example`, actor_arn: '' }),
  }
}

/** The n-th user message sent on any socket, in order of creation of the sockets. */
export async function userMessage(n) {
  const all = () => FakeSocket.all.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  await until(() => all().length >= n, `user message #${n}`)
  return all()[n - 1]
}
