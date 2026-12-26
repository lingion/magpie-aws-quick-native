// A thread that was left alone for hours.
//
// The bridge continues a conversation on its Quick thread by sending only the
// newest message: the thread is expected to hold everything before it. After
// a long enough pause it no longer does. The same thread id still answers,
// but as a conversation that starts with the message it was just sent (a
// conversation resumed through a real client after about thirteen hours
// answered that it could see no earlier message; one resumed after nineteen
// minutes remembered). So a thread whose device is gone and whose last turn
// is that old is not continued: the conversation is handed to a new thread
// with what the client sent, the way a conversation the bridge has never seen
// is.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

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

const HOUR = 60 * 60 * 1000
// This file's own identity, for the bridge and for the text path alike (records
// are looked up by it). The text path keeps one connection per identity for the
// whole process, and Bun runs every test file in one process: sharing 'test'
// with another file left one of the two waiting on the other's socket.
const IDENTITY = 'idle-handover'
const MINUTE = 60 * 1000

// One host: a bridge on `store`, whose clock the test can move forward.
const backend = { direct: true, outpostId: async () => '', session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) }

function host(store, clock, { textPath } = {}) {
  const logs = []
  const bridge = createNativeBridge({
    backend,
    sessions: store,
    identity: IDENTITY,
    now: () => clock.frozen ?? (Date.now() + clock.ahead),
    log: (l) => logs.push(l),
    ...(textPath ? { textPath } : {}),
  })
  return { bridge, logs }
}

// `refuseDevice` says whether a device registration is refused right now.
function world(refuseDevice = () => false) {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => {
    let type
    try { type = JSON.parse(init?.body ?? '{}').eventType } catch {}
    return { status: type === 'putOutpost' && refuseDevice() ? 503 : 200 }
  }
  globalThis.WebSocket = FakeSocket
  return () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
}

// Make every record in the file `ms` older, as if that much time had passed
// since it was written.
function ageFile(file, ms) {
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  for (const row of Object.values(stored.entries)) {
    if (Number.isFinite(row.turnAt)) row.turnAt -= ms
    row.at -= ms
  }
  writeFileSync(file, JSON.stringify(stored))
}

// Answer a new thread: its priming turn, then the request turn with `text`.
async function serveNew(index, text = 'done') {
  const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
  await until(() => ws.userMessages().length >= 1, 'the priming turn')
  const tid = ws.userMessages()[0].thread_id
  ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await until(() => ws.userMessages().length >= 2, 'the request turn')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  return { ws, tid }
}

// Answer whatever the bridge does with the second request on socket `index`:
// one message on a continued thread, or a priming turn and the request on a
// new one.
async function serveNext(index) {
  const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
  await until(() => ws.userMessages().length >= 1, 'the first message on the new device')
  const tid = ws.userMessages()[0].thread_id
  const primed = /load_skill|Required first step/i.test(ws.userMessages()[0].text ?? '')
  if (primed) {
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
  }
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'carried on' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  return { ws, tid, primed, asked: ws.userMessages().at(-1).text }
}

const tools = [{ type: 'function', function: { name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: {} } } }]
const opening = [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'the report is about the harbour ledger' }]
const followUp = (reply) => ({ model: 'smart', stream: false, tools, messages: [...opening, reply, { role: 'user', content: 'do all three of them' }] })
const options = { sessionKey: 'window-idle' }

async function firstTurn(h) {
  const first = h.bridge.handle({ model: 'smart', stream: false, tools, messages: opening }, options)
  const { tid } = await serveNew(FakeSocket.open.length, 'three things are left to do')
  const reply = (await (await first).json()).choices[0].message
  return { tid, reply }
}

test('a thread left alone for hours is not continued: the conversation goes to a new thread with what came before', { timeout: 30_000 }, async () => {
  const restore = world()
  const clock = { ahead: 0 }
  const h = host(createSessionStore(), clock)
  try {
    const { tid, reply } = await firstTurn(h)
    await h.bridge.close()
    clock.ahead = 8 * HOUR

    const second = h.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')

    assert.notEqual(next.tid, tid, 'the old thread was not continued')
    assert.ok(next.primed, 'the new thread was set up like any new thread')
    assert.match(next.asked, /harbour ledger/, 'what the user said before reached the new thread')
    assert.match(next.asked, /three things are left to do/, 'so did the answer the user is replying to')
    assert.match(next.asked, /do all three of them/, 'and the new message')
    const said = h.logs.find((l) => /not resuming/.test(l) && l.includes(tid.slice(0, 8)))
    assert.ok(said, `the log says why the thread was left: ${h.logs.filter((l) => /resum|rebind/.test(l)).join(' | ')}`)
    assert.match(said, /idle/, 'and that it was idle')
    assert.ok(!h.logs.some((l) => l.includes('rebinding thread')), 'no device was bound to the old thread')
  } finally {
    await h.bridge.close().catch(() => {})
    restore()
  }
})

