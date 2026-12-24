// Antigravity sends no session id: its history is all there is to find the
// thread by. Live 2026-12-23 every step opened a new thread, because a thread's
// first record was still waiting in memory when the host was replaced, and
// because nothing was left once the exact match failed.
//
// Locks:
//  - a finished turn is on disk before the client can answer it;
//  - without a session id, results for the thread's own calls, or its reply
//    after the same three messages, continue it although the system text changed;
//  - another chat, another account's record and a retold history do not.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore, sessionRecord } from '../lib/sessions.mjs'

async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 1))
  }
  throw new Error(`timed out waiting for ${what}`)
}
function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => Buffer.concat([Buffer.from([name.length]), Buffer.from(name), Buffer.from([7, value.length >> 8, value.length & 255]), Buffer.from(value)])
  const headers = Buffer.concat([header(':event-type', 'rawOutputEvent'), header(':message-type', 'event')])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}
let open = []
class FakeSocket {
  constructor() {
    this.readyState = 1
    this.frames = []
    this.seen = 0
    open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const evt = JSON.parse(Buffer.from(JSON.parse(Buffer.from(data).toString('utf8')).payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
}
const TOOLS = [{ type: 'function', function: { name: 'shell', description: 'run a command', parameters: { type: 'object', properties: {} } } }]
const sys = (n = 1) => ({ role: 'system', content: `You are a coding agent. Rules, revision ${n}.` })
const user = (content) => ({ role: 'user', content })
const said = (content) => ({ role: 'assistant', content })
const session = async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' })

let seq = 0
const withFile = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quick-nosid-'))
  const real = [globalThis.fetch, globalThis.WebSocket]
  open = []
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const file = join(dir, 'threads.json')
  const bridges = []
  const logs = []
  // A bridge with a store of its own on the shared file: a host that has just
  // taken over.
  const host = (identity) => {
    const sessions = createSessionStore({ file })
    const bridge = createNativeBridge({ backend: { session }, sessions, identity, log: (l) => logs.push(l) })
    bridges.push(bridge)
    // `answer` is a text, or { call } to call the tool under that id.
    const ask = async (messages, answer, sessionKey) => {
      for (const ws of open) ws.seen = ws.frames.length
      const sent = []
      let res, tid
      const pending = bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages }, { sessionKey }).then((r) => { res = r }, (e) => { res = e })
      await until(() => {
        for (const ws of open) {
          for (; ws.seen < ws.frames.length; ws.seen++) {
            const f = ws.frames[ws.seen]
            if (f.type !== 'user_message' && f.type !== 'tool_result') continue
            const thread_id = f.payload.thread_id ?? f.thread_id ?? ws.frames.find((x) => x.payload?.thread_id)?.payload.thread_id
            sent.push(f)
            tid = thread_id
            const name = /[\w-]*quickway[\w-]*shell/i.exec(JSON.stringify(f))?.[0] ?? 'shell'
            const asks = JSON.stringify(f).includes(messages.at(-1).content)
            if (answer.call && asks) ws.emit({ type: 'tool_call', thread_id, payload: { tool_call_id: answer.call, tool_name: name, arguments: {} } })
            else {
              ws.emit({ type: 'text_delta', thread_id, payload: { delta: typeof answer === 'string' ? answer : 'ready' } })
              ws.emit({ type: 'message_complete', thread_id, payload: {} })
            }
          }
        }
        return res
      }, 'the answer')
      await pending
      if (res instanceof Error) throw res
      const { choices: [{ message }] } = await res.json()
      return { tid, sent: JSON.stringify(sent), message }
    }
    return { ask, sessions }
  }
  try { await fn({ host, file, logs, id: `nosid-${++seq}` }) } finally {
    for (const b of bridges) await b.close().catch(() => {})
    ;[globalThis.fetch, globalThis.WebSocket] = real
    rmSync(dir, { recursive: true, force: true })
  }
}
test('sessionRecord keeps the tail key', () => {
  assert.equal(sessionRecord({ threadId: 't', tailKey: 'k' }).tailKey, 'k')
})

test('native: a finished turn is on disk at once, for the host that takes over', { timeout: 30_000 }, withFile(async ({ host, id, logs }) => {
  const start = [sys(), user('start')]
  const first = await host(id).ask(start, 'started')
  const next = await host(id).ask([...start, said('started'), user('go on')], 'going on')
  assert.equal(next.tid, first.tid, logs.join('\n'))
}))

test('text path: a finished turn is on disk at once', { timeout: 30_000 }, withFile(async ({ file, id }) => {
  const pending = handleChatCompletions({
    body: { model: 'smart', stream: false, messages: [sys(), user('start')] },
    outpostMgr: { ensure: async () => ({ direct: true, outpostId: async () => '', session }) },
    sessions: createSessionStore({ file }),
    options: { identity: id, log() {} },
  })
  const f = await until(() => open[0]?.frames.find((x) => x.type === 'user_message'), 'the message')
  const thread_id = f.payload.thread_id
  open[0].emit({ type: 'text_delta', thread_id, payload: { delta: 'started' } })
  open[0].emit({ type: 'message_complete', thread_id, payload: {} })
  await pending
  assert.ok(createSessionStore({ file }).findEntry((e) => e.threadId === thread_id))
}))

