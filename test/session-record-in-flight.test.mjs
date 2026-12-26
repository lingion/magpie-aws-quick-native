// A session's record that a turn in flight is using is not a missing record.
//
// A turn takes the session's record for as long as its request runs, and a
// taken record is hidden from every reader until the turn writes it back.
// Codex sends two requests of one session close together: a short one whose
// history it rewrote (resumed by session id, so it takes the session's own
// record) and the chat's next turn. When the second one reached another
// account while the first was still being answered, it found no record, was
// treated as a conversation with no thread, and the whole chat started again
// in a new thread from a work log of a few kilobytes (live 2026-12-26, twice
// in two minutes in one 584-message session: "sid=miss" nine seconds after the
// short request was resumed, then "handed 583 earlier message(s) ... as a work
// log").
//
// Locks:
//  - the store tells a record in use by a turn apart from no record;
//  - a request whose session record is in use waits for that turn and then
//    goes where the record says: to the account that holds the thread, and on
//    that thread, with no new thread and no work log;
//  - the wait ends by itself when the turn in flight does not;
//  - a record that cannot be this request's (a background job without tools)
//    makes nobody wait.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { accountFingerprint, createSessionStore, sessionKeyScope, sessionScopeFor, replyContent, isToollessRecord } from '../lib/sessions.mjs'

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
  static all() { return FakeSocket.open.flatMap((s) => s.userMessages()) }
}

const SID = 'sess-flight'
const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const TOOLS = [tool('Read')]
const WAITING = 'is in use by a turn in flight'
// Records, logs and `peer` name an account by its fingerprint.
const A = accountFingerprint('account-a')

// Both accounts of one plugin host read and write one store (sharedSessionStore).
const fetchAtLoad = globalThis.fetch
const socketAtLoad = globalThis.WebSocket
globalThis.fetch = async () => ({ status: 200 })
globalThis.WebSocket = FakeSocket

function account(identity, store, { sessionBinding = 'quota', peer, busyWaitMs, now } = {}) {
  // Both bridges run in one process: each account's sockets are told apart by
  // the host they connect to, and only those opened since this account was
  // made count (an earlier test used the same names).
  const host = `${identity}.ws.example`
  const from = FakeSocket.open.length
  const mine = () => FakeSocket.open.slice(from).filter((ws) => String(ws.url).includes(host))
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: host, actor_arn: '' }) },
    sessions: store,
    identity,
    sessionBinding,
    ...(peer ? { peer } : {}),
    ...(busyWaitMs ? { busyWaitMs } : {}),
    ...(now ? { now } : {}),
    log: (l) => logs.push(l),
  })
  const sent = () => mine().flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  // Answers every message this account sends until one carries `text`, and
  // returns that one unanswered. A message is answered at most once per
  // account, across calls: answering an earlier turn again would end the turn
  // that is meant to stay in flight on the same thread.
  const answered = new Set()
  const turnWith = async (text) => {
    return until(() => {
      for (const { ws, m } of sent()) {
        if (answered.has(m)) continue
        if (String(m.text || '').includes(text)) {
          answered.add(m)
          return { ws, tid: m.thread_id, text: m.text }
        }
        answered.add(m)
        ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
        ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
      return null
    }, `the turn that says "${text}"`, 30_000)
  }
  const answer = ({ ws, tid }, said) => {
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: said } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  }
  return { bridge, logs, sent, turnWith, answer }
}

// The chat's first turn on account A, then the short request of the same
// session whose history the client rewrote: A resumes it by session id and is
// still being answered when this returns.
async function sideTurnInFlight(a) {
  const first = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: SID })
  const opening = await a.turnWith('first request')
  a.answer(opening, 'first answer')
  const reply = (await (await first).json()).choices[0].message
  assert.equal(reply.content, 'first answer')
  const side = a.bridge.handle({
    model: 'smart', stream: false, tools: TOOLS,
    messages: [{ role: 'user', content: 'the same request as the client rewrote it' }, reply, { role: 'user', content: 'side question' }],
  }, { sessionKey: SID })
  const sideTurn = await a.turnWith('side question')
  assert.equal(sideTurn.tid, opening.tid, `the short request runs on the chat's thread: ${a.logs.join('\n')}`)
  assert.ok(a.logs.some((l) => l.includes('by session id')), `the short request was resumed by session id: ${a.logs.join('\n')}`)
  return { tid: opening.tid, reply, side, sideTurn }
}
const chatNext = (reply) => [{ role: 'user', content: 'first request' }, reply, { role: 'user', content: 'second request' }]

