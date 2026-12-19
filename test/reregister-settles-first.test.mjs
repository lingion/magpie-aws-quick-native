// A client's tool set changes between turns of one session (Claude Code adds
// or drops a tool when an MCP server connects or a subagent runs). The thread
// is kept: the device is re-registered in place with the new list and the
// skill is loaded again in a turn of its own. That priming turn must wait for
// the previous turn to finish: sent on top of a turn still generating, it
// interleaves with its output and the model answers the old turn (live
// 2026-12-20, Claude Code: every answer was one turn behind).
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
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
  })
  return { bridge, logs, calls, restore: () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket } }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('a re-registration waits for the running turn before priming again', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const sys = { role: 'system', content: 'You are a test client.' }
    const toolsA = [tool('Write')]
    const first = h.bridge.handle({ model: 'smart', stream: false, tools: toolsA, messages: [sys, { role: 'user', content: 'write f1.txt' }] }, { sessionKey: 'sess-rereg' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('write f1.txt')), 'the request turn')
    const reg = h.calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
    const wire = reg.capabilities[0].tools.find((t) => /Write/.test(t.name)).name
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wire, tool_call_id: 'call_1', arguments: { file_path: 'f1.txt' } } })
    ws.emit({ type: 'message_complete', thread_id: ask.thread_id, payload: { continuation_expected: true } })
    const firstRes = await Promise.race([first, new Promise((r) => setTimeout(() => r(null), 3000))])
    if (firstRes) await firstRes.json().catch(() => {})

    // The next request carries the result and a new question, with one more
    // tool: the device is re-registered in place and the skill primed again.
    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: [tool('Write'), tool('Read')],
      messages: [
        sys,
        { role: 'user', content: 'write f1.txt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Write', arguments: '{"file_path":"f1.txt"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'File written' },
        { role: 'user', content: 'what text is in f1.txt?' },
      ],
    }, { sessionKey: 'sess-rereg' })
    // The re-registration lands on the same thread's device.
    await until(() => h.calls.filter((c) => c.body?.eventType === 'putOutpost').length >= 2, 'the re-registration')
    const before = ws.of('user_message').length
    // Nothing new is sent while the old turn is still generating.
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(ws.of('user_message').length, before, 'no turn is sent on top of the running one')
    // The old turn ends; only then does the priming turn go out.
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'wrote f1.txt' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const primed = await until(() => ws.of('user_message').slice(before).find((m) => String(m.text).includes('load_skill')), 'the priming turn after the settle')
    assert.equal(primed.thread_id, tid, 'the priming turn continues the same thread')
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const q = await until(() => ws.of('user_message').find((m) => String(m.text).startsWith('what text is in f1.txt?')), 'the question turn')
    assert.equal(q.thread_id, tid, 'the question continues the same thread')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ONE-111' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'ONE-111')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
