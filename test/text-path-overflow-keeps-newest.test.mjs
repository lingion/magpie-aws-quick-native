// The text path and a frame that only overflows once it is escaped.
//
// Quick refuses a user_message whose JSON frame is over 64 KB (the frame is
// JSON, so a quote, a backslash and a newline each cost two bytes there). The
// text path renders the transcript with a budget measured in raw bytes, and the
// same budget is what its last-resort cut uses: a transcript that fits the raw
// budget can still be refused whole, and a cut that keeps only the head drops
// the newest user message, which rides the end of the text.
//
// Locks: a transcript that overflows only in the frame reaches Quick under the
// limit, with the newest user message whole; one whose newest message is itself
// over the room keeps that message's head and tail, still under the limit.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { frameBytes, escapedBytes, capMiddle, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

const MINUTE = 60 * 1000
// Every line is made of the three characters that grow in a JSON frame: a
// quote, a backslash and a newline (each 2 bytes escaped, 1 raw).
const loud = (n) => `entry ${n}: "a" \\b\\ \\ "c"\n\\d "e" \\ \\ "f"\n`.repeat(6)

const newest = 'NEWEST-ZEBRA-8842 do all three of them now'
const newestHead = 'NEWEST-HEAD-1199'
const newestTail = 'NEWEST-TAIL-7733'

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

// One conversation whose first turn is answered, whose record is then dated
// 300 minutes back, and whose follow-up therefore opens a new thread with the
// whole history.
let seq = 0
const scenario = (history, followUp, check, extra = {}) => async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const keepAlive = setInterval(() => {}, 1000)
  const dir = mkdtempSync(join(tmpdir(), 'text-overflow-'))
  const file = join(dir, 'threads.json')
  const outpost = { direct: true, outpostId: async () => '', session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) }
  const identity = `text-overflow-${++seq}`
  const SID = `window-overflow-${seq}`
  const logs = []
  const all = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  const ask = async (sessions, messages, answer) => {
    const n = all().length
    const res = handleChatCompletions({
      body: { model: 'smart', stream: false, messages, ...(extra.body ?? {}) },
      outpostMgr: { ensure: async () => outpost },
      sessions,
      sessionKey: SID,
      options: { identity, log: (l) => logs.push(l), sessionKey: SID },
    })
    const { ws, m } = await until(() => all()[n], `user message #${n + 1}`)
    ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: answer } })
    ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    assert.equal((await res).status, 200)
    return { tid: m.thread_id, m }
  }
  try {
    const first = createSessionStore({ file })
    const opened = await ask(first, history, 'three things are left to do')
    first.flush()
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    for (const row of Object.values(stored.entries)) {
      if (Number.isFinite(row.turnAt)) row.turnAt -= 300 * MINUTE
      row.at -= 300 * MINUTE
    }
    writeFileSync(file, JSON.stringify(stored))
    const second = createSessionStore({ file })
    const next = await ask(second, [...history, { role: 'assistant', content: 'three things are left to do' }, ...followUp], 'carried on')
    second.flush()
    check({ opened, next, logs })
  } finally {
    clearInterval(keepAlive)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
    rmSync(dir, { recursive: true, force: true })
  }
}

function historyFor(lines) {
  const msgs = [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: loud(0) }]
  for (let i = 1; i <= lines; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: loud(i) })
  return msgs
}

// A transcript that fits the raw budget and only overflows once escaped.
const history = historyFor(235)

test('a transcript that overflows only in the frame reaches Quick under the limit with the newest message whole', { timeout: 30_000 }, scenario(
  history,
  [{ role: 'user', content: newest }],
  ({ opened, next }) => {
    assert.notEqual(next.tid, opened.tid, 'the idle thread was not continued: the history went to a new thread')
    const frameNow = frameBytes(next.tid, next.m)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(next.m.text.includes(newest), `the newest user message was cut out of what reached Quick: ${next.m.text.slice(-400)}`)
  },
))

// The newest message is itself over the room: it keeps its head and its tail.
const bigNewest = `${newestHead}\n${loud(4000)}${newestTail}`

test('a newest message over the frame keeps its head and its tail, and the frame stays under the limit', { timeout: 30_000 }, scenario(
  history,
  [{ role: 'user', content: bigNewest }],
  ({ opened, next }) => {
    assert.notEqual(next.tid, opened.tid, 'the idle thread was not continued')
    const frameNow = frameBytes(next.tid, next.m)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(next.m.text.includes(newestHead), `the head of the newest message was cut: ${next.m.text.slice(-400)}`)
    assert.ok(next.m.text.includes(newestTail), `the tail of the newest message was cut: ${next.m.text.slice(-400)}`)
  },
))

