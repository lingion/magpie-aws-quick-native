// The native resend path re-asks the last user question when the client
// resent the same history (a timeout and resend) and the turn it was waiting
// on had already ended. The last question was cut with capText (head only,
// raw bytes): its closing question was lost, and a message that is mostly
// quotes and backslashes was still over the frame limit once escaped, which
// Quick drops whole.
//
// Locks: the re-asked frame is under UPSTREAM_TEXT_LIMIT as frameBytes counts
// it, and the newest message keeps both its opening and its closing question.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { frameBytes, UPSTREAM_TEXT_LIMIT, escapedBytes } from '../lib/translate.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await sleep(1)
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
  constructor() {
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
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

// The bridge compares its own 20 s resend window with Date.now(), so moving
// the clock is enough to make the window run in 200 ms; the timers stay real.
function shortWindow() {
  const realNow = Date.now
  const realTimeout = globalThis.setTimeout
  let skew = 0
  Date.now = () => realNow() + skew
  globalThis.setTimeout = (fn, ms, ...rest) => (ms > 19_900 && ms <= 20_000
    ? realTimeout(() => { skew += ms; fn() }, 200, ...rest)
    : realTimeout(fn, ms, ...rest))
  return () => { Date.now = realNow; globalThis.setTimeout = realTimeout }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const user = (content) => ({ role: 'user', content })

// A pasted log: every line is a quote, a backslash and a newline (each 2
// bytes escaped, 1 raw), then the real question at the very end.
const logLine = (n) => `log ${n}: "a" \\b\\ \\ "c"\n\\d "e" \\ \\ "f"\n`.repeat(4)
const questionHead = 'QUESTION-HEAD-5107'
const questionTail = 'QUESTION-TAIL-9942 what broke?'
const bigQuestion = `${questionHead}\n${Array.from({ length: 420 }, (_, i) => logLine(i)).join('')}${questionTail}`

test('the re-asked last message keeps its closing question and its frame stays under the limit', { timeout: 60_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  let wire = ''
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init?.body ?? '{}')
    if (body.eventType === 'putOutpost') {
      const o = body.eventBody.putOutpost
      wire = `${o.name.replace(' ', '_')}_${o.capabilities[0].tools[0].name}`
    }
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
  })
  const keep = setInterval(() => {}, 1000)
  const over = new AbortController()
  const ask = (messages) => bridge.handle({
    model: 'smart', stream: false, tools: [tool('Read')], messages,
  }, { sessionKey: 'sess-resent-big', signal: over.signal })
  const ev = (x, type, payload = {}) => x.ws.emit({ type, thread_id: x.m.thread_id, payload })
  const answer = (x, delta) => { ev(x, 'text_delta', { delta }); ev(x, 'message_complete') }
  const sent = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  const nth = (n) => until(() => sent()[n - 1], `message ${n}`)
  let restore = () => {}
  try {
    // Turn one: the priming turn, then the long question; the model calls a
    // tool and the client sends its result.
    const first = ask([user(bigQuestion)])
    const primed = await nth(1)
    answer(primed, 'calling load_skill')
    const x = await nth(2)
    ev(x, 'tool_call', { tool_call_id: 'c1', tool_name: wire, arguments: {} })
    const reply = (await (await first).json()).choices[0].message
    const withResult = [user(bigQuestion), reply, { role: 'tool', tool_call_id: 'c1', content: 'file text' }]
    const a = ask(withResult)
    await until(() => x.ws.frames.some((f) => f.type === 'tool_result'), 'the tool result')
    // The same request again while the first is running: it listens on the
    // thread for 20 s (200 ms here) and, hearing nothing, asks the last
    // question again. The window is armed only once the resend is listening,
    // the way the bridge reaches it (see the resend tests in
    // test/native-turn-state.test.mjs).
    const before = sent().length
    restore = shortWindow()
    const resend = ask(withResult)
    await until(() => logs.some((l) => l.includes('is busy; waiting')), 'the busy wait')
    // The turn the resend waits on ends: its answer arrives late, after the
    // client gave up.
    answer(x, 'the parser broke')
    await until(() => logs.some((l) => l.includes('resent history on thread')), 'the resend to listen')
    for (let i = 0; i < 400 && sent().length <= before; i++) await sleep(10)
    if (sent().length <= before) throw new Error('the last question was not asked again')
    const again = sent()[before]
    const frameNow = frameBytes(again.m.thread_id, again.m)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the re-asked frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(String(again.m.text).includes(questionTail), `the closing question was cut out of the re-asked message: ${String(again.m.text).slice(-400)}`)
    assert.ok(String(again.m.text).includes(questionHead), `the opening of the re-asked message was cut: ${String(again.m.text).slice(0, 200)}`)
    answer(again, 'the parser broke')
    assert.equal((await resend).status, 200)
    assert.equal((await a).status, 200)
  } finally {
    over.abort()
    restore()
    await bridge.close().catch(() => {})
    clearInterval(keep)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})

