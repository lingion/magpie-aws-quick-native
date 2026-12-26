// The text path and a thread that was left alone for hours.
//
// The text path continues a conversation on its Quick thread the way the
// native path does: only the new messages are sent, the thread is expected to
// hold the rest. A thread left alone for long enough no longer does (see
// THREAD_IDLE_MAX_MS in lib/sessions.mjs), and the text path had no check of
// its own: it continued any thread whose record it found, also one the native
// path had just declined.
//
// Locks: the text path notes when a turn ended; a thread idle past the limit
// is not continued and the whole conversation goes to a new thread; one idle
// for minutes is continued as before; a record from before the time was noted
// is judged by when its row was written.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore, replyContent } from '../lib/sessions.mjs'

const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000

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

const SYSTEM = { role: 'system', content: 'You are a test client.' }
const OPENING = [SYSTEM, { role: 'user', content: 'the report is about the harbour ledger' }]
const followUp = [...OPENING, { role: 'assistant', content: 'three things are left to do' }, { role: 'user', content: 'do all three of them' }]
const SID = 'window-idle-text'
// The handler keeps its connection per identity: each scenario has its own.
let seq = 0

// One conversation with a store file: the first turn, then whatever `between`
// does to the file, then the follow-up through a store that has just read it.
const scenario = (between, check, further) => async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const realNow = Date.now
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const keepAlive = setInterval(() => {}, 1000)
  const dir = mkdtempSync(join(tmpdir(), 'text-idle-'))
  const file = join(dir, 'threads.json')
  const outpost = { direct: true, outpostId: async () => '', session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) }
  const identity = `text-idle-${++seq}`
  const logs = []
  const all = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  const ask = async (sessions, messages, answer) => {
    const n = all().length
    const res = handleChatCompletions({
      body: { model: 'smart', stream: false, messages },
      outpostMgr: { ensure: async () => outpost },
      sessions,
      sessionKey: SID,
      options: { identity, log: (l) => logs.push(l), sessionKey: SID },
    })
    const { ws, m } = await until(() => all()[n], `user message #${n + 1}`)
    ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: answer } })
    ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    assert.equal((await res).status, 200)
    return { tid: m.thread_id, text: m.text }
  }
  try {
    const first = createSessionStore({ file })
    const opened = await ask(first, OPENING, 'three things are left to do')
    first.flush()
    const rows = () => Object.values(JSON.parse(readFileSync(file, 'utf8')).entries)
    const rewrite = (fn) => {
      const stored = JSON.parse(readFileSync(file, 'utf8'))
      for (const row of Object.values(stored.entries)) fn(row)
      writeFileSync(file, JSON.stringify(stored))
    }
    await between?.({ rows, rewrite })
    const second = createSessionStore({ file })
    const next = await ask(second, followUp, 'carried on')
    second.flush()
    check({ opened, next, logs, rows })
    if (further) {
      await further({ opened, next, rows, rewrite, again: (messages, answer) => ask(createSessionStore({ file }), messages, answer) })
    }
  } finally {
    clearInterval(keepAlive)
    Date.now = realNow
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
    rmSync(dir, { recursive: true, force: true })
  }
}
const older = (ms) => ({ rewrite }) => rewrite((row) => {
  if (Number.isFinite(row.turnAt)) row.turnAt -= ms
  row.at -= ms
})

test('the text path notes when a turn ended', { timeout: 30_000 }, scenario(
  ({ rows }) => {
    const noted = rows()
    assert.ok(noted.length >= 1, 'the turn left a record')
    for (const row of noted) assert.ok(Number.isFinite(row.turnAt), `each row says when the turn ended: ${JSON.stringify(Object.keys(row))}`)
  },
  () => {},
))

test('a thread left alone for hours is not continued by the text path: the conversation goes to a new thread', { timeout: 30_000 }, scenario(
  older(8 * HOUR),
  ({ opened, next, logs, rows }) => {
    assert.notEqual(next.tid, opened.tid, 'the old thread was not continued')
    assert.deepEqual(rows().filter((r) => r.threadId === opened.tid), [], 'and nothing on disk names it any longer')
    assert.match(next.text, /harbour ledger/, 'what the user said before reached the new thread')
    assert.match(next.text, /three things are left to do/, 'so did the answer the user is replying to')
    assert.match(next.text, /do all three of them/, 'and the new message')
    const said = logs.find((l) => /idle/.test(l) && l.includes(opened.tid.slice(0, 8)))
    assert.ok(said, `the log says why the thread was left: ${logs.join(' | ')}`)
  },
))