test('a thread left alone for twenty minutes is still continued with the new message only', { timeout: 30_000 }, async () => {
  const restore = world()
  const clock = { ahead: 0 }
  const h = host(createSessionStore(), clock)
  try {
    const { tid, reply } = await firstTurn(h)
    await h.bridge.close()
    clock.ahead = 20 * MINUTE

    const second = h.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')

    assert.equal(next.tid, tid, 'the same thread carried on')
    assert.ok(!next.primed, 'with no setup turn')
    assert.match(next.asked, /do all three of them/)
    assert.ok(!/harbour ledger/.test(next.asked), 'and nothing it already holds was sent again')
    assert.ok(h.logs.some((l) => l.includes('rebinding thread')), 'on a new device')
  } finally {
    await h.bridge.close().catch(() => {})
    restore()
  }
})

// Measured with a real client (2026-12-26): a thread left alone for 300
// minutes still remembered what it had been told; one left alone for 345
// minutes answered that it could see no earlier message. A thread idle for
// 300 minutes must therefore not be continued with the new message only.
test('a thread left alone for 300 minutes is not continued: the conversation goes to a new thread with what came before', { timeout: 30_000 }, async () => {
  const restore = world()
  const clock = { ahead: 0 }
  const h = host(createSessionStore(), clock)
  try {
    const { tid, reply } = await firstTurn(h)
    await h.bridge.close()
    clock.ahead = 300 * MINUTE

    const second = h.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')

    assert.notEqual(next.tid, tid, 'the old thread was not continued')
    assert.ok(next.primed, 'the new thread was set up like any new thread')
    assert.match(next.asked, /harbour ledger/, 'what the user said before reached the new thread')
    assert.match(next.asked, /three things are left to do/, 'so did the answer the user is replying to')
    assert.match(next.asked, /do all three of them/, 'and the new message')
    assert.ok(h.logs.some((l) => /not resuming/.test(l) && /idle/.test(l) && l.includes(tid.slice(0, 8))), `the log says why the thread was left: ${h.logs.join(' | ')}`)
  } finally {
    await h.bridge.close().catch(() => {})
    restore()
  }
})

test('a thread left alone for 280 minutes is still continued with the new message only', { timeout: 30_000 }, async () => {
  const restore = world()
  const clock = { ahead: 0 }
  const h = host(createSessionStore(), clock)
  try {
    const { tid, reply } = await firstTurn(h)
    await h.bridge.close()
    clock.ahead = 280 * MINUTE

    const second = h.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')

    assert.equal(next.tid, tid, 'the same thread carried on')
    assert.ok(!next.primed, 'with no setup turn')
    assert.match(next.asked, /do all three of them/)
    assert.ok(!/harbour ledger/.test(next.asked), 'and nothing it already holds was sent again')
  } finally {
    await h.bridge.close().catch(() => {})
    restore()
  }
})

// The limit itself is the boundary: idle for exactly THREAD_IDLE_MAX_MS is
// still continued (the comparison is >, not >=), and one second past it opens
// a new thread with the history. The clock is frozen so that "exactly" is
// exact: with a running clock the check always reads a few milliseconds more.
test('a thread left alone for exactly 285 minutes is still continued with the new message only', { timeout: 30_000 }, async () => {
  const restore = world()
  const clock = { ahead: 0, frozen: Date.now() }
  const h = host(createSessionStore(), clock)
  try {
    const { tid, reply } = await firstTurn(h)
    await h.bridge.close()
    clock.frozen += 285 * MINUTE

    const second = h.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')

    assert.equal(next.tid, tid, 'the same thread carried on')
    assert.ok(!next.primed, 'with no setup turn')
    assert.match(next.asked, /do all three of them/)
    assert.ok(!/harbour ledger/.test(next.asked), 'and nothing it already holds was sent again')
  } finally {
    await h.bridge.close().catch(() => {})
    restore()
  }
})

