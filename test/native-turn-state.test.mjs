// One request on a resumed thread: what has been sent is not sent again, a
// cancelled request sends nothing, and two requests never read one device at
// once. All against a fake Quick socket and a fake outpost manager.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Counted in polls, not in wall-clock time: a test may move Date.now.
async function until(fn, what, polls = 2000) {
  for (let i = 0; i < polls; i++) {
    const v = fn()
    if (v) return v
    await sleep(2)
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

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const user = (content) => ({ role: 'user', content })

function harness(extra = {}) {
  const sockets = []
  const logs = []
  const sent = []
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
  globalThis.WebSocket = class {
    constructor() { this.readyState = 1; this.frames = []; sockets.push(this); setImmediate(() => this.onopen?.()) }
    send(data) {
      const e = JSON.parse(Buffer.from(JSON.parse(Buffer.from(data).toString('utf8')).payload.payload, 'base64').toString('utf8'))
      this.frames.push(e)
      if (e.type === 'user_message') sent.push({ ws: this, m: e.payload })
      if (e.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
    emit(evt) { this.onmessage?.({ data: frame(evt) }) }
    of(type) { return this.frames.filter((f) => f.type === type).map((f) => f.payload) }
  }
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    ...extra,
  })
  // A fake timer keeps the loop alive: the bridge's own timers are unref'd.
  const keep = setInterval(() => {}, 1000)
  const nth = (n) => until(() => sent[n - 1], `message ${n}`)
  const ev = (x, type, payload = {}) => x.ws.emit({ type, thread_id: x.m.thread_id, payload })
  const say = (x, delta) => ev(x, 'text_delta', { delta })
  const end = (x) => ev(x, 'message_complete')
  const answer = (x, delta) => { say(x, delta); end(x) }
  const primed = async (n) => { const x = await nth(n); ev(x, 'thinking_delta', { delta: 'calling load_skill' }); end(x) }
  // Every request is cancelled at the end: one still listening would hold the
  // process open for the five minutes of its idle limit.
  const over = new AbortController()
  const req = (messages, { tools = [tool('Read')], signal, stream = false, key = 'sess-1' } = {}) =>
    bridge.handle({ model: 'smart', stream, tools, messages }, { sessionKey: key, signal: signal ? AbortSignal.any([signal, over.signal]) : over.signal })
  // A thread with one finished turn, and the history that goes with it.
  const firstTurn = async () => {
    const p = req([user('first request')])
    await primed(1)
    const x = await nth(2)
    answer(x, 'first answer')
    const reply = (await (await p).json()).choices[0].message
    return { history: [user('first request'), reply], tid: x.m.thread_id }
  }
  const done = async () => {
    over.abort()
    await sleep(10)
    await bridge.close().catch(() => {})
    clearInterval(keep)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
  return { bridge, sockets, logs, sent, wireName: () => wire, nth, ev, say, end, answer, primed, req, firstTurn, done }
}

const content = async (res) => (await res.json()).choices?.[0]?.message?.content

test('a follow-up that fails after its message went out is answered as an error, not left to another path', async () => {
  const h = harness()
  try {
    const { history } = await h.firstTurn()
    const p = h.req([...history, user('second request')])
    const x = await h.nth(3)
    h.ev(x, 'error', { message: 'Something went wrong. Try again.' })
    const res = await p
    assert.ok(res, 'null would make the caller send the same message again')
    assert.equal(res.status, 502)
  } finally {
    await h.done()
  }
})

test('a new conversation whose message went out and then failed is not sent again either', async () => {
  const h = harness()
  try {
    const p = h.req([user('only request')])
    await h.primed(1)
    const x = await h.nth(2)
    h.ev(x, 'error', { message: 'Something went wrong. Try again.' })
    const res = await p
    assert.ok(res)
    assert.equal(res.status, 502)
  } finally {
    await h.done()
  }
})

test('a request cancelled while its thread is being primed again sends nothing more', async () => {
  const h = harness()
  try {
    const { history } = await h.firstTurn()
    const ac = new AbortController()
    const p = h.req([...history, user('second request')], { tools: [tool('Read'), tool('Write')], signal: ac.signal })
    const priming = await h.nth(3)
    h.ev(priming, 'thinking_delta', { delta: 'loading' })
    ac.abort()
    assert.equal((await p).status, 499)
    assert.equal(h.sent.length, 3, 'only the priming turn went out')
  } finally {
    await h.done()
  }
})

test('a request cancelled while its thread is being reconnected sends nothing', async () => {
  let cancel = null
  const h = harness({ getUser: async () => { cancel?.abort(); return {} } })
  try {
    const { history } = await h.firstTurn()
    await h.bridge.close()
    cancel = new AbortController()
    const res = await h.req([...history, user('second request')], { signal: cancel.signal })
    assert.equal(res.status, 499)
    assert.equal(h.sent.length, 2)
  } finally {
    await h.done()
  }
})

// Resolves to the response, or to 'still waiting' after a generous window.
const within = (p, ms) => Promise.race([p, new Promise((r) => { setTimeout(() => r('still waiting'), ms) })])

test('a request cancelled while it waits for a busy thread answers at once', async () => {
  const h = harness()
  try {
    const { history } = await h.firstTurn()
    const a = h.req([...history, user('second request')])
    const am = await h.nth(3)
    h.ev(am, 'thinking_delta', { delta: 'working' })
    const ac = new AbortController()
    const b = h.req([...history, user('second request')], { signal: ac.signal })
    await until(() => h.logs.some((l) => l.includes('is busy; waiting')), 'the busy wait')
    ac.abort()
    const res = await within(b, 3000)
    h.answer(am, 'second answer')
    await a
    assert.equal(res.status, 499)
    assert.equal(h.sent.length, 3)
  } finally {
    await h.done()
  }
})

test('the wait for a busy thread lasts as long as busyWaitMs says', async () => {
  const h = harness({ busyWaitMs: 300 })
  try {
    const { history } = await h.firstTurn()
    h.req([...history, user('second request')]).catch(() => {})
    const am = await h.nth(3)
    h.ev(am, 'thinking_delta', { delta: 'working' })
    h.req([...history, user('a newer question')]).catch(() => {})
    await until(() => am.ws.of('stop_generation').length, 'the old turn to be stopped')
  } finally {
    await h.done()
  }
})

test('a request cancelled while it waits for a free connection answers at once', async () => {
  let registrations = 0
  const h = harness({
    fetchImpl: async (url, init) => {
      if (!String(init?.body ?? '').includes('"eventType":"putOutpost"')) return { status: 200 }
      registrations++
      throw new Error('Too many active connections. Maximum allowed: 5')
    },
  })
  try {
    const ac = new AbortController()
    const p = h.req([user('only request')], { signal: ac.signal })
    await until(() => h.logs.some((l) => l.includes('before trying native setup again')), 'the capacity wait')
    ac.abort()
    const res = await within(p, 600)
    assert.notEqual(res, 'still waiting')
    assert.equal(res.status, 499)
    assert.equal(registrations, 1)
  } finally {
    await h.done()
  }
})

test('a resend waiting on a request that is then cancelled stays on the same thread', async () => {
  const h = harness()
  try {
    const { history, tid } = await h.firstTurn()
    const ac = new AbortController()
    const a = h.req([...history, user('second request')], { signal: ac.signal })
    const am = await h.nth(3)
    h.ev(am, 'thinking_delta', { delta: 'working' })
    const b = h.req([...history, user('second request')])
    await until(() => h.logs.some((l) => l.includes('is busy; waiting')), 'the busy wait')
    ac.abort()
    await a
    const x = await h.nth(4)
    assert.equal(x.m.thread_id, tid)
    assert.ok(!x.m.text.includes('first request'), 'the history is not written again')
    h.answer(x, 'second answer')
    assert.equal(await content(await b), 'second answer')
  } finally {
    await h.done()
  }
})

test('a newer request that takes over a stuck thread ends the older one instead of stranding it', async () => {
  const h = harness({ busyWaitMs: 300 })
  try {
    const { history, tid } = await h.firstTurn()
    const a = h.req([...history, user('second request')])
    const am = await h.nth(3)
    h.say(am, 'partial ')
    const b = h.req([...history, user('a newer question')])
    const x = await h.nth(4)
    const older = await within(a, 3000)
    assert.notEqual(older, 'still waiting')
    assert.ok(older.status >= 400, 'a cut-off answer is not reported as complete')
    assert.equal(x.m.thread_id, tid)
    assert.equal(x.ws, am.ws, 'the older request did not close the device under the newer one')
    assert.equal(x.ws.readyState, 1)
    h.answer(x, 'newer answer')
    assert.equal(await content(await within(b, 3000)), 'newer answer')
    assert.equal(h.bridge.deviceCount, 1)
  } finally {
    await h.done()
  }
})

test('the next question goes out only once the stopped turn has ended, and its tail does not end it', async () => {
  const h = harness({ busyWaitMs: 300 })
  try {
    const { history } = await h.firstTurn()
    h.req([...history, user('second request')]).catch(() => {})
    const am = await h.nth(3)
    h.ev(am, 'thinking_delta', { delta: 'working' })
    const b = h.req([...history, user('a newer question')])
    await until(() => am.ws.of('stop_generation').length, 'the stop')
    await sleep(100)
    assert.equal(h.sent.length, 3, 'nothing is sent while the stop is unconfirmed')
    h.ev(am, 'turn_aborted')
    const x = await h.nth(4)
    h.ev(x, 'message_complete')
    h.answer(x, 'newer answer')
    assert.equal(await content(await within(b, 3000)), 'newer answer')
  } finally {
    await h.done()
  }
})

// A resend of a request whose results the thread already has listens to that
// thread, and asks the last question again only if nothing comes for 20 s. The
// test runs that window in 200 ms by moving the clock when its timer fires.
function shortResendWindow({ ordinaryToo = false } = {}) {
  const realNow = Date.now
  const realTimeout = globalThis.setTimeout
  let skew = 0
  let windows = 0
  Date.now = () => realNow() + skew
  const short = (ms) => (ms > 19_900 && ms <= 20_000) || (ordinaryToo && ms > 299_900 && ms <= 300_000)
  globalThis.setTimeout = (fn, ms, ...rest) => (short(ms)
    ? (windows++, realTimeout(() => { skew += ms; fn() }, 200, ...rest))
    : realTimeout(fn, ms, ...rest))
  return { seen: () => windows, restore: () => { Date.now = realNow; globalThis.setTimeout = realTimeout } }
}

// A turn whose tool call the client answers, and the same request sent again
// while the first one is still running. Returns the resend, now listening.
async function resentResults(h, windows) {
  const first = h.req([user('first request')])
  await h.primed(1)
  const x = await h.nth(2)
  h.ev(x, 'tool_call', { tool_call_id: 'c1', tool_name: h.wireName(), arguments: {} })
  const reply = (await (await first).json()).choices[0].message
  const messages = [user('first request'), reply, { role: 'tool', tool_call_id: 'c1', content: 'file text' }]
  const a = h.req(messages)
  await until(() => x.ws.of('tool_result').length, 'the tool result')
  const window = shortResendWindow(windows)
  const b = h.req(messages)
  await until(() => h.logs.some((l) => l.includes('is busy; waiting')), 'the busy wait')
  h.answer(x, 'the answer')
  await a
  await until(() => h.logs.some((l) => l.includes('resent history on thread')), 'the resend')
  await until(() => window.seen(), 'the resend window')
  return { x, b, window }
}

test('a resend that already received part of the answer is not asked again', async () => {
  const h = harness()
  let window
  try {
    const r = await resentResults(h)
    window = r.window
    h.say(r.x, 'part one, ')
    await sleep(600)
    assert.equal(h.sent.length, 2, 'the question was not sent a second time')
    h.answer(r.x, 'part two')
    assert.equal(await content(await within(r.b, 3000)), 'part one, part two')
  } finally {
    window?.restore()
    await h.done()
  }
})

test('a resend that hears nothing at all asks the last question again', async () => {
  const h = harness()
  let window
  try {
    const r = await resentResults(h)
    window = r.window
    const again = await h.nth(3)
    h.answer(again, 'answered again')
    assert.equal(await content(await within(r.b, 3000)), 'answered again')
  } finally {
    window?.restore()
    await h.done()
  }
})

test('a resend whose partial answer then stops for good fails instead of asking again', async () => {
  const h = harness()
  let window
  try {
    const r = await resentResults(h, { ordinaryToo: true })
    window = r.window
    h.say(r.x, 'part one, ')
    const res = await within(r.b, 3000)
    assert.notEqual(res, 'still waiting')
    assert.equal(h.sent.length, 2)
    assert.ok(res.status >= 400)
  } finally {
    window?.restore()
    await h.done()
  }
})

// Results plus a new question: the new question waits for the turn the results
// settle. Returns that request while it waits.
async function resultsThenQuestion(h, signal) {
  const first = h.req([user('first request')])
  await h.primed(1)
  const x = await h.nth(2)
  h.ev(x, 'tool_call', { tool_call_id: 'c1', tool_name: h.wireName(), arguments: {} })
  const reply = (await (await first).json()).choices[0].message
  const messages = [user('first request'), reply, { role: 'tool', tool_call_id: 'c1', content: 'file text' }, user('next question')]
  const waiting = h.req(messages, { signal })
  await until(() => x.ws.of('tool_result').length, 'the tool result')
  return { x, messages, waiting }
}

test('a request cancelled after the old turn was stopped leaves nothing for the next one to wait on', async () => {
  const h = harness({ busyWaitMs: 300 })
  try {
    const ac = new AbortController()
    const { x, messages, waiting } = await resultsThenQuestion(h, ac.signal)
    await until(() => x.ws.of('stop_generation').length, 'the old turn to be stopped')
    ac.abort()
    assert.equal((await waiting).status, 499)
    const next = h.req(messages)
    const y = await h.nth(3)
    assert.equal(y.ws.of('stop_generation').length, 1, 'nothing was left to stop')
    assert.ok(!h.logs.some((l) => l.includes('still generating')))
    h.answer(y, 'next answer')
    assert.equal(await content(await next), 'next answer')
  } finally {
    await h.done()
  }
})

test('a request cancelled while the old turn is still running makes the next one wait for it', async () => {
  const h = harness()
  try {
    const ac = new AbortController()
    const { x, messages, waiting } = await resultsThenQuestion(h, ac.signal)
    ac.abort()
    assert.equal((await waiting).status, 499)
    const next = h.req(messages)
    await until(() => h.logs.some((l) => l.includes('still generating')), 'the settle')
    assert.equal(h.sent.length, 2)
    h.end(x)
    const y = await h.nth(3)
    h.answer(y, 'next answer')
    assert.equal(await content(await next), 'next answer')
  } finally {
    await h.done()
  }
})

test('an older request still in set-up does not end a newer one that is already listening', async () => {
  // The older request is held while it registers its changed tool list; the
  // newer one resumes the same thread by another record and starts listening.
  let release
  let hold = false
  let held = 0
  const gate = new Promise((r) => { release = r })
  const h = harness({
    fetchImpl: async (url, init) => {
      if (hold && !held && String(init?.body ?? '').includes('"eventType":"putOutpost"')) { held++; await gate }
      return { status: 200 }
    },
  })
  try {
    const { history, tid } = await h.firstTurn()
    hold = true
    const a = h.req([...history, user('older question')], { tools: [tool('Read'), tool('Write')] })
    await until(() => held, 'the older request in set-up')
    const b = h.req([...history, user('newer question')])
    const x = await h.nth(3)
    assert.equal(x.m.thread_id, tid)
    h.say(x, 'newer ')
    release()
    const older = await within(a, 3000)
    assert.notEqual(older, 'still waiting')
    assert.ok(older.status >= 400, 'the older request is the one that ends')
    h.say(x, 'answer')
    h.end(x)
    assert.equal(await content(await within(b, 3000)), 'newer answer')
    assert.equal(h.sent.length, 3, 'the older question never went out')
    assert.equal(x.ws.of('stop_generation').length, 0)
  } finally {
    await h.done()
  }
})