test('a thread left alone for twenty minutes is still continued by the text path with the new message only', { timeout: 30_000 }, scenario(
  older(20 * MINUTE),
  ({ opened, next }) => {
    assert.equal(next.tid, opened.tid, 'the same thread carried on')
    assert.match(next.text, /do all three of them/)
    assert.ok(!/harbour ledger/.test(next.text), 'and nothing it already holds was sent again')
  },
))

// A thread idle for 300 minutes was still remembered by Quick when it was
// measured with a real client, and one idle for 345 minutes was not (see
// THREAD_IDLE_MAX_MS). The text path applies the same limit as the native path.
test('a thread left alone for 300 minutes is not continued by the text path: the conversation goes to a new thread', { timeout: 30_000 }, scenario(
  older(300 * MINUTE),
  ({ opened, next, logs, rows }) => {
    assert.notEqual(next.tid, opened.tid, 'the old thread was not continued')
    assert.deepEqual(rows().filter((r) => r.threadId === opened.tid), [], 'and nothing on disk names it any longer')
    assert.match(next.text, /harbour ledger/, 'what the user said before reached the new thread')
    assert.match(next.text, /three things are left to do/, 'so did the answer the user is replying to')
    assert.match(next.text, /do all three of them/, 'and the new message')
    assert.ok(logs.some((l) => /idle/.test(l) && l.includes(opened.tid.slice(0, 8))), `the log says why the thread was left: ${logs.join(' | ')}`)
  },
))

test('a thread left alone for 280 minutes is still continued by the text path with the new message only', { timeout: 30_000 }, scenario(
  older(280 * MINUTE),
  ({ opened, next }) => {
    assert.equal(next.tid, opened.tid, 'the same thread carried on')
    assert.match(next.text, /do all three of them/)
    assert.ok(!/harbour ledger/.test(next.text), 'and nothing it already holds was sent again')
  },
))

// The limit itself is the boundary: idle for exactly THREAD_IDLE_MAX_MS is
// still continued (the comparison is >, not >=), and one second past it opens
// a new thread with the history. The clock is frozen so that "exactly" is
// exact: with a running clock the check always reads a few milliseconds more.
test('a thread left alone for exactly 285 minutes is still continued by the text path', { timeout: 30_000 }, scenario(
  ({ rewrite }) => {
    const t = Date.now()
    rewrite((row) => { if (Number.isFinite(row.turnAt)) row.turnAt = t - 285 * MINUTE; row.at = t - 285 * MINUTE })
    Date.now = () => t
  },
  ({ opened, next }) => {
    assert.equal(next.tid, opened.tid, 'the same thread carried on')
    assert.match(next.text, /do all three of them/)
    assert.ok(!/harbour ledger/.test(next.text), 'and nothing it already holds was sent again')
  },
))

test('a thread left alone for 285 minutes and one second is not continued by the text path: the conversation goes to a new thread', { timeout: 30_000 }, scenario(
  ({ rewrite }) => {
    const t = Date.now()
    rewrite((row) => { if (Number.isFinite(row.turnAt)) row.turnAt = t - (285 * MINUTE + 1000); row.at = t - (285 * MINUTE + 1000) })
    Date.now = () => t
  },
  ({ opened, next, logs, rows }) => {
    assert.notEqual(next.tid, opened.tid, 'the old thread was not continued')
    assert.deepEqual(rows().filter((r) => r.threadId === opened.tid), [], 'and nothing on disk names it any longer')
    assert.match(next.text, /harbour ledger/, 'what the user said before reached the new thread')
    assert.match(next.text, /three things are left to do/, 'so did the answer the user is replying to')
    assert.match(next.text, /do all three of them/, 'and the new message')
    assert.ok(logs.some((l) => /idle/.test(l) && l.includes(opened.tid.slice(0, 8))), `the log says why the thread was left: ${logs.join(' | ')}`)
  },
))