// The other two places that put the user's newest words into a frame cut them
// with capText too (head only, raw bytes): the new question that arrives in
// the same request as a turn's tool results (lib/native.mjs, "the new question
// after its tool results"), and an ordinary follow-up on a thread whose last
// turn is over. Both lost the question a pasted log ends with, and both were
// sized on raw bytes, so a message of quotes and backslashes was over the
// frame once escaped.
//
// Locks: the turn that carries the user's newest message is under
// UPSTREAM_TEXT_LIMIT as frameBytes counts it, and the message keeps both its
// opening and its closing question.
const newestHead = 'NEWEST-HEAD-6021'
const newestTail = 'NEWEST-TAIL-3388 and what does it mean?'
const longNewest = `${newestHead}\n${Array.from({ length: 420 }, (_, i) => logLine(i)).join('')}${newestTail}`
const sys = { role: 'system', content: 'You are a test client.' }

// One bridge on a fake socket, the way test/helpers/quick-harness.mjs builds
// one, but with the putOutpost registration read back so the test can name
// the device's tool.
function newBridge() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  let wire = ''
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init?.body ?? '{}')
    if (body.eventType === 'putOutpost') {
      const o = body.eventBody.putOutpost
      wire = `${o.name.replace(' ', '_')}_${o.capabilities[0].tools[0].name}`
    }
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const sessions = createSessionStore()
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions,
    identity: 'test',
    log: (l) => logs.push(l),
  })
  const keep = setInterval(() => {}, 1000)
  const over = new AbortController()
  const ask = (messages, key) => bridge.handle({
    model: 'smart', stream: false, tools: [tool('Read')], messages,
  }, { sessionKey: key, signal: over.signal })
  const ev = (x, type, payload = {}) => x.ws.emit({ type, thread_id: x.m.thread_id, payload })
  const answer = (x, delta) => { ev(x, 'text_delta', { delta }); ev(x, 'message_complete') }
  const sent = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  const nth = (n) => until(() => sent()[n - 1], `message ${n}`)
  const done = async () => {
    over.abort()
    await bridge.close().catch(() => {})
    clearInterval(keep)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
  return { bridge, logs, ask, ev, answer, sent, nth, wire: () => wire, done }
}

test('the new question that arrives with tool results keeps its closing question and its frame stays under the limit', { timeout: 60_000 }, async () => {
  const h = newBridge()
  try {
    const first = h.ask([sys, { role: 'user', content: 'read the log' }], 'sess-new-question')
    const primed = await h.nth(1)
    h.answer(primed, 'calling load_skill')
    const x = await h.nth(2)
    h.ev(x, 'tool_call', { tool_call_id: 'c1', tool_name: h.wire(), arguments: {} })
    const reply = (await (await first).json()).choices[0].message
    // The result and a long new question in the same request.
    const second = h.ask([sys, { role: 'user', content: 'read the log' }, reply, { role: 'tool', tool_call_id: 'c1', content: 'file text' }, { role: 'user', content: longNewest }], 'sess-new-question')
    await until(() => x.ws.frames.some((f) => f.type === 'tool_result'), 'the tool result')
    // The old turn ends on its own, then the new question is a turn of its own.
    await sleep(20)
    h.answer(x, 'the log says the parser broke')
    const asked = await until(() => h.sent().slice(2)[0], 'the new question turn')
    const frameNow = frameBytes(asked.m.thread_id, asked.m)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the new-question frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(String(asked.m.text).includes(newestTail), `the closing question was cut out of the new-question turn: ${String(asked.m.text).slice(-400)}`)
    assert.ok(String(asked.m.text).includes(newestHead), `the opening of the new question was cut: ${String(asked.m.text).slice(0, 200)}`)
    h.answer(asked, 'the parser broke')
    assert.equal((await second).status, 200)
  } finally {
    await h.done()
  }
})

