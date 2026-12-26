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
import { accountFingerprint, createSessionStore, sessionKeyScope } from '../lib/sessions.mjs'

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

function account(identity, store, { sessionBinding = 'quota', peer, busyWaitMs } = {}) {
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
    b.answer(turnB, 'subagent answer')
    assert.equal((await (await onB).json()).choices[0].message.content, 'subagent answer')
    // On the account that holds the main turn.
    const onA = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: subagent }, { sessionKey: SID })
    const turnA = await a.turnWith('subagent: list the files')
    assert.ok(Date.now() - before < 5_000, 'the subagent on account A wrote at once')
    assert.ok(![...a.logs, ...b.logs].some((l) => l.includes(WAITING)), `nobody waited for the main turn: ${[...a.logs, ...b.logs].join('\n')}`)
    a.answer(turnA, 'subagent answer')
    assert.equal((await (await onA).json()).choices[0].message.content, 'subagent answer')
    // The main turn was still unanswered throughout.
    a.answer(sideTurn, 'side answer')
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

// Two requests of one conversation wait for the same record in use (the
// conversation's main request and a retry of it, on two other accounts). When
// the turn in flight ends, neither may open a thread of its own or hand the
// history over as a work log: both are passed to the account the record names.
test('two requests waiting on one record both go to the account that holds it', { timeout: 90_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-flight-')), 'threads.json') })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  const c = account('account-c', store, { sessionBinding: 'any', peer: (who) => (who === A ? a.bridge : null) })
  let answering
  const answeredServed = new Set()
  // Answer every turn the holding account sends after the short request ends.
  // A second copy of a request whose turn is still running is answered there
  // the way any account answers it (pre-existing), so the loop answers turns
  // until both requests are done.
  const answerRest = () => {
    const served = a.sent().length
    answering = setInterval(() => {
      for (const { ws, m } of a.sent().slice(served)) {
        if (answeredServed.has(m)) continue
        answeredServed.add(m)
        if (String(m.text || '').includes('second request')) ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'second answer' } })
        else {
          ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
          ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        }
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
    }, 20)
  }
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    const next = chatNext(reply)
    const onB = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: next }, { sessionKey: SID })
    const onC = c.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: next }, { sessionKey: SID })
    await until(() => b.logs.some((l) => l.includes(WAITING)) && c.logs.some((l) => l.includes(WAITING)), 'both accounts to wait')
    assert.equal(b.sent().length, 0, `B writes nothing while waiting: ${b.logs.join('\n')}`)
    assert.equal(c.sent().length, 0, `C writes nothing while waiting: ${c.logs.join('\n')}`)
    const served = a.sent().length
    answerRest()
    a.answer(sideTurn, 'side answer')
    await side
    const [resB, resC] = await Promise.all([onB, onC])
    assert.equal((await resB.json()).choices[0].message.content, 'second answer')
    assert.equal((await resC.json()).choices[0].message.content, 'second answer')
    assert.equal(b.sent().length, 0, 'B opened no thread')
    assert.equal(c.sent().length, 0, 'C opened no thread')
    for (const acc of [b, c]) {
      for (const l of acc.logs) assert.ok(!l.includes('as a work log') && !l.includes('continued thread'), `nothing was handed over on ${acc === b ? 'B' : 'C'}: ${l}`)
      assert.ok(acc.logs.some((l) => l.includes(`passing the request to account ${A}`)), acc.logs.join('\n'))
    }
    const asked = a.sent().slice(served).map(({ m }) => m)
    assert.ok(asked.some((m) => m.thread_id === tid && String(m.text || '').includes('second request')), `the first of the two runs on the conversation's thread: ${a.logs.join('\n')}`)
  } finally {
    clearInterval(answering)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
    await c.bridge.close().catch(() => {})
  }
})

test('the stand-ins for fetch and WebSocket are taken off again', () => {
  globalThis.fetch = fetchAtLoad
  globalThis.WebSocket = socketAtLoad
})