test('results for the thread\'s own calls continue it although the system text changed', { timeout: 30_000 }, withFile(async ({ host, id, logs }) => {
  const h = host(id)
  const first = await h.ask([sys(), user('start')], { call: 'call-aaaa' })
  assert.equal(first.message.tool_calls?.length, 1)
  const next = await h.ask([sys(2), user('start, retold'), first.message, { role: 'tool', tool_call_id: first.message.tool_calls[0].id, content: 'output' }], 'done')
  assert.equal(next.tid, first.tid, logs.join('\n'))
}))

const chat = [user('one'), said('two'), user('three')]
test('the same reply after the same three messages continues the thread although the system text changed', { timeout: 30_000 }, withFile(async ({ host, id, logs }) => {
  const h = host(id)
  const first = await h.ask([sys(), ...chat], 'four')
  const next = await h.ask([sys(2), ...chat, said('four'), user('five')], 'six')
  assert.equal(next.tid, first.tid, logs.join('\n'))
}))

test('another chat with the same reply starts a thread of its own', { timeout: 30_000 }, withFile(async ({ host, id }) => {
  const h = host(id)
  const first = await h.ask([sys(), ...chat], 'four')
  const next = await h.ask([sys(2), user('one'), said('two'), user('something else'), said('four'), user('five')], 'six')
  assert.notEqual(next.tid, first.tid)
}))

test('another account does not continue the thread', { timeout: 30_000 }, withFile(async ({ host, id }) => {
  const first = await host(id).ask([sys(), ...chat], 'four')
  const next = await host(`${id}-other`).ask([sys(), ...chat, said('four'), user('five')], 'six')
  assert.notEqual(next.tid, first.tid)
}))

// Two chats of short messages end alike. The opening tells them apart, and
// where even that is the same, neither thread is continued.
for (const [what, openings] of [['another opening', ['PROJECT ALPHA', 'PROJECT BETA']], ['the same opening', ['look at the project', 'look at the project']]]) {
  test(`a chat that ends like another one, with ${what}, never continues the other's thread`, { timeout: 30_000 }, withFile(async ({ host, id }) => {
    const h = host(id)
    const tail = [user('continue'), said('Done.'), user('continue')]
    const [alpha, beta] = openings.map((o, i) => [user(o), said(`Plan ${i} is ready.`), ...tail])
    const a = await h.ask([sys(), ...alpha], 'Done.')
    const b = await h.ask([sys(), ...beta], 'Done.')
    assert.notEqual(a.tid, b.tid)
    const next = await h.ask([sys(2), ...beta, said('Done.'), user('and now this')], 'fine')
    assert.notEqual(next.tid, a.tid)
    if (openings[0] !== openings[1]) assert.equal(next.tid, b.tid)
    else assert.match(next.sent, /Plan 1 is ready/)
  }))
}

// The text path, which serves chats without tools; `tools` hands one to it too.
const textAsk = (id) => {
  return async (sessions, messages, answer, { tools, sessionKey } = {}) => {
    // The account keeps one socket, so count messages rather than sockets.
    const sentSoFar = () => open.flatMap((w) => w.frames).filter((x) => x.type === 'user_message')
    const n = sentSoFar().length
    const pending = handleChatCompletions({
      body: { model: 'smart', stream: false, messages, ...(tools ? { tools } : {}) },
      outpostMgr: { ensure: async () => ({ direct: true, outpostId: async () => '', session }) },
      sessions,
      options: { identity: id, sessionKey, log() {} },
    })
    const f = await until(() => sentSoFar()[n], 'the message')
    const ws = open.find((w) => w.frames.includes(f))
    const thread_id = f.payload.thread_id
    ws.emit({ type: 'text_delta', thread_id, payload: { delta: answer } })
    ws.emit({ type: 'message_complete', thread_id, payload: {} })
    await pending
    return thread_id
  }
}

test('text path: a chat that ends like another one never continues its thread', { timeout: 30_000 }, withFile(async ({ file, id }) => {
  const sessions = createSessionStore({ file })
  const ask = textAsk(id)
  const tail = [user('continue'), said('Done.'), user('continue')]
  const alpha = await ask(sessions, [sys(), user('PROJECT ALPHA'), said('Alpha plan.'), ...tail], 'Done.')
  const next = await ask(sessions, [sys(), user('PROJECT BETA'), said('Beta plan.'), ...tail, said('Done.'), user('and now this')], 'fine')
  assert.notEqual(next, alpha)
}))
test('a chat that started without tools keeps its thread when tools come with another system text', { timeout: 30_000 }, withFile(async ({ file, id }) => {
  const sessions = createSessionStore({ file })
  const ask = textAsk(id)
  const first = await ask(sessions, [sys(), user('start')], 'Here is the plan', { sessionKey: 'S' })
  const next = await ask(sessions, [sys(2), user('start'), said('Here is the plan'), user('do it')], 'ok', { sessionKey: 'S', tools: TOOLS })
  assert.equal(next, first)
}))

// A client that writes the text and the call of one reply as two messages
// leaves only the call to place the thread by.
test('turns served elsewhere are sent when only the call places the thread', { timeout: 30_000 }, withFile(async ({ host, id }) => {
  const h = host(id)
  const first = await h.ask([sys(), user('start')], { call: 'call-aaaa' }, 'S')
  const next = await h.ask([sys(), user('start'), { ...first.message, content: 'Let me look.' },
    { role: 'tool', tool_call_id: first.message.tool_calls[0].id, content: 'out' }, said('served elsewhere'), user('newest')], 'x', 'S')
  assert.equal(next.tid, first.tid)
  assert.match(next.sent, /served elsewhere/)
}))
