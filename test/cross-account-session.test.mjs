// A session that the gateway moves to another account keeps its context.
//
// magpie routes a conversation to the account that answered it while that
// account can answer, and to another one when it rests, runs out of its
// allowance or fails (affinity.json, live: 344 of 677 aws-quick sessions
// changed account mid-conversation). Amazon Quick keeps a thread on the tenant
// of the account that opened it: the same thread id on a second account is
// empty (verified live 2026-12-19, two accounts of two tenants, the model
// answered "none"). A plugin cannot pin a request to an account — the gateway
// decides — so the session has to continue where it lands.
//
// Locks: a session id whose thread lives on another account is carried on
// in a thread of this account, which gets the conversation once as a work log
// (workLog), and the entry then names this account.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore, sessionKeyScope } from '../lib/sessions.mjs'

// The bridge's own waits are unref'd: keep the loop alive until the end.
let alive
test.before(() => { alive = setInterval(() => {}, 1000) })
test.after(() => clearInterval(alive))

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

// `sessionBinding` defaults to 'any' here: these cases are about the carry
// mechanics (how a carried conversation is written), not about when a carry is
// allowed. The policy itself is tested in session-binding-policy.test.mjs.
const fetchAtLoad = globalThis.fetch
const socketAtLoad = globalThis.WebSocket

function harness(identity, file, store, { sessionBinding = 'any' } = {}) {
  // Each account gets its own sockets: both bridges run in one process here,
  // and a shared list would hand the second account the first one's socket.
  const mine = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = class extends FakeSocket {
    constructor(url) { super(url); mine.push(this) }
  }
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    // The plugin host keeps one store per account, all on one file (see the
    // sessionKeyScope keys): the second account reads what the first wrote.
    sessions: store ?? createSessionStore({ file }),
    identity,
    sessionBinding,
    log: (l) => logs.push(l),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  // The priming turn loads the skill; the request turn (or, on a new thread
  // carrying a session from another account, the written history turns) then
  // arrive. Answer every turn that is not the last one so the bridge moves on,
  // and return the thread id plus the last request's text.
  const answerTurns = async (ws, { untilText, maxTurns = 12 } = {}) => {
    for (let i = 0; i < maxTurns; i++) {
      await until(() => ws.userMessages().length > i, `turn ${i + 1}`, 30_000)
      const m = ws.userMessages()[i]
      if (untilText && String(m.text || '').includes(untilText)) return { tid: m.thread_id, text: m.text }
      // Not the turn we are waiting for: answer it and let the bridge continue.
      ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
      ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
      ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    }
    throw new Error('the request turn never arrived')
  }
  return { bridge, logs, restore, answerTurns, sockets: () => mine }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('a session moved to another account carries on in a thread of its own that gets the whole conversation', { timeout: 60_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-xacct-')), 'threads.json')
  const a = harness('account-a', file)
  let b
  try {
    // 1. Account A opens the session's thread.
    const first = a.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: 'sess-1' })
    const wsA = await until(() => a.sockets()[0], 'socket')
    const { tid } = await a.answerTurns(wsA, { untilText: 'first request' })
    wsA.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'first answer' } })
    wsA.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.content, 'first answer')
    await a.bridge.close().catch(() => {})
    // The store writes behind the turn (200 ms); the second account reads the
    // same file, so the entry has to be on disk before it looks.
    await until(() => {
      try { return Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries || {}).length > 0 } catch { return false }
    }, 'the first account’s thread on disk')

    // 2. The gateway moves the session to account B (A rests, or is out of
    //    its allowance). B has no such thread: its tenant never saw it.
    b = harness('account-b', file)
    const history = [
      { role: 'user', content: 'first request' },
      reply,
      { role: 'user', content: 'second request' },
    ]
    const second = b.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: history }, { sessionKey: 'sess-1' })
    const wsB = await until(() => b.sockets()[0], 'socket on the second account')
    const { tid: tidB } = await b.answerTurns(wsB, { untilText: 'second request' })
    wsB.emit({ type: 'text_delta', thread_id: tidB, payload: { delta: 'second answer' } })
    wsB.emit({ type: 'message_complete', thread_id: tidB, payload: {} })
    const out = (await (await second).json()).choices[0].message
    assert.equal(out.content, 'second answer')

    assert.ok(!b.logs.some((l) => l.includes('replaying into a new thread')), 'the transcript was not replayed as one block')
    // The bridge recognised that the thread belongs to another account. This
    // line is what tells the two paths apart: without it the request would
    // have been treated as a session with no thread at all, and the history
    // written blind.
    assert.ok(b.logs.some((l) => l.includes('is held by another account')), 'the cross-account thread was recognised')
    const turns = wsB.userMessages()
    assert.equal(turns.length, 2, 'the priming turn, then the conversation in one message')
    for (const s of ['first request', 'first answer', 'My new message:\nsecond request']) assert.ok(turns[1].text.includes(s), s)

    // 3. The entry names this account now: the next turn here continues it
    //    instead of writing the history again.
    const third = b.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [...history, out, { role: 'user', content: 'third request' }] }, { sessionKey: 'sess-1' })
    // The third turn reopens the thread's device, which may be a new socket.
    const wsB2 = await until(() => b.sockets().find((s) => s.userMessages().some((t) => String(t.text || '').includes('third request'))), 'the third turn')
    const lastB = wsB2.userMessages().filter((t) => String(t.text || '').includes('third request')).pop()
    wsB2.emit({ type: 'text_delta', thread_id: lastB.thread_id, payload: { delta: 'third answer' } })
    wsB2.emit({ type: 'message_complete', thread_id: lastB.thread_id, payload: {} })
    await third
    assert.equal(b.logs.filter((l) => l.includes('as a work log')).length, 1, 'the history was handed over once, not on every turn')
    assert.equal(lastB.thread_id, tidB, 'the third turn continues the thread the second account wrote')
  } finally {
    await a.bridge.close().catch(() => {})
    await b?.bridge.close().catch(() => {})
    // newest first: b saved a's stand-ins as what to put back
    b?.restore()
    a.restore()
  }
})

