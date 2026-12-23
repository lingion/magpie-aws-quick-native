// A client's background jobs share the chat's session id.
//
// Codex runs its memory extraction under the session id of the chat that
// started it (live 2026-12-23): a request with no tools and a system text of
// its own. Its thread was recorded under that id, and when the gateway moved
// the chat to the account that had served the job, the user's "继续" was
// continued on the memory-extraction thread. The model answered "```json <br>
// ```" and the chat stopped there.
//
// Locks:
//  - a chat with tools never continues a thread recorded without tools, nor
//    the other way round;
//  - a background request leaves the chat's own record alone;
//  - two requests without tools share a record only under the same system text;
//  - a turn of the chat without tools leaves the chat's record a chat's record;
//  - turns answered on another thread are sent along when the chat comes back;
//  - an answer that is only an empty code block is an empty turn (502).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore, replyContent, sessionKeyScope } from '../lib/sessions.mjs'
import { isEmptyShell } from '../lib/empty-shell.mjs'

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
}


const TOOLS = [{ type: 'function', function: { name: 'shell', description: 'run a command', parameters: { type: 'object', properties: {} } } }]
const CHAT = { role: 'system', content: 'You are a coding agent.' }
const JOB = { role: 'system', content: 'Extract memories from this rollout.' }
const SID = 'chat-1'

let seq = 0
function harness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const session = async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' })
  const outpost = { direct: true, outpostId: async () => '', session }
  const sessions = createSessionStore()
  const identity = `background-${++seq}`
  const logs = []
  const log = (l) => logs.push(l)
  const all = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, tid: m.thread_id })))
  const ask = async (body, answer, sessionKey = SID) => {
    const n = all().length
    const res = handleChatCompletions({
      body: { model: 'smart', stream: false, ...body },
      outpostMgr: { ensure: async () => outpost },
      sessions,
      sessionKey,
      options: { identity, log, sessionKey },
    })
    const { ws, tid } = await until(() => all()[n], `user message #${n + 1}`)
    for (const delta of [].concat(answer)) ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    return { res: await res, tid, sent: JSON.stringify(ws.userMessages().at(-1)) }
  }
  return {
    ask, logs, sessions, identity, session, log,
    record: () => sessions.peek(`sess:${sessionKeyScope()}:${SID}`),
    restore() { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket },
  }
}
const withHarness = (fn) => async () => {
  const h = harness()
  try { await fn(h) } finally { h.restore() }
}
// The client rewrote the history around the thread's reply: the exact match
// fails, and only the session id finds the thread. `said` is the reply it kept.
const rewritten = (sys, said = 'an answer from elsewhere') => [sys, { role: 'user', content: 'rewritten' }, { role: 'assistant', content: said }, { role: 'user', content: '继续' }]

test('a chat with tools does not continue the thread of a background request', { timeout: 30_000 }, withHarness(async (h) => {
  const job = await h.ask({ messages: [JOB, { role: 'user', content: 'rollout' }] }, '{"memories":[]}')
  const chat = await h.ask({ tools: TOOLS, messages: rewritten(CHAT) }, 'going on')
  assert.notEqual(chat.tid, job.tid)
}))