test('the store tells a record a turn is using apart from no record', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json')
  const store = createSessionStore({ file })
  const record = { threadId: 'thread-1', account: A, toolNames: ['Read'], callIds: [] }
  assert.equal(store.inUse('k'), undefined, 'nothing is stored')
  store.set('k', record)
  assert.equal(store.inUse('k'), undefined, 'stored and free')
  store.take('k')
  assert.equal(store.peek('k'), undefined, 'a taken record is hidden from readers')
  assert.equal(store.inUse('k')?.threadId, 'thread-1', 'and reported as in use, with the record')
  // Another process of the same file (a second plugin host) sees the claim in
  // the journal and reads the record from the file. The bridge flushes after
  // it takes a key, so the row is on disk by the time another host looks.
  store.flush()
  const other = createSessionStore({ file, pid: process.pid + 1, isAlive: () => true })
  assert.equal(other.peek('k'), undefined)
  assert.equal(other.inUse('k')?.threadId, 'thread-1', 'another process sees it in use')
  store.set('k', { ...record, replyText: 'newer' })
  assert.equal(store.inUse('k'), undefined, 'written back: free again')
  assert.equal(store.peek('k')?.replyText, 'newer')
  // A record that was thrown away is not in use by anybody.
  store.drop('k')
  assert.equal(store.inUse('k'), undefined, 'a dropped record is gone, not in use')
  store.take('never-stored')
  assert.equal(store.inUse('never-stored'), undefined, 'taking nothing uses nothing')
})