// The gateway moves a session between accounts in both directions (A rests,
// B rests, A serves again), and every move used to leave the older account's
// key naming the thread the session had left. The next request on that
// account read the stale entry first and continued a thread that was missing
// the turns in between: one conversation, two threads, and an answer that
// belonged to an earlier turn (live 2026-12-20, Claude Code: the fifth turn
// answered from the thread of the third). The newest state of the session is
// the thread the last request wrote, whichever account it is on.
test('a session that bounces between two accounts keeps one thread per account, the newest one', { timeout: 90_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-xbounce-')), 'threads.json')
  const tools = [tool('Read')]
  const a = harness('account-a', file)
  let b
  const turn = async (h, history, answer, key = 'sess-2') => {
    const mark = history[history.length - 1].content
    const req = h.bridge.handle({ model: 'smart', stream: false, tools, messages: history }, { sessionKey: key })
    // Turns the bridge writes ahead of the request (the priming turn, the
    // history of a session carried over) are answered one at a time; the turn
    // carrying the newest message is the request.
    let m
    for (let i = 0; ; i++) {
      const ws = await until(() => h.sockets().find((s) => s.userMessages().length > i), `turn ${i + 1}`)
      m = ws.userMessages()[i]
      if (String(m.text || '').includes(mark)) break
      ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
      ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
      ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    }
    const ws = h.sockets().find((s) => s.userMessages().includes(m))
    ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: answer } })
    ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    const msg = (await (await req).json()).choices[0].message
    // The bridge stores the turn's entry after the response is delivered: wait
    // for it, or the next account reads the record from before this turn.
    await new Promise((r) => setTimeout(r, 400))
    return { thread: m.thread_id, reply: msg }
  }
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 300))
    return until(() => {
      try { return Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries || {}).length > 0 } catch { return false }
    }, 'entries on disk')
  }
  try {
    // Turn 1 on A.
    const t1 = await turn(a, [{ role: 'user', content: 'one' }], 'answer one')
    await settle()
    await a.bridge.close().catch(() => {})
    // Turn 2 on B: the session moved, the history is written here.
    b = harness('account-b', file)
    const t2 = await turn(b, [{ role: 'user', content: 'one' }, t1.reply, { role: 'user', content: 'two' }], 'answer two')
    await settle()
    assert.ok(b.logs.some((l) => l.includes('is held by another account')), 'B carried the session over')
    await b.bridge.close().catch(() => {})
    // Turn 3 back on A: A's key still names the thread of turn 1, which never
    // saw turn 2. The conversation goes on as a thread of A again, with all of
    // it written, and the stale pointer is gone.
    const a2 = harness('account-a', file)
    try {
      const t3 = await turn(a2, [
        { role: 'user', content: 'one' }, t1.reply,
        { role: 'user', content: 'two' }, t2.reply,
        { role: 'user', content: 'three' },
      ], 'answer three')
      assert.ok(a2.logs.some((l) => l.includes('is held by another account')), 'A carried the session back')
      assert.notEqual(t3.thread, t1.thread, 'the stale thread of turn 1 is not continued')
      const ws = a2.sockets().flatMap((s) => s.userMessages())
      assert.ok(ws.some((t) => String(t.text || '').includes('two')), 'the turn that happened on B is part of the conversation')
      // And the next turn on A continues the thread it just wrote.
      const t4 = await turn(a2, [
        { role: 'user', content: 'one' }, t1.reply,
        { role: 'user', content: 'two' }, t2.reply,
        { role: 'user', content: 'three' }, t3.reply,
        { role: 'user', content: 'four' },
      ], 'answer four')
      assert.equal(t4.thread, t3.thread, 'the fourth turn continues the thread the third wrote')
    } finally {
      await a2.bridge.close().catch(() => {})
      a2.restore()
    }
  } finally {
    await a.bridge.close().catch(() => {})
    await b?.bridge.close().catch(() => {})
    // newest first: b saved a's stand-ins as what to put back
    b?.restore()
    a.restore()
  }
})

