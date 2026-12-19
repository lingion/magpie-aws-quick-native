// A resumed session can carry its last turn's tool results and a new question
// in the same request. The results settle the old turn on their own; the new
// question goes as a turn of its own. Attaching it to the last result as extra
// context let the model answer the old turn instead (live 2026-12-20: asked
// what f1.txt contained, the model answered with the path it had just written,
// and every later turn stayed one answer behind).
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

test('a resumed session settles its tool results before sending the new question', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const tools = [tool('Write')]
    const sys = { role: 'system', content: 'You are a test client.' }
    const first = h.bridge.handle({ model: 'smart', stream: false, tools, messages: [sys, { role: 'user', content: 'write f1.txt' }] }, { sessionKey: 'sess-resume' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('write f1.txt')), 'the request turn')
    // The turn ends with the answer: its thread is then idle and is resumed by
    // the next request (a turn closed with a call outstanding is spent).
    const reg = h.calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
    const wire = reg.capabilities[0].tools.find((t) => /Write/.test(t.name)).name
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wire, tool_call_id: 'call_1', arguments: { file_path: 'f1.txt' } } })
    ws.emit({ type: 'message_complete', thread_id: ask.thread_id, payload: { continuation_expected: true } })
    await until(() => ws.of('user_message').length >= 2, 'the request turn')
    // The first request is answered with the call; the client closes it by
    // sending the results (the resume below).
    const firstRes = await Promise.race([first, new Promise((r) => setTimeout(() => r(null), 3000))])
    if (firstRes) await firstRes.json().catch(() => {})
    // The resume: the result of the call plus a new question, in one request.
    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools,
      messages: [
        sys,
        { role: 'user', content: 'write f1.txt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Write', arguments: '{"file_path":"f1.txt"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'File written' },
        { role: 'user', content: 'what text is in f1.txt? answer with the text only' },
      ],
    }, { sessionKey: 'sess-resume' })
    // The result goes back with the real text and nothing appended.
    const result = await until(() => ws.of('tool_result').find((r) => r.tool_call_id === 'call_1'), 'the tool result')
    assert.equal(result.result.content[0].text, 'File written')
    // The old turn is settled by its own answer first.
    await new Promise((r) => setTimeout(r, 50))
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'wrote f1.txt' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    // Then the question is a turn of its own, carrying only the question.
    const q = await until(() => ws.of('user_message').find((m) => String(m.text).startsWith('what text is in f1.txt')), 'the question turn')
    assert.ok(!q.text.includes('File written'), 'the question turn does not carry the tool result')
    assert.ok(!q.text.includes('additional context'), 'the question is not attached to the tool result')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'G1-111' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'G1-111')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