test('a request that arrives while the session record is in use waits and continues the session\'s thread', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    // The chat's next turn lands on the other account while that one runs.
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.sent().length || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, 0, `nothing is written to a new thread while the record is in use: ${b.logs.join('\n')}`)
    a.answer(sideTurn, 'side answer')
    await side
    const turn = await a.turnWith('second request')
    assert.equal(turn.tid, tid, 'the chat goes on in its own thread')
    a.answer(turn, 'second answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'second answer')
    assert.equal(b.sent().length, 0, 'account B opened no thread')
    for (const l of [...a.logs, ...b.logs]) assert.ok(!l.includes('as a work log'), `no history was handed over: ${l}`)
    assert.ok(b.logs.some((l) => l.includes(`passing the request to account ${A}`)), b.logs.join('\n'))
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

test('without a way to the other account the waiting request is answered for the account that holds the thread', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store)
  const b = account('account-b', store)
  try {
    const { reply, side, sideTurn } = await sideTurnInFlight(a)
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.sent().length || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, 0, b.logs.join('\n'))
    a.answer(sideTurn, 'side answer')
    await side
    const res = await next
    assert.equal(res.status, 429, 'the gateway is told to ask the holding account')
    assert.match((await res.json()).error.message, new RegExp(`held by account ${A}`))
    assert.equal(b.sent().length, 0, 'account B opened no thread')
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

test('the wait ends by itself when the turn in flight does not', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store)
  const b = account('account-b', store, { sessionBinding: 'any', busyWaitMs: 300 })
  try {
    const { reply, side, sideTurn } = await sideTurnInFlight(a)
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    // Nobody answers the short request: account B goes on as it did before.
    const turn = await b.turnWith('second request')
    assert.ok(b.logs.some((l) => l.includes(WAITING)), `it waited first: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes('still in use after')), `and says that it stopped waiting: ${b.logs.join('\n')}`)
    b.answer(turn, 'second answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'second answer')
    a.answer(sideTurn, 'side answer')
    await side
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// A brand-new subagent of the client session shares its session id and has
// tools, but none of the main conversation's history. The main turn's record
// says nothing about this request, so it must not wait for that turn on
// either account: waiting would stall every subagent of a session for as long
// as its main turn runs (the failure the busy-device wait once caused).
test('a new subagent of the same client session does not wait for the main turn', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  const subagent = [{ role: 'user', content: 'subagent: list the files in this folder' }]
  const before = Date.now()
  try {
    const { side, sideTurn } = await sideTurnInFlight(a)
    // On the other account, where the gateway sends a request of this session.
    const onB = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: subagent }, { sessionKey: SID })
    const turnB = await b.turnWith('subagent: list the files')
    assert.ok(Date.now() - before < 5_000, 'the subagent on account B wrote at once')
    assert.ok(![...a.logs, ...b.logs].some((l) => l.includes(WAITING)), `nobody waited for the main turn: ${[...a.logs, ...b.logs].join('\n')}`)
    assert.ok(!b.logs.some((l) => l.includes('passing the request to account')), `no redirect: ${b.logs.join('\n')}`)
    b.answer(turnB, 'subagent answer')
    const resB = await onB
    assert.equal(resB.status, 200, 'the subagent on account B was answered here, not refused')
    assert.equal((await resB.json()).choices[0].message.content, 'subagent answer')
    // On the account that holds the main turn.
    const onA = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: subagent }, { sessionKey: SID })
    const turnA = await a.turnWith('subagent: list the files')
    assert.ok(Date.now() - before < 5_000, 'the subagent on account A wrote at once')
    assert.ok(![...a.logs, ...b.logs].some((l) => l.includes(WAITING)), `nobody waited for the main turn: ${[...a.logs, ...b.logs].join('\n')}`)
    assert.ok(!a.logs.some((l) => l.includes('passing the request to account')), `no redirect: ${a.logs.join('\n')}`)
    a.answer(turnA, 'subagent answer')
    const resA = await onA
    assert.equal(resA.status, 200, 'the subagent on account A was answered here, not refused')
    assert.equal((await resA.json()).choices[0].message.content, 'subagent answer')
    // The main turn was still unanswered throughout.
    a.answer(sideTurn, 'side answer')
    await side
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// A subagent with its own multi-turn conversation on this account (its
// content records live here) continues its own thread at once, even while the
// main conversation's session record under the same session id is in use on
// another account: the record in use is not this request's thread.
test('a subagent with its own conversation on this account does not wait', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    // The subagent's own two turns on B, under the same session id.
    const s1 = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'sub first' }] }, { sessionKey: SID })
    const t1 = await b.turnWith('sub first')
    b.answer(t1, 'sub answer one')
    const r1 = (await (await s1).json()).choices[0].message
    const s2 = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'sub first' }, r1, { role: 'user', content: 'sub second' }] }, { sessionKey: SID })
    const t2 = await b.turnWith('sub second')
    assert.equal(t2.tid, t1.tid, 'the subagent continues its own thread')
    b.answer(t2, 'sub answer two')
    const r2 = (await (await s2).json()).choices[0].message
    // The main conversation's record is in use on A.
    const m1 = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'main first' }] }, { sessionKey: SID })
    const mt = await a.turnWith('main first')
    a.answer(mt, 'main answer')
    const mr = (await (await m1).json()).choices[0].message
    const side = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'rewritten main' }, mr, { role: 'user', content: 'main side' }] }, { sessionKey: SID })
    const sideTurn = await a.turnWith('main side')
    // The subagent's third turn arrives on B while that record is in use.
    const before = Date.now()
    const s3 = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'sub first' }, r1, { role: 'user', content: 'sub second' }, r2, { role: 'user', content: 'sub third' }] }, { sessionKey: SID })
    const t3 = await b.turnWith('sub third')
    assert.ok(Date.now() - before < 5_000, 'the subagent wrote at once')
    assert.equal(t3.tid, t1.tid, 'the subagent continued its own thread')
    assert.ok(!b.logs.some((l) => l.includes(WAITING)), `nobody waited for the main record: ${b.logs.join('\n')}`)
    assert.ok(!b.logs.some((l) => l.includes('passing the request to account')), `no redirect: ${b.logs.join('\n')}`)
    b.answer(t3, 'sub answer three')
    const res3 = await s3
    assert.equal(res3.status, 200, 'the subagent was answered on its own account')
    assert.equal((await res3.json()).choices[0].message.content, 'sub answer three')
    a.answer(sideTurn, 'main side answer')
    await side
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// A conversation that started on one account and moved to another leaves the
// first account's content records behind. The request that lands on that first
// account while the session record is in use finds those records readable, so
// it must still wait: they are a prefix of a thread the conversation has left,
// and continuing it (or starting over beside it) is the failure this file is
// about. After the turn in flight ends the request goes to the account the
// record names, on that account's thread.
test('an older content record on this account does not skip the wait', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    // The conversation is served on account B first: B's own thread and its
    // content records.
    const first = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: SID })
    const opening = await b.turnWith('first request')
    b.answer(opening, 'first answer')
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.content, 'first answer')
    // The gateway moves the session to account A, which has no such thread:
    // the history is carried over there and A's thread gets it.
    const moved = [
      { role: 'user', content: 'first request' }, reply, { role: 'user', content: 'second request' },
    ]
    const second = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: moved }, { sessionKey: SID })
    const secondTurn = await a.turnWith('second request')
    assert.notEqual(secondTurn.tid, opening.tid, 'account A opened a thread of its own')
    assert.ok(a.logs.some((l) => l.includes('is held by another account')), `the move was recognised: ${a.logs.join('\n')}`)
    a.answer(secondTurn, 'second answer')
    const secondReply = (await (await second).json()).choices[0].message
    // One more turn on A, so A's record is the newest state of the session.
    const third = a.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [...moved, secondReply, { role: 'user', content: 'third request' }],
    }, { sessionKey: SID })
    const thirdTurn = await a.turnWith('third request')
    assert.equal(thirdTurn.tid, secondTurn.tid, 'the third turn continues A\'s thread')
    a.answer(thirdTurn, 'third answer')
    const thirdReply = (await (await third).json()).choices[0].message
    // A short request of the same session, resumed by session id on A, is
    // still being answered: A's record is in use for that whole turn.
    const side = a.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'user', content: 'third request as the client rewrote it' }, thirdReply, { role: 'user', content: 'side question' }],
    }, { sessionKey: SID })
    const sideTurn = await a.turnWith('side question')
    assert.equal(sideTurn.tid, secondTurn.tid, `the short request runs on A's thread: ${a.logs.join('\n')}`)
    // The main request (the whole history) lands on B, which still holds its
    // own content record for the first two messages.
    const sentBefore = b.sent().length
    const main = b.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [...moved, secondReply, { role: 'user', content: 'third request' }, thirdReply, { role: 'user', content: 'fourth request' }],
    }, { sessionKey: SID })
    await until(() => b.sent().length > sentBefore || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, sentBefore, `nothing is written to a new thread while the record is in use: ${b.logs.join('\n')}`)
    a.answer(sideTurn, 'side answer')
    await side
    // The turn in flight ended: the request goes to the account the record
    // names, on that account's thread, with no new thread on B and no work
    // log. B's own content record for the first two messages names a thread
    // the conversation left, and continuing it (or starting over from the
    // history beside it) is the failure this file is about.
    const t = await a.turnWith('fourth request')
    assert.equal(t.tid, secondTurn.tid, `the request continues the conversation's thread: ${a.logs.join('\n')}`)
    a.answer(t, 'fourth answer')
    assert.equal((await (await main).json()).choices[0].message.content, 'fourth answer')
    assert.equal(b.sent().length, sentBefore, `account B opened no thread: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(`passing the request to account ${A}`)), b.logs.join('\n'))
    for (const l of b.logs) assert.ok(!l.includes('as a work log') && !l.includes('continued thread'), `nothing was handed over or continued on B: ${l}`)
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

test('a record that cannot be this request\'s makes nobody wait', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  // A background job of the client session (no tools) is being answered under
  // the same session id.
  const gk = `sess:${sessionKeyScope()}:${SID}`
  store.set(gk, { threadId: 'job-thread', account: A, toolNames: [], replyKey: 'x', replyText: 'memories', callIds: [], sid: SID })
  store.take(gk)
  const b = account('account-b', store, { sessionBinding: 'any' })
  try {
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'chat request' }] }, { sessionKey: SID })
    const turn = await b.turnWith('chat request')
    assert.ok(!b.logs.some((l) => l.includes(WAITING)), b.logs.join('\n'))
    b.answer(turn, 'chat answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'chat answer')
  } finally {
    await b.bridge.close().catch(() => {})
  }
})

// A thread a background job without tools opened (what 0.2.0 left behind: the
// chat was answered on the job's thread) is not this request's thread. The
// job's own record for that thread has no tools and an answer the chat never
// received, so `startedElsewhere` says the thread began elsewhere, and the
// record under the session id does not count as a record this request has
// already matched: the chat's request does not reuse that thread. (This case
// is answered at once; it does not reach the wait — the next one does.)
test('a thread a background job opened is not reused by the chat\'s request', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    const first = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: SID })
    const opening = await a.turnWith('first request')
    a.answer(opening, 'first answer')
    const reply = (await (await first).json()).choices[0].message
    // The job's record for the thread the chat now runs on, written before the
    // chat's own record is taken for the turn in flight.
    store.set('job:probe', { threadId: opening.tid, account: A, toolNames: [], replyKey: 'x', replyText: 'memories', callIds: [], sid: SID })
    const side = a.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'user', content: 'the same request as the client rewrote it' }, reply, { role: 'user', content: 'side question again' }],
    }, { sessionKey: SID })
    const sideTurn = await a.turnWith('side question again')
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    const turn = await b.turnWith('second request')
    assert.ok(!b.logs.some((l) => l.includes(WAITING)), `nobody waits for a thread that began elsewhere: ${b.logs.join('\n')}`)
    b.answer(turn, 'second answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'second answer')
    a.answer(sideTurn, 'side answer')
    await side
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// A readable record of a background job without tools is not this request's
// record, even when its reply text happens to equal the newest assistant
// message of this conversation ("ok", "done"). It must not make the record in
// use look readable, or the wait is skipped and the conversation starts over
// on this account.
test('a toolless record with the same reply text does not skip the wait', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    // Account B holds a readable record of an unrelated background job (no
    // tools) whose reply text equals the newest assistant message.
    const skB = `sess:${sessionScopeFor('account-b')}:${SID}`
    store.set(skB, { threadId: 'job-thread-b', account: 'account-b', toolNames: [], replyText: replyContent(reply), callIds: [], sid: SID })
    const sentBefore = b.sent().length
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.sent().length > sentBefore || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, sentBefore, `nothing is written while the record is in use: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(WAITING)), `account B waited: ${b.logs.join('\n')}`)
    a.answer(sideTurn, 'side answer')
    await side
    const turn = await a.turnWith('second request')
    assert.equal(turn.tid, tid, `the request continues the conversation's thread: ${a.logs.join('\n')}`)
    a.answer(turn, 'second answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'second answer')
    assert.equal(b.sent().length, sentBefore, `account B opened no thread: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(`passing the request to account ${A}`)), b.logs.join('\n'))
    for (const l of b.logs) assert.ok(!l.includes('as a work log') && !l.includes('continued thread'), `nothing was handed over or continued on B: ${l}`)
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// The turn in flight took the record whose thread began as another
// conversation (a background job without tools opened it, and the chat was
// continued on it by mistake): `startedElsewhere` holds for that record, so it
// is not this request's and waiting on it would hold the chat for minutes. The
// request is answered at once on this account, in a thread of its own, with its
// whole history and its newest message; it neither lands on the job's thread
// nor fails.
test('a record in use whose thread began as another conversation makes nobody wait', { timeout: 90_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json')
  const store = createSessionStore({ file })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  const gk = `sess:${sessionKeyScope()}:${SID}`
  try {
    const first = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: SID })
    const opening = await a.turnWith('first request')
    a.answer(opening, 'first answer')
    const reply = (await (await first).json()).choices[0].message
    const side = a.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'user', content: 'the same request as the client rewrote it' }, reply, { role: 'user', content: 'side question' }],
    }, { sessionKey: SID })
    const sideTurn = await a.turnWith('side question')
    assert.equal(sideTurn.tid, opening.tid, `the short request runs on the chat's thread: ${a.logs.join('\n')}`)
    // The job's own record for that thread, written by another host of the
    // same store while the turn runs: a job without tools opened this thread
    // (0.2.0 continued the chat on it), so `startedElsewhere` holds for it.
    // Written through a second instance because this one would give the turn's
    // record back when storing another record of the same thread.
    const otherHost = createSessionStore({ file })
    otherHost.set('job:probe', { threadId: opening.tid, account: A, toolNames: [], replyText: 'memories', callIds: [], sid: SID })
    otherHost.flush()
    otherHost.close?.()
    // The chat's record for that thread is in use for the whole turn.
    assert.ok(store.inUse(gk)?.threadId === sideTurn.tid, `the chat's record for that thread is in use: ${String(store.inUse(gk)?.threadId)}`)
    assert.ok(store.findEntry((e, key) => key === 'job:probe')?.entry?.threadId === sideTurn.tid, 'the job\'s record is readable')
    // The chat's next turn lands on the other account while that turn runs.
    const before = Date.now()
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    const turn = await b.turnWith('second request')
    assert.ok(Date.now() - before < 5_000, 'the request wrote at once, without waiting')
    assert.ok(![...a.logs, ...b.logs].some((l) => l.includes(WAITING)), `nobody waits for a thread that began elsewhere: ${[...a.logs, ...b.logs].join('\n')}`)
    assert.ok(!b.logs.some((l) => l.includes('passing the request to account')), `no redirect: ${b.logs.join('\n')}`)
    assert.notEqual(turn.tid, sideTurn.tid, `not the job's thread: ${b.logs.join('\n')}`)
    // The request's own history reached the backend whole: the first question,
    // its answer and the new question, with the job's note.
    for (const said of ['first request', 'first answer', 'second request']) assert.ok(turn.text.includes(said), `the backend got "${said}": ${turn.text}`)
    b.answer(turn, 'second answer')
    const res = await next
    assert.equal(res.status, 200, `the request was answered: ${b.logs.join('\n')}`)
    assert.equal((await res.json()).choices[0].message.content, 'second answer')
    a.answer(sideTurn, 'side answer')
    await side
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// A readable record of a background job that was given tools, whose reply text
// happens to equal the newest assistant message, is not this request's record:
// its thread is not in this request's history, and the job's own record for
// that thread says the thread began as another conversation. It must not make
// the record in use look readable, or the wait is skipped and the conversation
// starts over on this account.
test('a toolless thread\'s record with the same reply text and tools does not skip the wait', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    const skB = `sess:${sessionScopeFor('account-b')}:${SID}`
    // The job opened the thread (its own record, without tools), and later a
    // record with tools and the same reply text was written under the
    // account's session key.
    store.set('job:probe', { threadId: 'job-thread-b', account: 'account-b', toolNames: [], replyText: 'memories', callIds: [], sid: SID })
    store.set(skB, { threadId: 'job-thread-b', account: 'account-b', toolNames: ['Read'], replyText: replyContent(reply), callIds: [], sid: SID })
    assert.equal(store.findEntry((e) => isToollessRecord(e))?.entry?.threadId, 'job-thread-b', 'the job\'s own record for the thread is the toolless one')
    const sentBefore = b.sent().length
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.sent().length > sentBefore || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, sentBefore, `nothing is written while the record is in use: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(WAITING)), `account B waited: ${b.logs.join('\n')}`)
    a.answer(sideTurn, 'side answer')
    await side
    const turn = await a.turnWith('second request')
    assert.equal(turn.tid, tid, `the request continues the conversation's thread: ${a.logs.join('\n')}`)
    a.answer(turn, 'second answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'second answer')
    assert.equal(b.sent().length, sentBefore, `account B opened no thread: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(`passing the request to account ${A}`)), b.logs.join('\n'))
    for (const l of b.logs) assert.ok(!l.includes('as a work log') && !l.includes('continued thread'), `nothing was handed over or continued on B: ${l}`)
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// A readable record of a thread this request has never seen — another agent of
// the client session wrote it — carries no anchor this history can place, and
// an old record with no anchor is otherwise taken on trust. It is still not
// this request's: it must not make the record in use look readable.
test('a record of another thread, without an anchor this history has, does not skip the wait', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    const skB = `sess:${sessionScopeFor('account-b')}:${SID}`
    store.set(skB, { threadId: 'other-thread-b', account: 'account-b', toolNames: ['Read'], replyText: 'an answer of another conversation', callIds: [], sid: SID })
    const sentBefore = b.sent().length
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.sent().length > sentBefore || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, sentBefore, `nothing is written while the record is in use: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(WAITING)), `account B waited: ${b.logs.join('\n')}`)
    a.answer(sideTurn, 'side answer')
    await side
    const turn = await a.turnWith('second request')
    assert.equal(turn.tid, tid, `the request continues the conversation's thread: ${a.logs.join('\n')}`)
    a.answer(turn, 'second answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'second answer')
    assert.equal(b.sent().length, sentBefore, `account B opened no thread: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(`passing the request to account ${A}`)), b.logs.join('\n'))
    for (const l of b.logs) assert.ok(!l.includes('as a work log') && !l.includes('continued thread'), `nothing was handed over or continued on B: ${l}`)
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// The turn in flight ended by moving the conversation to a different thread:
// it resumed the session by id, found the thread too old to hold anything
// (THREAD_IDLE_MAX_MS), and opened a new thread with the history instead. The
// record it writes back names that new thread, not the thread it held while
// it ran. The request that waited follows the record as written back — the
// account and the thread it names — not the thread it saw in use at arrival.
test('a request that waited follows the record as the turn in flight wrote it back, not the thread it saw in use', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const clock = { ahead: 0 }
  const a = account('account-a', store, { sessionBinding: 'any', now: () => Date.now() + clock.ahead })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  try {
    // The chat's first turn on A, then hours pass: a short request of the
    // same session resuming it by id finds the thread too old to remember
    // anything and opens a new thread with the history.
    const first = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: SID })
    const opening = await a.turnWith('first request')
    a.answer(opening, 'first answer')
    const reply = (await (await first).json()).choices[0].message
    clock.ahead = 300 * 60 * 1000
    const side = a.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'user', content: 'the same request as the client rewrote it' }, reply, { role: 'user', content: 'side question again' }],
    }, { sessionKey: SID })
    const sideTurn = await a.turnWith('side question again')
    assert.notEqual(sideTurn.tid, opening.tid, `the turn in flight moved to a new thread: ${a.logs.join('\n')}`)
    // The chat's next turn lands on the other account while that turn runs.
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.sent().length || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, 0, `nothing is written while the record is in use: ${b.logs.join('\n')}`)
    const arrival = /is in use by a turn in flight \(thread ([0-9a-f]{8})\)/.exec(b.logs.join('\n'))?.[1]
    assert.ok(arrival, `account B waited and named the thread it saw in use: ${b.logs.join('\n')}`)
    // Nothing passes between that turn and the chat's next turn: the account
    // it lands on is back on real time, so the new thread is not moved again
    // on arrival and the record written back is the one it follows.
    clock.ahead = 0
    // The turn in flight ends and writes back the record naming its new thread.
    a.answer(sideTurn, 'side answer')
    await side
    const record = store.peek(`sess:${sessionKeyScope()}:${SID}`)
    assert.equal(record?.threadId, sideTurn.tid, `the record as written back names the new thread: ${a.logs.join('\n')}`)
    // B follows the record as written back: the account it names, for the
    // thread it names — the one the turn in flight opened, not the one B saw
    // in use at arrival.
    const passed = await until(() => b.logs.find((l) => l.includes('passing the request to account')), `account B to pass the request on: ${b.logs.join('\n')}`)
    const forThread = /holds thread ([0-9a-f]{8})/.exec(passed)?.[1]
    assert.equal(forThread, sideTurn.tid.slice(0, 8), `the record as written back decides: ${b.logs.join('\n')}`)
    assert.notEqual(forThread, arrival, `not the thread seen in use at arrival: ${passed}`)
    assert.ok(!b.logs.some((l) => l.includes('still in use after')), `the wait ended when the record was given back: ${b.logs.join('\n')}`)
    assert.equal(b.sent().length, 0, `account B opened no thread: ${b.logs.join('\n')}`)
    for (const l of b.logs) assert.ok(!l.includes('as a work log') && !l.includes('continued thread'), `nothing was handed over on B: ${l}`)
    // Where the holding account then continues is its own lookup: the chat's
    // next turn does not carry the side turn's exchange, so the holding
    // account's content match (the thread the conversation was on before the
    // move) decides, exactly as it does on a tree without this wait. The wait
    // decides only that the request goes there rather than starting over here.
    const carried = await a.turnWith('second request')
    a.answer(carried, 'second answer')
    assert.equal((await (await next).json()).choices[0].message.content, 'second answer')
    assert.equal(b.sent().length, 0, `account B opened no thread: ${b.logs.join('\n')}`)
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// Two requests of one conversation wait for the same record in use (the
// conversation's main request and a retry of it, on two other accounts). When
// the turn in flight ends, neither may open a thread of its own or hand the
// history over as a work log: both are passed to the account the record names.
// They ask different things, so each can be told apart, and what happens on
// the holding account is recorded as the fake socket saw it.
//
// What the holding account does with the second of them is its own decision,
// unchanged by this wait and the same on a tree without it (checked on
// 52bdd20). Both requests end at the same position of the conversation, and
// the first turn takes the content record of that position; by the time the
// second one runs, its history does not hold what the first turn wrote, so it
// is the other branch of that position, not a continuation: it starts a thread
// of its own with its own history as a work log, which is the right thing to
// do. Only the first is asserted to run on the conversation's thread; the
// second is asserted to have been passed there as well, never to have opened a
// thread or written a work log on the account it waited on, and to have
// started exactly one thread of its own on the holding account, carrying its
// own history and nothing of the first request's new turn.
test('two requests waiting on one record both go to the account that holds it', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  const c = account('account-c', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  let answering
  const answeredServed = new Set()
  const seen = []
  const open = new Set()
  // Answer every turn the holding account sends after the short request ends,
  // one at a time. Each message is recorded with what was on the wire when it
  // was sent, so the order of the two writes and whether they overlapped can be
  // read back.
  const answerRest = () => {
    const served = a.sent().length
    answering = setInterval(() => {
      for (const { ws, m } of a.sent().slice(served)) {
        if (answeredServed.has(m)) continue
        answeredServed.add(m)
        const text = String(m.text || '')
        const from = text.includes('from B') ? 'B' : text.includes('from C') ? 'C' : null
        seen.push({ tid: m.thread_id, text, from, inFlight: open.size })
        open.add(m.thread_id)
        if (from) ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: `answer for ${from}` } })
        else {
          ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
          ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        }
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
        open.delete(m.thread_id)
      }
    }, 20)
  }
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    const upTo = chatNext(reply).slice(0, -1)
    const onB = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [...upTo, { role: 'user', content: 'second request from B' }] }, { sessionKey: SID })
    const onC = c.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [...upTo, { role: 'user', content: 'second request from C' }] }, { sessionKey: SID })
    await until(() => b.logs.some((l) => l.includes(WAITING)) && c.logs.some((l) => l.includes(WAITING)), 'both accounts to wait')
    assert.equal(b.sent().length, 0, `B writes nothing while waiting: ${b.logs.join('\n')}`)
    assert.equal(c.sent().length, 0, `C writes nothing while waiting: ${c.logs.join('\n')}`)
    const served = a.sent().length
    answerRest()
    a.answer(sideTurn, 'side answer')
    await side
    const [resB, resC] = await Promise.all([onB, onC])
    assert.equal(resB.status, 200, `B was answered: ${b.logs.join('\n')}`)
    assert.equal(resC.status, 200, `C was answered: ${c.logs.join('\n')}`)
    assert.equal((await resB.json()).choices[0].message.content, 'answer for B')
    assert.equal((await resC.json()).choices[0].message.content, 'answer for C')
    assert.equal(b.sent().length, 0, `B opened no thread: ${b.logs.join('\n')}`)
    assert.equal(c.sent().length, 0, `C opened no thread: ${c.logs.join('\n')}`)
    for (const acc of [b, c]) {
      for (const l of acc.logs) assert.ok(!l.includes('as a work log') && !l.includes('continued thread'), `nothing was handed over on ${acc === b ? 'B' : 'C'}: ${l}`)
      assert.ok(acc.logs.some((l) => l.includes(`passing the request to account ${A}`)), acc.logs.join('\n'))
      assert.ok(!acc.logs.some((l) => l.includes('429')), `no 429 on ${acc === b ? 'B' : 'C'}: ${acc.logs.join('\n')}`)
    }
    const writes = seen.filter((w) => w.text.includes('from B') || w.text.includes('from C'))
    const forB = writes.find((w) => w.text.includes('from B'))
    const forC = writes.find((w) => w.text.includes('from C'))
    assert.ok(forB, `B's request reached the holding account: ${a.logs.join('\n')}`)
    assert.ok(forC, `C's request reached the holding account: ${a.logs.join('\n')}`)
    assert.equal(forB.tid, tid, `B's request runs on the conversation's thread: ${a.logs.join('\n')}`)
    assert.equal(writes.length, 2, `both requests were sent once: ${JSON.stringify(writes)}`)
    for (const w of writes) assert.equal(w.inFlight, 0, `the second write did not overlap the first: ${JSON.stringify(writes)}`)
    // The second request's thread: not the conversation's, not any other
    // conversation's of this file (the job's, the background job's), opened
    // once, and carrying its own history and its own newest message.
    const others = new Set([tid, 'job-thread', 'job-thread-b', 'other-thread-b', sideTurn.tid])
    assert.notEqual(forC.tid, tid, `C's request does not run on the conversation's thread: ${a.logs.join('\n')}`)
    assert.ok(!others.has(forC.tid), `C's request runs on a thread of its own: ${forC.tid}`)
    assert.ok(forC.text.startsWith('Work log of our task so far'), `C's thread got its history: ${forC.text.slice(0, 120)}`)
    for (const said of ['user: first request', 'first answer', 'My new message:\nsecond request from C']) assert.ok(forC.text.includes(said), `C's thread got "${said}": ${forC.text}`)
    assert.ok(!forC.text.includes('second request from B'), `C's thread got nothing of B's turn: ${forC.text}`)
    assert.ok(!writes.some((w) => w.tid === tid && w.text.includes('second request from C')), 'the conversation\'s thread got nothing of C\'s turn')
    const opened = seen.filter((w) => w.tid === forC.tid)
    assert.equal(opened.filter((w) => w.text.includes('load_skill')).length, 1, `C's thread was primed once: ${JSON.stringify(opened.map((w) => w.text.slice(0, 40)))}`)
    assert.equal(new Set(seen.map((w) => w.tid)).size, 2, `the holding account opened no other thread: ${JSON.stringify(seen.map((w) => w.tid))}`)
    assert.ok(!a.logs.some((l) => l.includes('429')), `no 429 on the holding account: ${a.logs.join('\n')}`)
    assert.ok(!a.logs.some((l) => l.includes('is held by another session id')), `the holding account did not treat C as another conversation: ${a.logs.join('\n')}`)
    assert.ok(!a.logs.some((l) => l.includes('left to the text path')), a.logs.join('\n'))
  } finally {
    clearInterval(answering)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
    await c.bridge.close().catch(() => {})
  }
})

// The record in use at arrival and the record read after the wait are the
// same thread T (the turn in flight ended without moving the conversation),
// and the content match is on another thread H: the first thread of this
// session, which account B served before the conversation moved to account A.
// A conversation whose replies repeat ("ok") puts the record on T at the same
// position in this history as the match on H (`replyPosition` of an identical
// reply is the first one), so `ahead` does not say T is further on, and the
// match on H is kept: the request is answered on B, on H, and nothing is
// passed to account A. Only "the record in use at arrival is T" keeps that
// from counting as "behind": without that condition a record on T would make
// the match on H look stale.
test('a content match on this account is kept when the record in use and the record read back are the same thread', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  const gk = `sess:${sessionKeyScope()}:${SID}`
  try {
    // First turn on account B: B's own thread H and its content records.
    const first = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: SID })
    const opening = await b.turnWith('first request')
    b.answer(opening, 'ok')
    const reply = (await (await first).json()).choices[0].message
    // The gateway moves the session to account A: a new thread T, two turns.
    const moved = [{ role: 'user', content: 'first request' }, reply, { role: 'user', content: 'second request' }]
    const second = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: moved }, { sessionKey: SID })
    const secondTurn = await a.turnWith('second request')
    assert.notEqual(secondTurn.tid, opening.tid, 'account A opened a thread of its own')
    a.answer(secondTurn, 'second answer')
    const secondReply = (await (await second).json()).choices[0].message
    const third = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [...moved, secondReply, { role: 'user', content: 'third request' }] }, { sessionKey: SID })
    const thirdTurn = await a.turnWith('third request')
    assert.equal(thirdTurn.tid, secondTurn.tid, `the third turn continues A's thread: ${a.logs.join('\n')}`)
    a.answer(thirdTurn, 'third answer')
    const thirdReply = (await (await third).json()).choices[0].message
    // A short request of the same session, resumed by session id on A, is in
    // flight: A's record on T is in use for the whole turn.
    const side = a.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'user', content: 'third request as the client rewrote it' }, thirdReply, { role: 'user', content: 'side question' }],
    }, { sessionKey: SID })
    const sideTurn = await a.turnWith('side question')
    assert.equal(sideTurn.tid, secondTurn.tid, `the short request runs on A's thread: ${a.logs.join('\n')}`)
    assert.equal(store.inUse(gk)?.threadId, sideTurn.tid, 'the record in use names the conversation\'s thread T')
    // The main request lands on B, whose content record for the first turn is
    // on H and whose history carries the same reply text on T.
    const sentBefore = b.sent().length
    const main = b.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [...moved, secondReply, { role: 'user', content: 'third request' }, thirdReply, { role: 'user', content: 'fourth request' }],
    }, { sessionKey: SID })
    await until(() => b.sent().length > sentBefore || b.logs.some((l) => l.includes(WAITING)), 'account B to wait or to write')
    assert.equal(b.sent().length, sentBefore, `nothing is written while the record is in use: ${b.logs.join('\n')}`)
    assert.ok(b.logs.some((l) => l.includes(WAITING)), `account B waited: ${b.logs.join('\n')}`)
    // The turn in flight ends without moving the conversation: the record as
    // written back is still on T.
    a.answer(sideTurn, 'ok')
    await side
    assert.equal(store.peek(gk)?.threadId, sideTurn.tid, 'the record as written back is still on T')
    // The match on H is kept: B answers the request on its own thread, and
    // does not pass it to account A.
    const turn = await b.turnWith('fourth request')
    assert.equal(turn.tid, opening.tid, `the request continues the content match on H: ${b.logs.join('\n')}`)
    assert.ok(!b.logs.some((l) => l.includes('passing the request to account')), `no redirect to account A: ${b.logs.join('\n')}`)
    assert.ok(!b.logs.some((l) => l.includes('stops before the newest turn')), `the match was not put back: ${b.logs.join('\n')}`)
    b.answer(turn, 'fourth answer')
    const res = await main
    assert.equal(res.status, 200, `the request was answered on B: ${b.logs.join('\n')}`)
    assert.equal((await res.json()).choices[0].message.content, 'fourth answer')
    assert.ok(!a.logs.some((l) => l.includes('429')), `no 429: ${a.logs.join('\n')}`)
  } finally {
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

test('the stand-ins for fetch and WebSocket are taken off again', () => {
  globalThis.fetch = fetchAtLoad
  globalThis.WebSocket = socketAtLoad
})