// Answer every user turn that arrives, across all sockets of one harness,
// until one of them asks `matchText`; that one gets `answer` and is returned.
// Turns are answered in the order they arrive: a new thread starts with its
// priming turn, which the bridge waits on before it sends the request.
async function answerUntil(h, matchText, answer, ms = 30_000) {
  const answered = new Set()
  const end = Date.now() + ms
  while (Date.now() < end) {
    for (const sock of h.sockets()) {
      for (const m of sock.userMessages()) {
        if (answered.has(m)) continue
        answered.add(m)
        if (String(m.text || '').includes(matchText)) {
          sock.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: answer } })
          sock.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
          return m
        }
        sock.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        sock.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
    }
    await tick()
  }
  throw new Error(`timed out waiting for the turn asking ${matchText}`)
}

// A client session id covers every agent of that client session: Claude Code
// gives its main agent and each subagent the same id. The record under the id
// names whichever thread wrote last, so a request must be checked against the
// record's own reply before the record is followed — otherwise the main agent
// is moved onto a subagent's thread, or a content match that carries the whole
// conversation is thrown away as "stale".
test('a subagent that shares the session id does not take the main agent to its thread', { timeout: 90_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-subsess-')), 'threads.json')
  const tools = [tool('Read')]
  const h = harness('account-a', file)
  const turn = async (history, answer) => {
    const mark = history[history.length - 1].content
    const req = h.bridge.handle({ model: 'smart', stream: false, tools, messages: history }, { sessionKey: 'sess-sub' })
    const m = await answerUntil(h, mark, answer)
    const msg = (await (await req).json()).choices[0].message
    // The entry is stored after the response is delivered.
    await new Promise((r) => setTimeout(r, 300))
    return { thread: m.thread_id, reply: msg }
  }
  try {
    const main1 = await turn([{ role: 'user', content: 'main one' }], 'answer main one')
    // The subagent writes its record after the main agent's turn: the session
    // key now names the subagent's thread.
    const sub1 = await turn([{ role: 'user', content: 'sub one' }], 'answer sub one')
    assert.notEqual(sub1.thread, main1.thread, 'the subagent got a thread of its own')
    // The main agent asks again with its own history: it continues its own
    // thread, not the subagent's, whatever the session record says.
    const main2 = await turn([
      { role: 'user', content: 'main one' }, main1.reply,
      { role: 'user', content: 'main two' },
    ], 'answer main two')
    assert.equal(main2.thread, main1.thread, 'the main agent continued its own thread')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// The carry branch takes both session keys before it writes any history, so
// that the next request cannot read a stale pointer; every ending but a
// completed turn hands them back. A carry that fails before writing (the
// account cannot register a device) must leave the session exactly where it
// was, or both accounts lose their pointer to the thread and the next request
// replays the transcript.
test('a carry that fails before it wrote any history puts both session keys back', { timeout: 90_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-carryfail-')), 'threads.json')
  const tools = [tool('Read')]
  // One store object per test, shared by both bridges: the plugin host keeps
  // one store per account, and a second instance over the same file is what
  // the merge exists for — but a bridge that is closed without flushing holds
  // a snapshot that would overwrite the file later (see closeDevice). The
  // restore of a failed carry is checked here, not the merge.
  const store = createSessionStore({ file })
  const a = harness('account-a', file, store)
  let reply
  try {
    const req = a.bridge.handle({ model: 'smart', stream: false, tools, messages: [{ role: 'user', content: 'one' }] }, { sessionKey: 'sess-fail' })
    await answerUntil(a, 'one', 'answer one')
    reply = (await (await req).json()).choices[0].message
    // The store writes on a short timer, and this account's host goes away
    // right after the turn: flush it the way a host restart would not.
    await new Promise((r) => setTimeout(r, 600))
    const keysBefore = readKeys(file)
    assert.ok(keysBefore.some((k) => k.includes('sess:')), 'the session keys are on disk')
  } finally {
    await a.bridge.close().catch(() => {})
    a.restore()
  }
  const keysBefore = readKeys(file)
  assert.equal(keysBefore.length, 2, 'one session key per account scope')
  // Account B carries the session, and its device registration fails: the
  // request fails (there is nowhere else to go), and both keys A wrote must
  // still be there. `sessions` is a stand-in whose `take` is visible here, so
  // the request ends the moment the carry takes the keys.
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ status: 500 })
  const taken = []
  const seen = {
    ...store,
    has: (k) => store.has(k),
    peek: (k) => store.peek(k),
    findEntry: (p) => store.findEntry(p),
    take: (k) => { const e = store.take(k); if (e) taken.push(k); return e },
    set: (k, e) => store.set(k, e),
    drop: (k) => store.drop(k),
  }
  const b = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: seen,
    identity: 'account-b',
    // The record names no failure, so the default binding would refuse the
    // request instead of carrying it, and nothing would be taken at all.
    sessionBinding: 'any',
    deviceWaitMs: 1500,
    log: (l) => b.logs.push(l),
  })
  b.logs = []
  try {
    await b.handle({
      model: 'smart', stream: false, tools,
      messages: [{ role: 'user', content: 'one' }, reply, { role: 'user', content: 'two' }],
    }, { sessionKey: 'sess-fail' }).then((r) => r?.json?.()).catch(() => {})
    // Account B can only see the shared key: this account's own key lives in
    // A's scope and is never read here. Both are on disk before and after.
    const shared = keysBefore.filter((k) => k.includes(SHARED_PREFIX))
    assert.equal(shared.length, 1, 'one shared session key')
    assert.ok(taken.includes(shared[0]), 'the carry took the shared session key')
    // The restore is written on the store's own timer.
    await new Promise((r) => setTimeout(r, 400))
    assert.deepEqual(readKeys(file), keysBefore, `both session keys are still on disk after the failed carry ${JSON.stringify({ disk: readKeys(file), before: keysBefore, taken, log: b.logs, journal: (() => { try { return readFileSync(file + '.claims', 'utf8') } catch (e) { return String(e) } })() })}`)
  } finally {
    globalThis.fetch = realFetch
    await b.close().catch(() => {})
  }
})

// The shared key's scope prefix, from the module that builds it.
const SHARED_PREFIX = `sess:${sessionKeyScope()}:`

function readKeys(file) {
  try {
    return Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries || {}).filter((k) => k.includes('sess:')).sort()
  } catch { return [] }
}

// Bun runs every test file in one process: a stand-in left on the globals here
// answered the network calls of the files that ran after this one.
test('the stand-ins for fetch and WebSocket are taken off again', () => {
  assert.equal(globalThis.fetch, fetchAtLoad)
  assert.equal(globalThis.WebSocket, socketAtLoad)
})