test('a background request neither continues nor replaces the record of the chat', { timeout: 30_000 }, withHarness(async (h) => {
  const chat = await h.ask({ tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
  const job = await h.ask({ messages: rewritten(JOB) }, '{"memories":[]}')
  assert.notEqual(job.tid, chat.tid)
  assert.equal(h.record().threadId, chat.tid)
  const next = await h.ask({ tools: TOOLS, messages: rewritten(CHAT, 'started') }, 'going on')
  assert.equal(next.tid, chat.tid, 'the chat still finds its own thread')
}))

test('a chat with tools takes the record over from a background request', { timeout: 30_000 }, withHarness(async (h) => {
  await h.ask({ messages: [JOB, { role: 'user', content: 'rollout' }] }, '{"memories":[]}')
  const chat = await h.ask({ tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
  assert.equal(h.record().threadId, chat.tid)
}))

test('without tools, the session id continues a thread only under the same system text', { timeout: 30_000 }, withHarness(async (h) => {
  const chat = await h.ask({ messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
  const same = await h.ask({ messages: rewritten(CHAT, 'started') }, 'going on')
  assert.equal(same.tid, chat.tid)
  const job = await h.ask({ messages: rewritten(JOB) }, '{"memories":[]}')
  assert.notEqual(job.tid, chat.tid)
}))

test('the native path does not read the account of a background record', { timeout: 30_000 }, withHarness(async (h) => {
  const record = { threadId: 'job-thread', account: 'another-account', toolNames: [], replyKey: 'x', replyText: 'memories', callIds: [], sid: SID }
  h.sessions.set(`sess:${sessionKeyScope()}:${SID}`, record)
  const bridge = createNativeBridge({ backend: { session: h.session }, sessions: h.sessions, identity: h.identity, log: h.log })
  const ctl = new AbortController()
  const pending = bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: rewritten(CHAT) }, { sessionKey: SID, signal: ctl.signal })
  try {
    await until(() => FakeSocket.open.some((ws) => ws.userMessages().length), 'the first message')
    assert.ok(!h.logs.some((l) => l.includes('job-thre') || l.includes('another-account')), h.logs.join('\n'))
  } finally {
    ctl.abort()
    await Promise.resolve(pending).catch(() => {})
    await bridge.close().catch(() => {})
  }
}))

test('what counts as an empty shell', () => {
  for (const s of ['```json\n<br>\n```', '```\n```', '```', '<br>', '<br/>\n<br />', '\n```json\n', '~~~\n<BR>\n~~~\n']) assert.equal(isEmptyShell(s), true, JSON.stringify(s))
  for (const s of ['```json\n{}\n```', '```\ndone\n```', 'done', 'json', 'a<br>b', '<b>bold</b>', '`x`', '```json\n<br>\n```\nDone.', '']) assert.equal(isEmptyShell(s), false, JSON.stringify(s))
})

const SHELL = ['```', 'json\n<b', 'r>\n', '```']
for (const stream of [false, true]) {
  test(`text path: an empty code block is an empty turn (stream=${stream})`, { timeout: 30_000 }, withHarness(async (h) => {
    const { res, tid } = await h.ask({ stream, tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, SHELL)
    assert.equal(res.status, 502)
    const again = await h.ask({ tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
    assert.notEqual(again.tid, tid, 'the thread that produced it is not used again')
  }))
}

test('text path: a real code block arrives whole', { timeout: 30_000 }, withHarness(async (h) => {
  const { res } = await h.ask({ stream: true, tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, ['```', 'json\n', '{"a":1}\n', '```'])
  assert.equal(res.status, 200)
  const text = (await res.text()).split('\n\n').filter((b) => b.startsWith('data: {')).map((b) => JSON.parse(b.slice(6)).choices?.[0]?.delta?.content ?? '').join('')
  assert.equal(text, '```json\n{"a":1}\n```')
}))

test('without tools an empty code block is the answer', { timeout: 30_000 }, withHarness(async (h) => {
  const { res } = await h.ask({ messages: [{ role: 'user', content: 'an empty block please' }] }, '```\n```')
  assert.equal(res.status, 200)
}))

for (const stream of [false, true]) {
  test(`native: an empty code block is an empty turn (stream=${stream})`, { timeout: 30_000 }, withHarness(async (h) => {
    const bridge = createNativeBridge({ backend: { session: h.session }, sessions: h.sessions, identity: h.identity, log: h.log })
    try {
      const pending = bridge.handle({ model: 'smart', stream, tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, { sessionKey: SID })
      const ws = await until(() => FakeSocket.open[0], 'the socket')
      await until(() => ws.userMessages().length >= 1, 'the priming turn')
      const tid = ws.userMessages()[0].thread_id
      ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
      ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
      await until(() => ws.userMessages().length >= 2, 'the request turn')
      for (const delta of SHELL) ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta } })
      ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
      const res = await pending
      const text = await res.text()
      assert.ok(!text.includes('<br>'), text)
      assert.ok(res.status === 502 || /空回复/.test(text), `${res.status} ${text}`)
    } finally { await bridge.close().catch(() => {}) }
  }))
}

test('native: scraps of a call around the real one reach neither the client nor the record', { timeout: 30_000 }, withHarness(async (h) => {
  const bridge = createNativeBridge({ backend: { session: h.session }, sessions: h.sessions, identity: h.identity, log: h.log })
  try {
    const pending = bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, { sessionKey: SID })
    const ws = await until(() => FakeSocket.open[0], 'the socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: '```json\n' } })
    const sent = JSON.stringify(ws.userMessages()[1])
    const name = /[\w-]*quickway[\w-]*shell/i.exec(sent)?.[0] ?? 'shell'
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'call-1', tool_name: name, arguments: {} } })
    const res = await pending
    const { choices: [{ message }] } = await res.json()
    assert.equal(message.tool_calls?.length, 1)
    assert.ok(!message.content, JSON.stringify(message.content))
    assert.equal(h.record().replyText, replyContent({ role: 'assistant', content: '', tool_calls: message.tool_calls }), 'the record matches what the client holds')
  } finally { await bridge.close().catch(() => {}) }
}))

// One turn on the native path: every message it sends, priming included, gets
// the same answer.
async function nativeAsk(bridge, body, answer) {
  const count = () => FakeSocket.open.map((ws) => ws.userMessages().length)
  const seen = new Map(FakeSocket.open.map((ws, i) => [ws, count()[i]]))
  const sent = []
  let res
  const pending = bridge.handle({ model: 'smart', stream: false, tools: TOOLS, ...body }, { sessionKey: SID }).then((r) => { res = r }, (e) => { res = e })
  await until(() => {
    for (const ws of FakeSocket.open) {
      const all = ws.userMessages()
      for (const m of all.slice(seen.get(ws) ?? 0)) {
        sent.push(m)
        ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: answer } })
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
      seen.set(ws, all.length)
    }
    return res
  }, 'the native answer')
  await pending
  return { res, tid: sent.at(-1)?.thread_id, sent: JSON.stringify(sent) }
}
const elsewhere = (first, last = '继续') => [CHAT, { role: 'user', content: 'rewritten' }, { role: 'assistant', content: first },
  { role: 'user', content: 'question elsewhere' }, { role: 'assistant', content: 'answer elsewhere' }, { role: 'user', content: last }]

test('text path: turns answered elsewhere go along when the session comes back', { timeout: 30_000 }, withHarness(async (h) => {
  const chat = await h.ask({ tools: TOOLS, messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
  const next = await h.ask({ tools: TOOLS, messages: elsewhere('started') }, 'going on')
  assert.equal(next.tid, chat.tid)
  for (const t of ['question elsewhere', 'answer elsewhere', '继续']) assert.ok(next.sent.includes(t), `${t} in ${next.sent.slice(0, 400)}`)
  assert.ok(!next.sent.includes('rewritten'), 'what the thread already holds is not sent again')
}))

test('native: turns answered elsewhere go along when the session comes back', { timeout: 30_000 }, withHarness(async (h) => {
  const bridge = createNativeBridge({ backend: { session: h.session }, sessions: h.sessions, identity: h.identity, log: h.log })
  try {
    const chat = await nativeAsk(bridge, { messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
    const next = await nativeAsk(bridge, { messages: elsewhere('started') }, 'going on')
    assert.equal(next.tid, chat.tid, h.logs.join('\n'))
    for (const t of ['question elsewhere', 'answer elsewhere', '继续']) assert.ok(next.sent.includes(t), `${t}: ${h.logs.join('\n')}`)
  } finally { await bridge.close().catch(() => {}) }
}))

test('native: the results of a call made elsewhere are written out, not sent as this thread\'s own', { timeout: 30_000 }, withHarness(async (h) => {
  const bridge = createNativeBridge({ backend: { session: h.session }, sessions: h.sessions, identity: h.identity, log: h.log })
  try {
    const chat = await nativeAsk(bridge, { messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
    const messages = elsewhere('started')
    messages.splice(4, 0,
      { role: 'assistant', content: '', tool_calls: [{ id: 'other-1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'other-1', content: 'output elsewhere' })
    const next = await nativeAsk(bridge, { messages }, 'going on')
    assert.equal(next.tid, chat.tid, h.logs.join('\n'))
    assert.ok(next.sent.includes('output elsewhere'))
    const results = FakeSocket.open.flatMap((ws) => ws.frames).filter((f) => f.type !== 'user_message' && JSON.stringify(f).includes('other-1'))
    assert.deepEqual(results, [])
  } finally { await bridge.close().catch(() => {}) }
}))

for (const [what, extra] of [['without tools', {}], ['with tool_choice none', { tools: TOOLS, tool_choice: 'none' }]]) {
  test(`a turn of the chat ${what} leaves its record a chat's record`, { timeout: 30_000 }, withHarness(async (h) => {
    const start = [CHAT, { role: 'user', content: 'start' }]
    const bridge = createNativeBridge({ backend: { session: h.session }, sessions: h.sessions, identity: h.identity, log: h.log })
    try {
      const chat = await nativeAsk(bridge, { messages: start }, 'started')
      const mid = await h.ask({ ...extra, messages: [...start, { role: 'assistant', content: 'started' }, { role: 'user', content: 'sum up' }] }, 'summed up')
      assert.equal(mid.tid, chat.tid)
      const next = await nativeAsk(bridge, { messages: rewritten(CHAT, 'summed up') }, 'going on')
      assert.equal(next.tid, chat.tid, h.logs.join('\n'))
    } finally { await bridge.close().catch(() => {}) }
  }))
}

test('a chat that starts with tool_choice none is a chat with tools', { timeout: 30_000 }, withHarness(async (h) => {
  const chat = await h.ask({ tools: TOOLS, tool_choice: 'none', messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
  const next = await h.ask({ tools: TOOLS, messages: rewritten(CHAT, 'started') }, 'going on')
  assert.equal(next.tid, chat.tid)
}))

// Live 2026-12-23, Codex: the gateway moved the chat back to an account whose
// record of an hour before named another thread. Only the newest message was
// sent there and the model asked which project this was about.
const viaText = (h) => ({ ask: (body, answer) => h.ask({ tools: TOOLS, ...body }, answer), close: async () => {} })
const viaNative = (h) => {
  const bridge = createNativeBridge({ backend: { session: h.session }, sessions: h.sessions, identity: h.identity, log: h.log })
  return { ask: (body, answer) => nativeAsk(bridge, body, answer), close: () => bridge.close().catch(() => {}) }
}
for (const [path, open] of [['text path', viaText], ['native', viaNative]]) {
  test(`${path}: a session id does not continue a thread whose words are not in the history`, { timeout: 30_000 }, withHarness(async (h) => {
    const p = open(h)
    try {
      const old = await p.ask({ messages: [CHAT, { role: 'user', content: 'start' }] }, 'started')
      const next = await p.ask({ messages: rewritten(CHAT) }, 'going on')
      assert.notEqual(next.tid, old.tid)
      assert.ok(next.sent.includes('rewritten'), 'the history goes along to the new thread')
    } finally { await p.close() }
  }))

  test(`${path}: a thread a background job opened is not continued, even with its later reply in the history`, { timeout: 30_000 }, withHarness(async (h) => {
    const p = open(h)
    try {
      const job = await h.ask({ messages: [JOB, { role: 'user', content: 'rollout' }] }, '{"memories":[]}')
      // What 0.2.0 left behind: the chat was answered on the job's thread.
      const record = h.record()
      h.sessions.set(`sess:${sessionKeyScope()}:${SID}`, { ...record, toolless: false, toolNames: ['shell'], replyKey: '', replyText: replyContent({ role: 'assistant', content: 'which project?' }) })
      const next = await p.ask({ messages: rewritten(CHAT, 'which project?') }, 'going on')
      assert.notEqual(next.tid, job.tid)
      assert.ok(next.sent.includes('rewritten'), 'the history goes along to the new thread')
    } finally { await p.close() }
  }))
}
