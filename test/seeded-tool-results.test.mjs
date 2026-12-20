// A history written into a new thread keeps what really happened.
//
// The conversation is replayed as turns of the thread (seedHistory). A turn
// that ran tools is written as the calls it made, and each call is closed with
// the result the client recorded for it. Before, every call was closed with
// the word "ok" and the recorded results were written into the turn text as a
// "[tool result]" block; a live session moved from another model to aws-quick
// answered the next request by restating that block ("the first write
// confirmed success; the other two returned the terse ok seen earlier for this
// session") instead of using the results as what its own calls returned.
//
// Locks: a seeded call gets the matching recorded result, the assistant's own
// text is never written as a user turn, and the request turn carries only the
// newest user message.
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
  texts() { return this.userMessages().map((p) => String(p?.text ?? '')) }
  results() { return this.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload) }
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
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  return { bridge, logs, restore, calls }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('a replayed tool call is closed with the result the client recorded for it', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const tools = [tool('Write'), tool('Read')]
    // The history another model left: a user turn, its answer that made two
    // writes with their results, the answer's own text, and the new request.
    const history = [
      { role: 'user', content: 'create the three files with the Write tool' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'Write', arguments: '{"file_path":"notes/alpha.txt","content":"ALPHA-7731"}' } },
        { id: 'call_b', type: 'function', function: { name: 'Write', arguments: '{"file_path":"notes/beta.txt","content":"BETA-4410"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_a', content: 'File created successfully at: notes/alpha.txt' },
      { role: 'tool', tool_call_id: 'call_b', content: 'File created successfully at: notes/beta.txt' },
      { role: 'assistant', content: 'notes/alpha.txt notes/beta.txt notes/gamma.txt' },
      { role: 'user', content: 'What token did you write into alpha.txt? Answer with the token only.' },
    ]
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools, messages: history }, { sessionKey: 'sess-seed' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    // Priming turn.
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    // The history is written as the user's own turns only; the model answers
    // each one itself. Nothing the model said or called is written as a user
    // turn: that is what a session read as "pasted tool-call text".
    const written = await until(() => ws.userMessages().find((m) => String(m.text).includes('create the three files')), 'the written history turn')
    assert.ok(!written.text.includes('File created successfully'), 'the recorded results are not written into the turn text')
    assert.ok(!written.text.includes('notes/alpha.txt notes/beta.txt notes/gamma.txt'), 'the earlier answer is not written as a user turn')
    const reg = h.calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
    const wire = reg.capabilities[0].tools.find((t) => /Write/.test(t.name)).name
    // The model answers the written turn with the same calls; each is closed
    // with the result the client recorded for that tool.
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: wire, tool_call_id: 'm1', arguments: { file_path: 'notes/alpha.txt', content: 'ALPHA-7731' } } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const result = await until(() => ws.results()[0], 'the result of the replayed call')
    assert.equal(result.result.content[0].text, 'File created successfully at: notes/alpha.txt')
    let ask
    for (let i = 0; i < 8 && !ask; i++) {
      ask = ws.userMessages().find((m) => String(m.text).includes('What token did you write'))
      if (ask) break
      ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(ask, 'the request turn arrived')
    assert.equal(ask.text.trim().startsWith('What token did you write into alpha.txt?'), true, 'the request turn carries the newest message')
    assert.ok(!ws.userMessages().some((m) => String(m.text).includes('[called tool')), 'no call record is written as a user turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ALPHA-7731' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'ALPHA-7731')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a replayed call gets the result of the call that asked the same thing, even when the client recorded the results out of order', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const tools = [tool('mcp__concord__update_work'), tool('mcp__concord__start_work'), tool('Bash')]
    // The history another model left, the way the client recorded it: the
    // result of the update came back before start_work's. Two different tools,
    // so a lookup by name alone found no result for update and handed it
    // start_work's ("bare ok" for a call whose real result was an update).
    const history = [
      { role: 'user', content: 'start the work and list the directory' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'mcp__concord__start_work', arguments: '{"task":"port the desktop app","files":["src/main.ts"]}' } },
        { id: 'call_b', type: 'function', function: { name: 'mcp__concord__update_work', arguments: '{"status":"in_progress","note":"ported the window"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_b', content: 'work updated; status in_progress' },
      { role: 'tool', tool_call_id: 'call_a', content: 'agent registered; claimed src/main.ts' },
      { role: 'assistant', content: 'both tasks are registered' },
      { role: 'user', content: 'Which file did the first call claim? Answer with the path only.' },
    ]
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools, messages: history }, { sessionKey: 'sess-order' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().find((m) => String(m.text).includes('start the work and list')), 'the written history turn')
    const reg = h.calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
    const wire = (re) => (reg.capabilities[0].tools.find((t) => re.test(t.name)) ?? reg.capabilities[0].tools[0]).name
    // The model answers the written turn by making both calls, in the order
    // it chose.
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: wire(/update_wor/), tool_call_id: 'm1', arguments: { status: 'in_progress', note: 'ported the window' } } })
    const first = await until(() => ws.results()[0], 'the first replayed result')
    assert.equal(first.result.content[0].text, 'work updated; status in_progress')
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: wire(/start_work/), tool_call_id: 'm2', arguments: { task: 'port the desktop app', files: ['src/main.ts'] } } })
    const second = await until(() => ws.results()[1], 'the second replayed result')
    assert.equal(second.result.content[0].text, 'agent registered; claimed src/main.ts')
    await new Promise((r) => setTimeout(r, 50))
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await new Promise((r) => setTimeout(r, 100))
    let ask
    for (let i = 0; i < 8 && !ask; i++) {
      ask = ws.userMessages().find((m) => String(m.text).includes('Which file did the first call'))
      if (ask) break
      ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(ask, 'the request turn arrived')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: "src/main.ts" } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.equal(res.status, 200, `status ${res.status}: ${h.logs.slice(-6).join(' | ')}`)
    assert.equal((await res.json()).choices[0].message.content, "src/main.ts")
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a call of a second tool is never answered with the first tool result', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const tools = [tool('Write'), tool('Read')]
    // A history with a read whose result the client recorded, and a request
    // for another read that has none. A lookup that falls back to the first
    // recorded result of any tool hands the second read the first one's file,
    // and the model reads a file it never opened.
    const history = [
      { role: 'user', content: 'Write notes/a.txt with KAPPA-1' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'r_old', type: 'function', function: { name: 'Read', arguments: '{"file_path":"notes/a.txt"}' } },
      ] },
      { role: 'tool', tool_call_id: 'r_old', content: '1→KAPPA-1' },
      { role: 'assistant', content: 'The file holds KAPPA-1.' },
      { role: 'user', content: 'Read notes/b.txt too' },
    ]
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools, messages: history }, { sessionKey: 'sess-crossname' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.texts().find((m) => m.includes('Write notes/a.txt')), 'the written history turn')
    const reg = h.calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
    const wireOf = (re) => (reg.capabilities[0].tools.find((t) => re.test(t.name)) ?? reg.capabilities[0].tools[0]).name
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: wireOf(/Read/), tool_call_id: 's1', arguments: { file_path: 'notes/a.txt' } } })
    const seeded = await until(() => ws.results()[0], 'the replayed read result')
    assert.equal(seeded.result.content[0].text, '1→KAPPA-1')
    // The same tool, another file, no result recorded for it.
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: wireOf(/Read/), tool_call_id: 's2', arguments: { file_path: 'notes/b.txt' } } })
    const second = await until(() => ws.results()[1], 'the second read result')
    assert.ok(!/KAPPA-1/.test(second.result.content[0].text), `a read of another file got the first read's content: ${second.result.content[0].text}`)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
