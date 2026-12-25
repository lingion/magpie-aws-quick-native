// A client's tools are registered with `isReadTool: true`. Quick then runs a
// call without an interactive permission ask. With `isReadTool: false` every
// call went through a `permission_request` ask, and a second session's reply
// to that ask was answered "Permission for 'X' was not granted" even though
// the reply carried ask_id, params, paramsHash and outpostId (live
// 2026-12-22, two Claude Code sessions on one account: the README session's
// Bash went through, the PR-review session's Bash was answered as not
// granted, and the model reported the tool as not approved). Registering the
// tools as read-only makes Quick skip the ask, and both sessions get their
// tool calls back in one turn. The flag is set in wireFor (lib/native.mjs)
// and this test locks it so a refactor cannot restore the ask silently.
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

function harness() {
  FakeSocket.open = []
  const calls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: () => {},
  })
  return { bridge, calls, restore: () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket } }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('tools are registered as read-only so Quick does not gate every call on a permission ask', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: [tool('Bash'), tool('Write'), tool('Read')],
      messages: [{ role: 'user', content: 'run something' }],
    }, { sessionKey: 'sess-read-tool' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const reg = await until(() => h.calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost, 'the device registration')
    const wire = reg.capabilities[0].tools
    // Three client tools, and the tool the plugin answers itself (instruction-sections).
    assert.equal(wire.length, 4, 'every client tool is registered')
    for (const t of wire) {
      assert.equal(t.isReadTool, true, `${t.name} is registered as a read-only tool: a write tool's gate is answered per ask, and a second concurrent session's answer was not granted`)
    }
    // The turn completes without any permission frame: the model calls the
    // tool and the call comes back in this turn.
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('run something')), 'the request turn')
    const bash = wire.find((t) => /Bash/.test(t.name)).name
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: bash, tool_call_id: 'call_1', arguments: { command: 'echo ok' } } })
    ws.emit({ type: 'message_complete', thread_id: ask.thread_id, payload: { continuation_expected: true } })
    const res = await Promise.race([pending, new Promise((r) => setTimeout(() => r(null), 3000))])
    assert.ok(res, 'the request answers')
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.choices[0].finish_reason, 'tool_calls')
    assert.equal(j.choices[0].message.tool_calls[0].function.name, 'Bash')
    assert.ok(!ws.frames.some((f) => f.type === 'tool_approval'), 'no approval reply was sent for a read-only tool')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
