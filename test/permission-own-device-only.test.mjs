// A permission ask is answered only for this device's own tools.
//
// Quick asks with the callable name the model used, which carries the device
// number it resolved the call on (`QuickWay_Client_3_quickway__<hash>_Bash`).
// The check used to accept any name that merely contained this device's wire
// name, so a call made on another device was approved here (reproduced
// 2026-12-22). It now has to name exactly a wire name this device registered.
//
// Quick's own prefix is not part of that name, so a name it prefixed must
// still be recognised: the tests below pin both directions.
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
  // A reply frame carries its fields at the top level (the live dump shows
  // {"type":"tool_approval","connectorId":…,"actionId":…}), a request frame
  // carries them under payload; returning the frame itself serves both.
  of(type) { return this.frames.filter((f) => f.type === type) }
  field(type, name) { return this.of(type).map((f) => f[name] ?? f.payload?.[name]) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

async function opened() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const calls = []
  globalThis.fetch = async (url, init) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: () => {},
  })
  const pending = bridge.handle({
    model: 'smart', stream: false, tools: [tool('Bash')],
    messages: [{ role: 'user', content: 'run something' }],
  }, { sessionKey: 'sess-perm' })
  pending.catch(() => {})
  const ws = await until(() => FakeSocket.open[0], 'socket')
  const reg = await until(() => calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost, 'the registration')
  const wire = reg.capabilities[0].tools[0].name
  const tid = await until(() => ws.of('user_message')[0]?.payload, 'the priming turn').thread_id
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await until(() => ws.of('user_message').find((m) => String(m.payload?.text).includes('run something')), 'the request turn')
  return {
    ws, wire, pending,
    restore: () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket },
    close: () => bridge.close().catch(() => {}),
  }
}

const ask = (action, outpost) => ({
  type: 'permission_request',
  payload: {
    connectorId: 'mcp__quickway', actionId: action, outpost_id: outpost,
    ask_id: `ask-${action.length}`, params_hash: 'h', available_scopes: ['ALLOW_ONCE'],
  },
})

test('a call made on another device is denied, not approved here', { timeout: 30_000 }, async () => {
  const h = await opened()
  try {
    h.ws.emit(ask(`QuickWay_Client_3_${h.wire}`, 'other-device'))
    const reply = await until(() => h.ws.field('permission_denied', 'actionId')[0], 'a denial')
    assert.equal(reply, `QuickWay_Client_3_${h.wire}`)
    assert.equal(h.ws.of('tool_approval').length, 0, 'another device\'s call must not be approved by this one')
  } finally {
    await h.close()
    h.restore()
  }
})

test('a call naming this device\'s wire name is approved', { timeout: 30_000 }, async () => {
  const h = await opened()
  try {
    h.ws.emit(ask(h.wire, 'this-device'))
    const reply = await until(() => h.ws.field('tool_approval', 'actionId')[0], 'an approval')
    assert.equal(reply, h.wire)
  } finally {
    await h.close()
    h.restore()
  }
})