test('a thread left alone for 285 minutes and one second is not continued: the conversation goes to a new thread with what came before', { timeout: 30_000 }, async () => {
  const restore = world()
  const clock = { ahead: 0, frozen: Date.now() }
  const h = host(createSessionStore(), clock)
  try {
    const { tid, reply } = await firstTurn(h)
    await h.bridge.close()
    clock.frozen += 285 * MINUTE + 1000

    const second = h.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')

    assert.notEqual(next.tid, tid, 'the old thread was not continued')
    assert.ok(next.primed, 'the new thread was set up like any new thread')
    assert.match(next.asked, /harbour ledger/, 'what the user said before reached the new thread')
    assert.match(next.asked, /three things are left to do/, 'so did the answer the user is replying to')
    assert.match(next.asked, /do all three of them/, 'and the new message')
    assert.ok(h.logs.some((l) => /not resuming/.test(l) && /idle/.test(l) && l.includes(tid.slice(0, 8))), `the log says why the thread was left: ${h.logs.join(' | ')}`)
  } finally {
    await h.bridge.close().catch(() => {})
    restore()
  }
})

test('the time of the last turn survives a host restart', { timeout: 30_000 }, async () => {
  const restore = world()
  const dir = mkdtempSync(join(tmpdir(), 'idle-handover-'))
  const file = join(dir, 'threads.json')
  const clock = { ahead: 0 }
  const before = host(createSessionStore({ file }), clock)
  let after
  try {
    const { tid, reply } = await firstTurn(before)
    await before.bridge.close()

    // The rows are dated as if they had just been written again without a
    // turn (a put-back does that): only the time of the turn itself can say
    // how old the thread is.
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    const rows = Object.values(stored.entries)
    assert.ok(rows.length >= 1, 'the turn left a record')
    for (const row of rows) {
      assert.ok(Number.isFinite(row.turnAt), 'each row says when the turn ended')
      row.at += 8 * HOUR
    }
    writeFileSync(file, JSON.stringify(stored))

    // The host is replaced: a new store reads the file, a new bridge serves.
    clock.ahead = 8 * HOUR
    after = host(createSessionStore({ file }), clock)
    const second = after.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')
    assert.notEqual(next.tid, tid, 'the old thread was not continued')
    assert.match(next.asked, /harbour ledger/, 'what came before reached the new thread')
  } finally {
    await before.bridge.close().catch(() => {})
    await after?.bridge.close().catch(() => {})
    restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

// A record written by a version that did not note when the turn ended. Its
// row still says when it was last written, and that is what its age is read
// from: otherwise every conversation that was already old when the plugin was
// updated would be continued once more on a thread that holds nothing.
test('a record without the time of its last turn is judged by when its row was last written', { timeout: 30_000 }, async () => {
  const restore = world()
  const dir = mkdtempSync(join(tmpdir(), 'idle-handover-'))
  const file = join(dir, 'threads.json')
  const clock = { ahead: 0 }
  const before = host(createSessionStore({ file }), clock)
  let after
  try {
    const { tid, reply } = await firstTurn(before)
    await before.bridge.close()

    const stored = JSON.parse(readFileSync(file, 'utf8'))
    for (const row of Object.values(stored.entries)) {
      delete row.turnAt
      row.at -= 9 * HOUR
    }
    writeFileSync(file, JSON.stringify(stored))

    after = host(createSessionStore({ file }), clock)
    const second = after.bridge.handle(followUp(reply), options)
    const next = await serveNext(1)
    assert.ok(await second, 'the request was served')
    assert.notEqual(next.tid, tid, 'the old thread was not continued')
    assert.match(next.asked, /harbour ledger/, 'what came before reached the new thread')
  } finally {
    await before.bridge.close().catch(() => {})
    await after?.bridge.close().catch(() => {})
    restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

// The new thread cannot be set up (the account's connection limit, a device
// registration that is refused). The bridge then hands the conversation to the
// text path, and used to name the thread it had just declined to continue:
// the text path continued it with the new message only, on a thread that held
// nothing.
test('a thread left alone for hours is not handed to the text path either, which starts a new thread itself', { timeout: 40_000 }, async () => {
  const keepAlive = setInterval(() => {}, 1000)
  let refuse = false
  const restore = world(() => refuse)
  const dir = mkdtempSync(join(tmpdir(), 'idle-handover-'))
  const file = join(dir, 'threads.json')
  const clock = { ahead: 0 }
  const before = host(createSessionStore({ file }), clock)
  let after
  try {
    const { tid, reply } = await firstTurn(before)
    await before.bridge.close()
    ageFile(file, 8 * HOUR)

    const store = createSessionStore({ file })
    const handed = []
    after = host(store, clock, { textPath: async (args) => { handed.push(args.options?.replayHint?.threadId ?? 'no thread'); return null } })
    refuse = true
    const declined = await after.bridge.handle(followUp(reply), options)
    assert.deepEqual(handed, [], 'the bridge did not hand the old thread over')
    assert.equal(declined, null, 'it left the request to the caller')

    // What the caller does next: the text path, with the same store.
    refuse = false
    const from = FakeSocket.open.length
    const logs = []
    const served = handleChatCompletions({
      body: followUp(reply),
      outpostMgr: { ensure: async () => backend },
      sessions: store,
      sessionKey: options.sessionKey,
      options: { identity: IDENTITY, log: (l) => logs.push(l), sessionKey: options.sessionKey },
    })
    const turn = await until(() => FakeSocket.open.slice(from).flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))[0], 'the text-path turn')
    assert.notEqual(turn.m.thread_id, tid, 'the old thread was not continued')
    assert.match(turn.m.text, /harbour ledger/, 'what came before reached the new thread')
    assert.match(turn.m.text, /do all three of them/, 'and the new message')
    turn.ws.emit({ type: 'text_delta', thread_id: turn.m.thread_id, payload: { delta: 'carried on' } })
    turn.ws.emit({ type: 'message_complete', thread_id: turn.m.thread_id, payload: {} })
    assert.equal((await served).status, 200)
    assert.ok(logs.some((l) => /idle/.test(l) && l.includes(tid.slice(0, 8))), `the text path says why it left the thread: ${logs.join(' | ')}`)
  } finally {
    clearInterval(keepAlive)
    await before.bridge.close().catch(() => {})
    await after?.bridge.close().catch(() => {})
    restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

// The machine slept: hours passed, and the device of the thread is still an
// object in this process because none of its timers has fired yet. The thread
// is as forgotten as one whose device was closed.
test('a thread left alone for hours is not continued even while its device is still held', { timeout: 30_000 }, async () => {
  const restore = world()
  const clock = { ahead: 0 }
  const h = host(createSessionStore(), clock)
  try {
    const { tid, reply } = await firstTurn(h)
    clock.ahead = 8 * HOUR

    const from = FakeSocket.open.length
    const second = h.bridge.handle(followUp(reply), options)
    const next = await serveNext(from)
    assert.ok(await second, 'the request was served')
    assert.notEqual(next.tid, tid, 'the old thread was not continued')
    assert.match(next.asked, /harbour ledger/, 'what the user said before reached the new thread')
    assert.ok(h.logs.some((l) => /not resuming/.test(l) && /idle/.test(l) && l.includes(tid.slice(0, 8))), 'the log says why')
  } finally {
    await h.bridge.close().catch(() => {})
    restore()
  }
})

// A thread the bridge cannot continue itself is handed to the text path. The
// hand-over says when the thread's last turn ended, so the text path can apply
// the same limit.
test('a thread handed to the text path takes the time of its last turn along', { timeout: 40_000 }, async () => {
  const keepAlive = setInterval(() => {}, 1000)
  let refuse = false
  const restore = world(() => refuse)
  const clock = { ahead: 0 }
  const hints = []
  const h = host(createSessionStore(), clock, { textPath: async (args) => { hints.push(args.options?.replayHint); return null } })
  try {
    const { tid, reply } = await firstTurn(h)
    const ended = Date.now()
    await h.bridge.close()
    clock.ahead = 20 * MINUTE
    refuse = true
    await h.bridge.handle(followUp(reply), options)
    assert.equal(hints.length, 1, 'the thread was handed over')
    assert.equal(hints[0]?.threadId, tid)
    assert.ok(Number.isFinite(hints[0].turnAt), 'with the time of its last turn')
    assert.ok(Math.abs(hints[0].turnAt - ended) < 5000, `which is when the first turn ended: ${hints[0].turnAt - ended} ms off`)
  } finally {
    clearInterval(keepAlive)
    await h.bridge.close().catch(() => {})
    restore()
  }
})