test('a long follow-up keeps its closing question and its frame stays under the limit', { timeout: 60_000 }, async () => {
  const h = newBridge()
  try {
    const first = h.ask([sys, { role: 'user', content: 'read the log' }], 'sess-follow-up')
    const primed = await h.nth(1)
    h.answer(primed, 'calling load_skill')
    const x = await h.nth(2)
    h.answer(x, 'the log is short')
    await first
    // A follow-up on the thread whose last turn is over.
    const second = h.ask([sys, { role: 'user', content: 'read the log' }, { role: 'assistant', content: 'the log is short' }, { role: 'user', content: longNewest }], 'sess-follow-up')
    const asked = await until(() => h.sent().slice(2)[0], 'the follow-up turn')
    const frameNow = frameBytes(asked.m.thread_id, asked.m)
    assert.ok(frameNow <= UPSTREAM_TEXT_LIMIT, `the follow-up frame is ${frameNow} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(String(asked.m.text).includes(newestTail), `the closing question was cut out of the follow-up: ${String(asked.m.text).slice(-400)}`)
    assert.ok(String(asked.m.text).includes(newestHead), `the opening of the follow-up was cut: ${String(asked.m.text).slice(0, 200)}`)
    h.answer(asked, 'the parser broke')
    assert.equal((await second).status, 200)
  } finally {
    await h.done()
  }
})

// A tool result over RESULT_CAP was cut with capText too (head only, raw
// bytes): the errors and the summary a long command ends with were dropped,
// and the model was given no hint that anything was missing. The cap itself
// (RESULT_CAP) stays as it is; only the cut changes to head + tail with a
// marker that says how much of the middle is gone.
//
// Locks: the tool_result text is within RESULT_CAP bytes, keeps the command's
// opening and its closing failure, and carries a marker naming the omitted
// middle.
const RESULT_CAP = 48 * 1024
const runHead = 'RUN-HEAD-7710 build started'
const runTail = 'RUN-TAIL-4491 FAILED: 3 of 40 checks, exit code 1'
// Well over RESULT_CAP so the cap really fires: ~2,400 lines of ~30 bytes.
const longRun = `${runHead}\n${Array.from({ length: 2400 }, (_, i) => `step ${i}: compiling src/file${i}.ts\n`).join('')}${runTail}`

test('a tool result over the cap keeps its closing failure and says how much of the middle is gone', { timeout: 60_000 }, async () => {
  const h = newBridge()
  try {
    const first = h.ask([sys, { role: 'user', content: 'run the build' }], 'sess-long-result')
    const primed = await h.nth(1)
    h.answer(primed, 'calling load_skill')
    const x = await h.nth(2)
    h.ev(x, 'tool_call', { tool_call_id: 'c1', tool_name: h.wire(), arguments: {} })
    const reply = (await (await first).json()).choices[0].message
    const second = h.ask([sys, { role: 'user', content: 'run the build' }, reply, { role: 'tool', tool_call_id: 'c1', content: longRun }], 'sess-long-result')
    const frame = await until(() => x.ws.frames.find((f) => f.type === 'tool_result' && f.payload.tool_call_id === 'c1'), 'the tool result')
    const text = String(frame.payload.result.content[0].text)
    const bytes = Buffer.byteLength(text)
    assert.ok(bytes <= RESULT_CAP, `the result text is ${bytes} bytes against a cap of ${RESULT_CAP}`)
    assert.ok(text.includes(runTail), `the closing failure was cut out of the tool result: ${text.slice(-400)}`)
    assert.ok(text.includes(runHead), `the opening of the tool result was cut: ${text.slice(0, 200)}`)
    assert.match(text, /\d+[ -]?byte[s]? .*middle.* (omitted|not shown|not sent)/i, `the result does not say what it left out: ${text.slice(-400)}`)
    h.answer(x, 'the build failed')
    assert.equal((await second).status, 200)
  } finally {
    await h.done()
  }
})

// W1. The cap used to be measured on raw bytes while the frame is JSON that
// escapes quotes, backslashes and newlines. A result whose raw size sits just
// under RESULT_CAP can escape to well over it, and the frame was over Quick's
// limit (and refused whole) without any test noticing. The same input now
// measured with escapedBytes stays under RESULT_CAP and under UPSTREAM_TEXT_LIMIT
// as frameBytes counts it.
//
// Locks: the tool_result text is at most RESULT_CAP measured with escapedBytes,
// the serialized tool_result frame is at most UPSTREAM_TEXT_LIMIT, and both
// markers survive with the omission note.
const escHead = 'ESC-HEAD-1180'
const escTail = 'ESC-TAIL-2244 FAILED: 3 of 40 checks, exit code 1'
const escRow = (n) => `row ${n}: "a" \\b \\ "c"\t\\d "e"\n`
const escapedRun = (() => {
  let s = `${escHead}\n`
  let i = 0
  while (Buffer.byteLength(s) < 50 * 1024) s += escRow(i++)
  return `${s}${escTail}`
})()
// The same measure as frameBytes in lib/translate.mjs: the JSON frame Quick
// receives, not the base64 envelope the socket wraps around it.
const frameBytesOf = (evt) => Buffer.byteLength(JSON.stringify(evt))

test('a result full of quotes, backslashes and newlines is measured escaped: it fits both caps and keeps its ends', { timeout: 60_000 }, async () => {
  const h = newBridge()
  try {
    const first = h.ask([sys, { role: 'user', content: 'run the checks' }], 'sess-escaped-result')
    const primed = await h.nth(1)
    h.answer(primed, 'calling load_skill')
    const x = await h.nth(2)
    h.ev(x, 'tool_call', { tool_call_id: 'c1', tool_name: h.wire(), arguments: {} })
    const reply = (await (await first).json()).choices[0].message
    const second = h.ask([sys, { role: 'user', content: 'run the checks' }, reply, { role: 'tool', tool_call_id: 'c1', content: escapedRun }], 'sess-escaped-result')
    const frame = await until(() => x.ws.frames.find((f) => f.type === 'tool_result' && f.payload.tool_call_id === 'c1'), 'the tool result')
    const text = String(frame.payload.result.content[0].text)
    const escaped = escapedBytes(text)
    assert.ok(escaped <= RESULT_CAP, `the result text is ${escaped} escaped bytes against a cap of ${RESULT_CAP} (raw ${Buffer.byteLength(text)})`)
    const written = frameBytesOf(frame)
    assert.ok(written <= UPSTREAM_TEXT_LIMIT, `the serialized tool_result frame is ${written} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    assert.ok(text.includes(escHead), `the opening of the result was cut: ${text.slice(0, 200)}`)
    assert.ok(text.includes(escTail), `the closing failure was cut out: ${text.slice(-400)}`)
    assert.match(text, /\d+[ -]?byte[s]? .*middle.* (omitted|not shown|not sent)/i, `the result does not say what it left out: ${text.slice(-400)}`)
    h.answer(x, 'the checks failed')
    assert.equal((await second).status, 200)
  } finally {
    await h.done()
  }
})

// W2. `sendResults(d, results, extra)` appends `extra` to the last result;
// the call site passes `changedNote(d)` when the thread's tool list changed
// while it waited for the result. With the old head-only cap a long result
// pushed that note out entirely, so the model never learned to load the skill
// again. It must survive verbatim behind the kept tail, and the frame must
// stay under the limit.
//
// Locks: the changed-tool-list note appears whole in the tool_result frame,
// the long result keeps its start and end, and the serialized frame fits.
const changedTail = 'CHANGED-TAIL-8801 FAILED: 2 of 9 checks, exit code 1'
const changedRun = (() => {
  let s = 'CHANGED-HEAD-3307 build started\n'
  let i = 0
  while (Buffer.byteLength(s) < 50 * 1024) s += escRow(i++)
  return `${s}${changedTail}`
})()

test('a long tool result still carries the changed-tool-list note whole at its end', { timeout: 60_000 }, async () => {
  const h = newBridge()
  try {
    // Turn one registers the device with one tool and asks for it; the turn
    // stays open waiting for the result.
    const first = h.ask([sys, { role: 'user', content: 'build it' }], 'sess-changed-note')
    const primed = await h.nth(1)
    h.answer(primed, 'calling load_skill')
    const x = await h.nth(2)
    h.ev(x, 'tool_call', { tool_call_id: 'c1', tool_name: h.wire(), arguments: {} })
    const reply = (await (await first).json()).choices[0].message
    // Turn two: same request, one more tool — the device is re-registered and
    // the result goes back with the note that the tool list changed.
    const more = [tool('Read'), tool('Write')]
    const second = h.bridge.handle({
      model: 'smart', stream: false, tools: more,
      messages: [sys, { role: 'user', content: 'build it' }, reply, { role: 'tool', tool_call_id: 'c1', content: changedRun }],
    }, { sessionKey: 'sess-changed-note', signal: undefined })
    const frame = await until(() => x.ws.frames.find((f) => f.type === 'tool_result' && f.payload.tool_call_id === 'c1'), 'the tool result')
    const text = String(frame.payload.result.content[0].text)
    assert.match(text, /tool list of this session's device .*was updated.*load_skill/, `the changed-tool-list note went missing behind the long result: ${text.slice(-400)}`)
    const note = text.slice(text.indexOf('The tool list of this session'))
    assert.ok(note.startsWith('The tool list of this session'), `the note is not whole: ${note.slice(0, 200)}`)
    assert.ok(note.includes('quickway'), `the note lost its load_skill instruction: ${note.slice(-200)}`)
    assert.ok(text.includes('CHANGED-HEAD-3307'), `the opening of the result was cut: ${text.slice(0, 200)}`)
    assert.ok(text.includes(changedTail), `the closing failure was cut: ${text.slice(-400)}`)
    const written = frameBytesOf(frame)
    assert.ok(written <= UPSTREAM_TEXT_LIMIT, `the serialized tool_result frame is ${written} bytes against a limit of ${UPSTREAM_TEXT_LIMIT}`)
    h.answer(x, 'the build failed')
    assert.equal((await second).status, 200)
  } finally {
    await h.done()
  }
})