// The cut of the text alone is not the frame: the separator between the tool
// preamble and the text, and the marker the cut adds, are bytes in the frame
// too. A room computed by subtracting a hand-counted separator from the limit
// is over by those bytes whenever the text lands exactly on the room. The scan
// below walks the text one byte at a time across that landing point, so the
// exact-fit case is certainly in it.
const toolFor = (description) => ({ type: 'function', function: { name: 'read_file', description, parameters: { type: 'object', properties: { Path: { type: 'string' } } } } })
// Wide enough that the preamble survives the room test beside the text.
const preambleTool = toolFor(`Read a file from the machine. ${'d'.repeat(3000)}`)
const scanHistory = historyFor(232)
const scanBody = (n) => `SCAN-MARK-${n} ${'q"'.repeat(n)}`
const scanLengths = Array.from({ length: 40 }, (_, i) => 43_000 + i)

test('with the tool preamble kept, every text length across the exact fit stays under the frame limit', { timeout: 60_000 }, async () => {
  const cases = []
  for (const n of scanLengths) {
    let got
    await scenario(
      scanHistory,
      [{ role: 'user', content: scanBody(n) }],
      ({ opened, next }) => { got = { n, opened, next } },
      { body: { toolConvention: 'tag', tools: [preambleTool] } },
    )()
    cases.push(got)
  }
  const over = cases
    .map(({ n, next }) => ({ n, frame: frameBytes(next.tid, next.m), text: next.m.text }))
    .filter(({ frame }) => frame > UPSTREAM_TEXT_LIMIT)
  assert.deepEqual(
    over.map(({ n, frame }) => `${n}: ${frame}`),
    [],
    `these frames are over ${UPSTREAM_TEXT_LIMIT}: ${over.map(({ n, frame }) => `${n}: ${frame}`).join(', ')}`,
  )
  for (const { n, text } of cases.map(({ n, next }) => ({ n, text: next.m.text }))) {
    assert.ok(text.includes(`SCAN-MARK-${n}`), `the newest message of case ${n} was cut out of the frame`)
  }
})


// The turn text cap is sized against the instruction block that shares its
// frame. Sized on the block's raw bytes, a block that is mostly quotes and
// backslashes (a tool list whose names carry them) grows up to twice as much
// once escaped, and the frame goes over the limit with the text already at
// the cap: Quick drops the whole message. A request with no system message
// leaves setInstructions nothing to clip, so the text cap alone has to hold.
// A harness that runs a single text-path request (no session ageing) and hands
// back the user_message frame Quick received, so a frame-size check can read
// the real wire bytes.
let overflowSeq = 0
function overflowHarness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const sessions = createSessionStore()
  const outpost = { direct: true, outpostId: async () => '', session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) }
  const identity = `overflow-${++overflowSeq}`
  const ask = (body, options = {}) => handleChatCompletions({
    body: { model: 'smart', stream: false, ...body },
    outpostMgr: { ensure: async () => outpost },
    sessions,
    options: { identity, log: () => {}, ...options },
  })
  const turn = async (n) => {
    const all = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
    const { ws, m } = await until(() => all()[n - 1], `user message #${n}`)
    return { ws, m }
  }
  const reply = (tid, text) => {
    const ws = FakeSocket.open[0]
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  }
  return {
    ask, turn, reply,
    restore() { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket },
  }
}

// The turn text cap is sized against the instruction block that shares its
// frame. Sized on the block's raw bytes, a block that is mostly quotes and
// backslashes (a tool list whose names carry them) grows up to twice as much
// once escaped, and the frame goes over the limit with the text already at
// the cap: Quick drops the whole message. A request with no system message
// leaves setInstructions nothing to clip, so the text cap alone has to hold.
const escapedToolName = (n) => `web_search${'\\"'.repeat(n)}`
const escapedNameTool = (n) => ({
  type: 'function',
  function: {
    name: escapedToolName(n),
    description: `Search. ${'d'.repeat(7000)}`,
    parameters: { type: 'object', properties: { Q: { type: 'string' } } },
  },
})

