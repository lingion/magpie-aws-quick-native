// A replay that cannot write the whole history must keep its newest part.
//
// The history is written into the thread as turns of its own, oldest first,
// and the request then follows it. A long session ran out of the replay's
// time budget partway (live Claude Code, 2026-12-19: 513 messages, "history
// replay stopped after 11 of 40 message(s) (time budget)") — but the turns
// written were the oldest ones, so the thread ended up with ancient history
// and then a gap right before the request. The model answered that request
// without its immediate past, which is the "I cannot see that context" reply
// this replay exists to avoid.
//
// Locks: when the budget cannot carry every turn, the turns that are dropped
// are the oldest unwritten ones, so what the thread holds is a contiguous
// newest tail that runs up to the request.
import test from 'node:test'

process.env.AWS_QUICK_SEED_TOTAL_MS = '1500'
import assert from 'node:assert/strict'
const { createNativeBridge } = await import('../lib/native.mjs')
const { createSessionStore } = await import('../lib/sessions.mjs')

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
async function until(fn, what, ms = 30_000) {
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

// Every written turn costs this much: the replay measures what it has spent
// and stops writing the oldest of what is left when the rest cannot fit.
// The priming turn costs the same as a written turn: it is the only turn
// whose cost is known before any history goes in, so a priming turn answered
// in the same tick would plan the whole history and nothing would ever be
// dropped (the test then proved nothing, and on a machine where the first
// answer lands in the same millisecond it failed).
const TURN_MS = 40
const HISTORY = 30

test('a replay cut by its budget keeps the newest turns, not the oldest', { timeout: 60_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
  })
  // Each written turn is answered after a fixed delay, which is what the
  // budget measures, and the priming turn takes the same delay: a replay
  // planned against a zero-cost priming turn would fit the whole history.
  const answerLater = (ws) => {
    const answered = new Set()
    const timer = setInterval(() => {
      for (const p of ws.userMessages()) {
        if (answered.has(p.message_id)) continue
        answered.add(p.message_id)
        const delay = TURN_MS
        setTimeout(() => {
          ws.emit({ type: 'thinking_delta', thread_id: p.thread_id, payload: { delta: 'calling load_skill for quickway' } })
          ws.emit({ type: 'message_complete', thread_id: p.thread_id, payload: {} })
        }, delay)
      }
    }, 5)
    return () => clearInterval(timer)
  }
  try {
    const messages = []
    for (let i = 0; i < HISTORY; i++) {
      messages.push({ role: 'user', content: `step ${i}: look at file ${i}.txt` })
      messages.push({ role: 'assistant', content: `step ${i} done, the file says ${i * 7}` })
    }
    messages.push({ role: 'user', content: 'now summarise everything above' })
    const pending = bridge.handle({ model: 'smart', stream: false, tools: [{ type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object', properties: {} } } }], messages })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const stop = answerLater(ws)
    await until(() => logs.some((l) => l.includes('seeded') || l.includes('history replay stopped')), 'the replay to finish')
    stop()
    const written = ws.userMessages().map((p) => String(p.text).trim())
    // The priming turn is first; the history follows it.
    const history = written.slice(1)
    assert.ok(history.length >= 2, `at least the newest turns were written (got ${history.length})`)
    assert.ok(history.length < HISTORY * 2, 'the budget cut the replay')
    // The written steps are one contiguous run that ends at the last one in
    // the history, so the request follows its own immediate past. No gap in
    // the middle: a hole there is what made the model answer that it could
    // not see the context.
    const steps = history.slice(0, -1).map((t) => Number(/^step (\d+):/.exec(t)?.[1]))
    assert.ok(steps.length > 0, `history steps were written (got ${JSON.stringify(history)})`)
    assert.equal(steps.at(-1), HISTORY - 1, 'the last step written is the last one in the history')
    for (let i = 1; i < steps.length; i++) {
      assert.equal(steps[i], steps[i - 1] + 1, `the written steps are consecutive (got ${JSON.stringify(steps)})`)
    }
    assert.equal(history.at(-1), 'now summarise everything above', 'the request is written right after the newest history')
    assert.ok(logs.some((l) => l.includes('dropped')), 'the log says which turns were dropped')
    // The request still gets its answer on the same thread.
    ws.emit({ type: 'text_delta', thread_id: ws.userMessages()[0].thread_id, payload: { delta: 'all done' } })
    ws.emit({ type: 'message_complete', thread_id: ws.userMessages()[0].thread_id, payload: {} })
    await pending
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