// The rows are dated as if they had been written again just now without a
// turn: only the time of the turn itself can say how old the thread is.
test('a text-path record written again later is still judged by its last turn', { timeout: 30_000 }, scenario(
  ({ rewrite }) => rewrite((row) => { if (Number.isFinite(row.turnAt)) row.turnAt -= 8 * HOUR }),
  ({ opened, next }) => {
    assert.notEqual(next.tid, opened.tid, 'the old thread was not continued')
    assert.match(next.text, /harbour ledger/)
  },
))

test('a text-path record from before the time was noted is judged by when its row was written', { timeout: 30_000 }, scenario(
  ({ rewrite }) => rewrite((row) => { delete row.turnAt; row.at -= 9 * HOUR }),
  ({ opened, next }) => {
    assert.notEqual(next.tid, opened.tid, 'the old thread was not continued')
    assert.match(next.text, /harbour ledger/)
  },
))

// A turn that continues a thread is a turn: the thread is as young as that
// turn, not as old as the first one. Two gaps of 280 minutes each, nine hours
// and twenty in all.
test('a thread used again 280 minutes later is still continued 280 minutes after that', { timeout: 30_000 }, scenario(
  older(280 * MINUTE),
  () => {},
  async ({ opened, next, again, rewrite }) => {
    assert.equal(next.tid, opened.tid, 'the second turn continued the thread')
    rewrite((row) => { if (Number.isFinite(row.turnAt)) row.turnAt -= 280 * MINUTE; row.at -= 280 * MINUTE })
    const third = await again([...followUp, { role: 'assistant', content: 'carried on' }, { role: 'user', content: 'and the fourth one too' }], 'done')
    assert.equal(third.tid, opened.tid, 'the third turn continued it too')
    assert.match(third.text, /and the fourth one too/)
    assert.ok(!/harbour ledger/.test(third.text), 'with the new message only')
  },
))

// The native path hands a thread over when it cannot continue it itself. The
// hand-over says when the thread's last turn ended, and the same limit holds.
const handedOver = (turnAt) => ({
  threadId: 'thread-handed-over', hashes: Array.from({ length: 12 }, (_, i) => `position-${i}`), scope: 'handed', sessionKey: SID, sessionKeys: [],
  replyText: replyContent(followUp[followUp.length - 2]), turnAt,
})
const handover = (ageMs, check) => async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const keepAlive = setInterval(() => {}, 1000)
  const outpost = { direct: true, outpostId: async () => '', session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) }
  const logs = []
  try {
    const res = handleChatCompletions({
      body: { model: 'smart', stream: false, messages: followUp },
      outpostMgr: { ensure: async () => outpost },
      sessions: createSessionStore(),
      sessionKey: SID,
      options: { identity: `text-idle-${++seq}`, log: (l) => logs.push(l), sessionKey: SID, replayHint: handedOver(Date.now() - ageMs) },
    })
    const { ws, m } = await until(() => FakeSocket.open.flatMap((w) => w.userMessages().map((m) => ({ ws: w, m })))[0], 'the turn')
    ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'carried on' } })
    ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    assert.equal((await res).status, 200)
    check({ tid: m.thread_id, text: m.text, logs })
  } finally {
    clearInterval(keepAlive)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
}

test('a thread handed over twenty minutes after its last turn is continued', { timeout: 30_000 }, handover(20 * MINUTE, ({ tid, text, logs }) => {
  assert.equal(tid, 'thread-handed-over', `the log: ${logs.join(' | ')}`)
  assert.match(text, /do all three of them/)
  assert.ok(!/harbour ledger/.test(text), 'with the new message only')
}))

test('a thread handed over eight hours after its last turn is not continued', { timeout: 30_000 }, handover(8 * HOUR, ({ tid, text, logs }) => {
  assert.notEqual(tid, 'thread-handed-over')
  assert.match(text, /harbour ledger/, 'the whole conversation went to the new thread')
  assert.ok(logs.some((l) => /idle/.test(l) && l.includes('thread-h')), `the log says why: ${logs.join(' | ')}`)
}))
