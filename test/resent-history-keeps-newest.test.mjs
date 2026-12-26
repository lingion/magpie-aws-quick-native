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
import { frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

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
