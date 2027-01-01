// Live 2026-12-28: a first-turn session_connect hit the account's own
// connection limit (Quick's LimitExceededException over the error-stream
// frame, not a socket-level failure). Both capacity waits ran out and the
// request fell back to the text-convention path, which has no device and is
// where the model starts to claim the machine is offline. 29 sessions did
// this on one day. The fix: once the waits are exhausted, answer 429 so the
// installation's next account serves the request, instead of falling back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

// ---- same AWS event-stream frame builder as test/native-bridge-fault.test.mjs ----
function header(name, value) {
  const n = Buffer.from(name)
  const v = Buffer.from(value)
  return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7, v.length >> 8, v.length & 255]), v])
}
function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const headers = Buffer.concat([header(':event-type', 'rawOutputEvent'), header(':message-type', 'event')])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}
// An AWS event-stream *error* frame (:message-type=error), as the real
// LimitExceededException frame arrives — distinct from the rawOutputEvent
// frames above. See lib/quickws.mjs _onEsMessage's mt === 'error' branch.
function errorFrame(code, message) {
  const headers = Buffer.concat([header(':message-type', 'error'), header(':error-code', code), header(':error-message', message)])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, Buffer.alloc(4)])
}

const LIMIT_MSG = '{"Message":"Too many active connections. Maximum allowed: 5"}'

// A socket whose handshake always answers session_connect with a
// LimitExceededException error frame instead of session_established — the
// real-world shape (connection opens fine; the server refuses capacity
// during the session handshake), not a socket-constructor failure.
class LimitSocket {
  static open = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    LimitSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    if (evt.type === 'session_connect') {
      setImmediate(() => this.onmessage?.({ data: errorFrame('LimitExceededException', LIMIT_MSG) }))
    }
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
}

// A socket whose setup fails for an unrelated reason (login 403) — the
// control case: answered 503 once the wait for the device is over, never as
// the account's limit.
class ForbiddenSocket {
  static open = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    ForbiddenSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    if (evt.type === 'session_connect') {
      setImmediate(() => this.onmessage?.({ data: errorFrame('AccessDeniedException', '{"Message":"403 login required"}') }))
    }
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
}

function harness(SocketClass, { deviceWaitMs } = {}) {
  SocketClass.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = SocketClass
  const logs = []
  let textPathCalls = 0
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    ...(deviceWaitMs ? { deviceWaitMs } : {}),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
    textPath: async () => { textPathCalls++; return { status: 200, json: async () => ({ choices: [{ message: { content: 'text path' } }] }) } },
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  return { bridge, logs, restore, textPathCalls: () => textPathCalls }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text) => ({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: text }] })

test('a first-turn connection-limit error frame answers 429 once the capacity waits are exhausted, not the text path', { timeout: 30_000 }, async () => {
  const h = harness(LimitSocket)
  try {
    const res = await h.bridge.handle(request('read the file'))
    assert.ok(res, 'the bridge answered directly instead of falling back (res === null)')
    assert.equal(res.status, 429)
    const out = await res.json()
    assert.equal(out.error?.type, 'rate_limit_error')
    assert.equal(h.textPathCalls(), 0, 'the text-convention path was never invoked')
    assert.ok(h.logs.some((l) => /this account is at its connection limit; answering 429 so another account serves/.test(l)), 'the 429 log line is present')
    assert.ok(!h.logs.some((l) => /falling back/.test(l)), 'no fallback log line')
    assert.ok(LimitSocket.open.length >= 2, 'both capacity waits were used before giving up')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a setup failure for an unrelated reason is answered 503, not as the connection limit', { timeout: 30_000 }, async () => {
  const h = harness(ForbiddenSocket, { deviceWaitMs: 800 })
  try {
    const res = await h.bridge.handle(request('read the file'))
    assert.equal(res?.status, 503)
    assert.equal(h.textPathCalls(), 0, 'nothing was sent without a device')
    assert.ok(!h.logs.some((l) => /answering 429 so another account serves/.test(l)))
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
