// Review locks for magpie-community/plugins#2307 (maintainer review, 2026-12-10):
//
// 1. Nothing sent to Amazon may name the gateway. The device name is stored
//    on the user's Quick account (putOutpost) and repeated in the routing
//    text inside the application instruction channel; the upstream plugin
//    sends no such string, so a vendor-bound request that carries it marks
//    the account as running a third-party client.
// 2. The client identity (surfaceType / appVersion) must be the one the
//    upstream plugin sends on the same OAuth session, taken from upstream
//    itself so it stays in step when upstream bumps it. One account showing
//    up as two different desktop clients is exactly the mismatch the review
//    flagged (we had MAC/1.2.4308 against upstream's WINDOWS/1.2.4660).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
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
    this.sent = [] // every raw outer frame, as sent on the wire
    this.frames = []
    FakeSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const raw = Buffer.from(data).toString('utf8')
    this.sent.push(raw)
    const outer = JSON.parse(raw)
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

// Captures everything that would leave for Amazon: qbs HTTP calls (url +
// body), the socket URL, and every socket frame. The fake fetch is shared
// across harnesses so a second bridge instance (restart test) is observed
// by the same capture. `bridgeOpts` adds options to createNativeBridge;
// `identity` names the bridge (device-slot reuse).
const http = []
let installed = null
function harness({ bridgeOpts = {}, identity = 'test' } = {}) {
  FakeSocket.open = []
  if (!installed) {
    installed = { fetch: globalThis.fetch, socket: globalThis.WebSocket }
    globalThis.fetch = async (url, init) => {
      http.push({ url: String(url), body: String(init.body) })
      return { status: 200 }
    }
    globalThis.WebSocket = FakeSocket
  }
  globalThis.WebSocket = FakeSocket
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '', device_id: 'vendor-identity-host' }) },
    sessions: createSessionStore(),
    identity,
    ...bridgeOpts,
  })
  const restore = () => {
    if (installed) {
      globalThis.fetch = installed.fetch
      globalThis.WebSocket = installed.socket
      installed = null
    }
  }
  const serve = async (index) => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    return ws
  }
  const vendorTraffic = () => [
    ...http.map((c) => `${c.url}\n${c.body}`),
    ...FakeSocket.open.map((ws) => ws.url),
    ...FakeSocket.open.flatMap((ws) => ws.sent),
  ].join('\n')
  const outposts = () => http.filter((c) => c.body.includes('"putOutpost"')).map((c) => JSON.parse(c.body).eventBody.putOutpost)
  return { bridge, http, serve, restore, vendorTraffic, outposts }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, tools) => ({ model: 'smart', stream: false, tools, messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: text }] })

// The upstream plugin's current identity, read from the installed upstream
// source (the same place the implementation must take it from).
function upstreamIdentity() {
  const src = readFileSync(fileURLToPath(new URL('../lib/handler.mjs', import.meta.url).href), 'utf8')
  return {
    surface: /const SURFACE = '([^']+)'/.exec(src)?.[1],
    appVersion: /const APP_VERSION = '([^']+)'/.exec(src)?.[1],
  }
}

test('no vendor-bound request names the gateway', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0)
    await pending
    const traffic = h.vendorTraffic()
    assert.ok(traffic.length > 0, 'the run produced vendor-bound traffic')
    assert.ok(!/magpie/i.test(traffic), 'device name, routing text and every frame stay neutral')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// The surface describes the machine the tools run on, so it follows the host
// platform (surfaceFor) instead of the vendor's Windows default: announcing
// Windows on a Mac made the client's own macOS history read as an environment
// mismatch and the model refused the session (2026-12-18). The version number
// still follows upstream, which is what the server checks.
test('the wire carries the host surface and the upstream app version', async () => {
  const { surfaceFor } = await import('../lib/native.mjs')
  const want = { ...upstreamIdentity(), surface: surfaceFor(process.platform) }
  assert.ok(want.surface && want.appVersion, 'upstream constants were readable')
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    const ws = await h.serve(0)
    await pending

    const url = new URL(ws.url)
    assert.equal(url.searchParams.get('surfaceType'), want.surface, 'socket URL surface matches upstream')
    const connect = ws.frames.find((f) => f.type === 'session_connect' && f.payload.session_id)
    assert.equal(connect.payload.surfaceType, want.surface, 'session_connect surface matches upstream')
    assert.equal(connect.payload.appVersion, want.appVersion, 'session_connect version matches upstream')
    for (const p of ws.userMessages()) {
      assert.equal(p.surfaceType, want.surface, 'user_message surface matches upstream')
      assert.equal(p.appVersion, want.appVersion, 'user_message version matches upstream')
    }
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('the identity reader follows upstream when upstream bumps its constants', { timeout: 30_000 }, async () => {
  const { clientIdentityFrom } = await import('../lib/native.mjs')
  assert.equal(typeof clientIdentityFrom, 'function', 'the bridge exports its identity reader')
  const bumped = "const SURFACE = 'QUICK_WORK_DESKTOP_WINDOWS'\nconst APP_VERSION = '1.2.9999'\n"
  assert.deepEqual(clientIdentityFrom(bumped), { surface: 'QUICK_WORK_DESKTOP_WINDOWS', appVersion: '1.2.9999' })
  assert.equal(clientIdentityFrom('no constants here'), null, 'a layout without the constants is reported, not guessed')
})

test('qbs calls go through the injected fetchImpl, not the global fetch', { timeout: 30_000 }, async () => {
  const seen = []
  const injected = async (url, init) => { seen.push(String(url)); return { status: 200 } }
  const h = harness({ bridgeOpts: { fetchImpl: injected } })
  const mark = http.length
  try {
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0)
    await pending
    assert.ok(seen.some((u) => u.includes('/qbs-event')), 'registration used the injected fetch')
    assert.equal(http.length - mark, 0, 'the global fetch was never called')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a restarted bridge reuses the same account device ids instead of leaving new registrations', { timeout: 30_000 }, async () => {
  const h1 = harness({ identity: 'same-account' })
  const mark1 = http.length
  let first
  try {
    const pending = h1.bridge.handle(request('read the file', [tool('Read')]), { sessionKey: 'sess-abcdef' })
    await h1.serve(0)
    await pending
    first = http.slice(mark1).filter((c) => c.body.includes('"putOutpost"')).map((c) => JSON.parse(c.body).eventBody.putOutpost.outpostId)
  } finally {
    await h1.bridge.close().catch(() => {})
  }
  const mark = http.length
  FakeSocket.open = []
  const h2 = harness({ identity: 'same-account' })
  try {
    const pending = h2.bridge.handle(request('read the file', [tool('Read')]), { sessionKey: 'sess-abcdef' })
    await h2.serve(0)
    await pending
    const second = http.slice(mark).filter((c) => c.body.includes('"putOutpost"')).map((c) => JSON.parse(c.body).eventBody.putOutpost.outpostId)
    assert.equal(first.length, 1)
    assert.deepEqual(second, first, 'the second run registers under the same device id (upsert), not a fresh one')
  } finally {
    await h2.bridge.close().catch(() => {})
    h2.restore()
  }
})
