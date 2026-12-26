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
import { frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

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
const scenario = (history, followUp, check) => async () => {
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
