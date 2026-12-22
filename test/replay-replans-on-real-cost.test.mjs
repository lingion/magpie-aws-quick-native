// A replay plans against what its turns really cost, not against the priming
// turn's cost.
//
// The priming turn sends one short instruction and waits for the skill to
// load; a history turn sends a whole message. On a slow account the priming
// turn is the slower of the two, and a plan made from it alone dropped turns
// the budget could carry (live 2026-12-19: a session moved to another account
// wrote 25 of 32 earlier messages, "dropped 7 older one(s)", although the
// writes took a fraction of the budget).
//
// Locks: when the written turns are cheaper than the plan assumed, the plan
// grows back so the whole history fits; it only shrinks when the writes are
// really slower.
import test from 'node:test'

// Both tests in this file share this one module-level budget: the first
// needs it comfortably large enough that measuring a slow priming turn still
// fits all 10 real turns (14000 left only 20% headroom over the 10 needed —
// a slower event loop under a full `npm test` run, other files' timers
// competing for the same process, was enough to make the initial estimate
// dip under 10 and drop the oldest turn: flaky here, never when this file
// runs alone, reproduced 2026-12-22); the second needs it small enough,
// against the same 900 ms priming turn, that the initial plan still comes in
// under its 40 real turns so a drop still happens. 36000 clears the first
// with wide margin (needs the measured priming turn over 3x its nominal cost
// before 10 turns would no longer fit) while the second's margin only grows
// under load, never shrinks: a slow run measures the priming turn as even
// slower, which can only lower the initial estimate, never raise it past 40.
process.env.AWS_QUICK_SEED_TOTAL_MS = '36000'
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

// The priming turn is slow (the skill loads, 900 ms); every written history
// turn is fast (30 ms). A plan made from 900 ms alone fits 3 turns of a
// 4000 ms budget, and the 10 turns here cost 300 ms in all.
const PRIME_MS = 900
const TURN_MS = 30
const HISTORY = 10

test('a replay that turns out cheaper than the plan keeps the whole history', { timeout: 60_000 }, async () => {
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
  const answerLater = (ws) => {
    const answered = new Set()
    const timer = setInterval(() => {
      for (const p of ws.userMessages()) {
        if (answered.has(p.message_id)) continue
        answered.add(p.message_id)
        const delay = answered.size === 1 ? PRIME_MS : TURN_MS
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
      messages.push({ role: 'assistant', content: `step ${i} done` })
    }
    messages.push({ role: 'user', content: 'now summarise everything above' })
    const pending = bridge.handle({ model: 'smart', stream: false, tools: [{ type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object', properties: {} } } }], messages })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const stop = answerLater(ws)
    await until(() => logs.some((l) => l.includes('seeded') || l.includes('history replay stopped')), 'the replay to finish')
    stop()
    const written = ws.userMessages().map((p) => String(p.text).trim())
    const steps = written.slice(1, -1).map((t) => Number(/^step (\d+):/.exec(t)?.[1]))
    assert.deepEqual(steps, [...Array(HISTORY).keys()], "every history turn was written")
    assert.ok(!logs.some((l) => l.includes('dropped')), `no turn was dropped (logs: ${JSON.stringify(logs.filter((l) => l.includes('replay') || l.includes('seeded')))})`)
    ws.emit({ type: 'text_delta', thread_id: ws.userMessages()[0].thread_id, payload: { delta: 'all done' } })
    ws.emit({ type: 'message_complete', thread_id: ws.userMessages()[0].thread_id, payload: {} })
    await pending
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})

test('a plan counted in written messages still drops the oldest of them when the budget is short', { timeout: 60_000 }, async () => {
  // The budget here fits three written messages; the history has twelve. What
  // is written must be the newest three user messages in order, so the request
  // follows its own immediate past with no hole before it.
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
  const answerLater = (ws) => {
    const answered = new Set()
    const timer = setInterval(() => {
      for (const p of ws.userMessages()) {
        if (answered.has(p.message_id)) continue
        answered.add(p.message_id)
        const delay = answered.size === 1 ? PRIME_MS : TURN_MS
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
    for (let i = 0; i < 40; i++) {
      messages.push({ role: 'user', content: `question ${i}` })
      messages.push({ role: 'assistant', content: `answer ${i}` })
    }
    messages.push({ role: 'user', content: 'and the last one' })
    const pending = bridge.handle({ model: 'smart', stream: false, tools: [{ type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object', properties: {} } } }], messages })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const stop = answerLater(ws)
    await until(() => logs.some((l) => l.includes('seeded') || l.includes('history replay stopped')), 'the replay to finish')
    stop()
    const written = ws.userMessages().map((p) => String(p.text).trim())
    const steps = written.slice(1, -1).map((t) => Number(/^question (\d+)$/.exec(t)?.[1]))
    assert.ok(steps.length > 0, `some history was written (got ${JSON.stringify(written)})`)
    assert.equal(steps.at(-1), 39, 'the newest question is written')
    for (let i = 1; i < steps.length; i++) assert.equal(steps[i], steps[i - 1] + 1, `the written questions are consecutive (got ${JSON.stringify(steps)})`)
    assert.ok(logs.some((l) => l.includes('dropped')), 'the log says which turns were dropped')
    ws.emit({ type: 'text_delta', thread_id: ws.userMessages()[0].thread_id, payload: { delta: 'all done' } })
    ws.emit({ type: 'message_complete', thread_id: ws.userMessages()[0].thread_id, payload: {} })
    await pending
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})