test('the turn text cap is sized against the escaped instruction block, so the frame stays under the limit', { timeout: 30_000 }, async () => {
  const h = overflowHarness()
  try {
    const msgs = [{ role: 'user', content: `X"${'q"'.repeat(40000)} NEWEST-ESCAPED-MARK` }]
    const pending = h.ask({ messages: msgs, tools: [escapedNameTool(1500)] }, { toolConvention: 'tag' })
    const { m } = await h.turn(1)
    const frameNow = frameBytes(m.thread_id, m)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(m.text.includes('NEWEST-ESCAPED-MARK'), `the newest user message was cut: ${m.text.slice(-400)}`)
    h.reply(m.thread_id, 'ok')
    assert.equal((await pending).status, 200)
  } finally { h.restore() }
})

// The room left for the body under a kept tool preamble is the frame minus the
// preamble and the separator that joins them. The separator is "\n\n", 4
// escaped bytes in the frame, not the 2 a hand-counted constant assumed: a room
// computed by subtracting 2 lets a body that lands exactly on the room join
// into a frame two bytes over the limit. A request with no system message
// leaves setInstructions nothing to clip, so the cap alone has to hold, and the
// body cut under the kept preamble must fit the frame.
test('a body cut to the room under a kept preamble still fits the frame once joined', { timeout: 30_000 }, async () => {
  const h = overflowHarness()
  try {
    const msgs = [{ role: 'user', content: `X"${'q"'.repeat(40000)} NEWEST-ROOM-MARK` }]
    const pending = h.ask({ messages: msgs, tools: [escapedNameTool(1500)] }, { toolConvention: 'tag' })
    const { m } = await h.turn(1)
    const frameCap = UPSTREAM_TEXT_LIMIT - escapedBytes(m.custom_prompt ?? '') - 1024
    assert.ok(escapedBytes(m.text) <= frameCap, `the body is ${escapedBytes(m.text)} bytes against a cap of ${frameCap}`)
    const frameNow = frameBytes(m.thread_id, m)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(m.text.includes('NEWEST-ROOM-MARK'), `the newest user message was cut: ${m.text.slice(-400)}`)
    h.reply(m.thread_id, 'ok')
    assert.equal((await pending).status, 200)
  } finally { h.restore() }
})

// When the cached thread is gone server-side the turn is retried once on a
// fresh thread with the whole transcript. That retry frame was sized on raw
// bytes and cut from the head: a transcript that overflows only once escaped
// went out whole (Quick drops it), and a head-only cut dropped the newest user
// message, which rides the end of the transcript. The retry must stay under
// the limit measured in frame bytes, with the newest message intact.
const retryHistory = [{ role: 'user', content: 'start' }]
for (let i = 0; i < 200; i++) retryHistory.push({ role: i % 2 ? 'assistant' : 'user', content: loud(i) })
const retryNewest = 'RETRY-NEWEST-MARK-7781 do this now'

test('the retry on a fresh thread keeps the newest message and stays under the frame limit', { timeout: 30_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const keepAlive = setInterval(() => {}, 1000)
  const sessions = createSessionStore()
  const outpost = { direct: true, outpostId: async () => '', session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) }
  const identity = `retry-${++seq}`
  const all = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  const ask = (messages) => handleChatCompletions({
    body: { model: 'smart', stream: false, messages, tools: [preambleTool] },
    outpostMgr: { ensure: async () => outpost },
    sessions,
    options: { identity, log: () => {}, sessionKey: `retry-window-${seq}` },
  })
  const answer = (ws, tid, text) => {
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  }
  try {
    const first = ask(retryHistory)
    const { ws, m: m1 } = await until(() => all()[0], 'user message #1')
    answer(ws, m1.thread_id, 'ok')
    assert.equal((await first).status, 200)
    sessions.flush()
    const second = ask([...retryHistory, { role: 'assistant', content: 'ok' }, { role: 'user', content: retryNewest }])
    const { m: m2 } = await until(() => all()[1], 'user message #2')
    assert.equal(m2.thread_id, m1.thread_id, 'the second turn did not reuse the first thread')
    ws.emit({ type: 'error', thread_id: m2.thread_id, payload: { message: 'Something went wrong' } })
    const { ws: ws3, m: m3 } = await until(() => all()[2], 'the retry user message')
    assert.notEqual(m3.thread_id, m2.thread_id, 'the retry did not open a fresh thread')
    const frameNow = frameBytes(m3.thread_id, m3)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the retry frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(m3.text.includes(retryNewest), `the newest user message was cut out of the retry: ${m3.text.slice(-400)}`)
    answer(ws3, m3.thread_id, 'done')
    assert.equal((await second).status, 200)
  } finally {
    clearInterval(keepAlive)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
