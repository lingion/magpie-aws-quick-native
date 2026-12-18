// Quota exhaustion on the native path must reach the gateway as a 429 so it
// moves the request to another account at once.
//
// Seen in production on 2026-12-16: an exhausted account answered the native
// path's turn with nothing but "You've reached your usage limit. Check your
// profile for details." as ordinary assistant text, no error frame. The bridge
// streamed that sentence to the client as a 200 reply, so the gateway never
// failed over, and the next native requests went to the same account again
// (one of them waited 240 s). The text-convention path of the same account
// answered 429 at the same moment and the gateway moved on immediately.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { handleChatCompletions, resetQuotaWindows, seedQuotaWindowForTest } from '../lib/handler.mjs'

const QUOTA_SENTENCE = "You've reached your usage limit. Check your profile for details."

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

function harness({ quotaProbe, now } = {}) {
  FakeSocket.open = []
  const calls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const probes = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    quotaProbe: async (getSession) => { probes.push(Date.now()); return quotaProbe ? quotaProbe(getSession) : { error: 'probe unavailable' } },
    now,
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const registrations = () => calls.filter((c) => c.eventType === 'putOutpost').length
  // Prime the thread at socket `index`; resolves with the socket and thread id
  // once the request turn has been sent.
  const primed = async (index) => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    return { ws, tid }
  }
  // The account answers with the quota sentence in a few text deltas.
  const sayQuota = (ws, tid) => {
    for (const part of ["You've reached ", 'your usage limit. ', 'Check your profile ', 'for details.']) {
      ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: part } })
    }
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  }
  return { bridge, logs, probes, registrations, primed, sayQuota, restore }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, { stream = false } = {}) => ({ model: 'smart', stream, tools: [tool('Read')], messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: text }] })

test('the quota sentence as a whole reply becomes a 429, never a 200 reply', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    h.sayQuota(ws, tid)
    const res = await pending

    assert.ok(res, 'the bridge answered instead of falling back to another turn on the same account')
    assert.equal(res.status, 429, 'quota exhaustion reaches the gateway as 429 so it fails over')
    const data = await res.json()
    assert.equal(data.error.type, 'rate_limit_error')
    assert.ok(!JSON.stringify(data).includes('Check your profile'), 'the quota sentence is not delivered as model output')
    assert.equal(h.bridge.deviceCount, 0, 'the device of the failed turn was released')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a streaming request gets the 429 as its HTTP status, not inside a 200 event stream', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file', { stream: true }))
    const { ws, tid } = await h.primed(0)
    h.sayQuota(ws, tid)
    const res = await pending

    assert.ok(res)
    assert.equal(res.status, 429)
    assert.match(res.headers.get('content-type') || '', /json/)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('the quota sentence on the priming turn fails the request at once, without sending it', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const ws = await until(() => FakeSocket.open[0], 'socket 0')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    h.sayQuota(ws, ws.userMessages()[0].thread_id)
    const res = await pending

    assert.ok(res)
    assert.equal(res.status, 429)
    assert.equal(ws.userMessages().length, 1, 'the request turn was never sent to the exhausted account')
    assert.equal(h.bridge.deviceCount, 0)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a usage_limit error frame is a 429 from the bridge, not a fallback to another turn on the same account', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    ws.emit({ type: 'error', thread_id: tid, payload: { error_type: 'usage_limit', message: 'limit' } })
    const res = await pending

    assert.ok(res, 'the bridge answered itself')
    assert.equal(res.status, 429)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('after exhaustion the account fails fast with the reset time, without registering a device', { timeout: 30_000 }, async () => {
  const h = harness({ quotaProbe: async () => ({ session: { exhausted: true, resumeInMinutes: 42 } }) })
  try {
    const first = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    h.sayQuota(ws, tid)
    assert.equal((await first).status, 429)
    const before = h.registrations()

    const res = await h.bridge.handle(request('read another file'))
    assert.ok(res)
    assert.equal(res.status, 429)
    assert.equal(h.registrations(), before, 'no device was registered on the exhausted account')
    const data = await res.json()
    // The gateway reads the rest period out of "resets in 42m".
    assert.match(data.error.message, /resets in 42m/)
    assert.equal(res.headers.get('retry-after'), String(42 * 60))
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// The 429 text has two readers. The gateway pulls the rest period out of
// "resets in 3h 20m" (and Retry-After). A person reads the whole text whenever
// the gateway ends a failed chain with this account's refusal as the final
// error: on 2026-12-17 a request that 57 accounts had refused on content
// grounds ended in one resting account's stored 429, and its trailing
// "Failing fast so another account can serve the request." promised a
// hand-over that had already been used up. So the text says only what is true
// of this account: that it is out of usage and when it resets.
const COOLDOWN_429 = 'Amazon Quick usage limit reached; this account resets in 3h 20m (session window).'

test('the cooldown 429 states this account and its reset, with no claim about another account', { timeout: 30_000 }, async () => {
  const h = harness({ quotaProbe: async () => ({ session: { exhausted: true, resumeInMinutes: 200 } }) })
  try {
    const first = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    h.sayQuota(ws, tid)
    assert.equal((await first).status, 429)

    const res = await h.bridge.handle(request('read another file'))
    assert.ok(res)
    assert.equal(res.status, 429)
    const data = await res.json()
    assert.equal(data.error.message, COOLDOWN_429)
    assert.doesNotMatch(data.error.message, /another account|failing fast/i)
    assert.equal(res.headers.get('retry-after'), String(200 * 60))
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a monthly exhaustion names the monthly allowance, not a session window', { timeout: 30_000 }, async () => {
  // ~19958 min (the monthly reset on the 1st) used to be shown to the user as
  // "(session window)" because the text never looked at which bucket bound it.
  const resetsAt = new Date(Date.now() + 13 * 24 * 60 * 60_000).toISOString()
  const h = harness({ quotaProbe: async () => ({ session: { exhausted: false }, monthly: { exhausted: true, resetsAt } }) })
  try {
    const first = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    h.sayQuota(ws, tid)
    assert.equal((await first).status, 429)

    const res = await h.bridge.handle(request('read another file'))
    assert.ok(res)
    assert.equal(res.status, 429)
    const data = await res.json()
    assert.match(data.error.message, /resets in \d+h \d+m \(monthly allowance\)\./)
    assert.doesNotMatch(data.error.message, /session window/)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('text path: the cooldown 429 states this account and its reset, with no claim about another account', { timeout: 30_000 }, async () => {
  const identity = 'quota-wording-text-path'
  seedQuotaWindowForTest(identity, { until: Date.now() + 200 * 60_000, probedAt: Date.now(), kind: 'session' })
  try {
    const res = await handleChatCompletions({
      body: { model: 'smart', stream: false, messages: [{ role: 'user', content: 'hello' }] },
      outpostMgr: { ensure: async () => ({ direct: true, outpostId: async () => '', session: async () => ({}) }) },
      sessions: createSessionStore(),
      options: { identity, log: () => {} },
    })
    assert.equal(res.status, 429)
    const data = await res.json()
    assert.equal(data.error.type, 'rate_limit_error')
    assert.equal(data.error.message, COOLDOWN_429)
    assert.doesNotMatch(data.error.message, /another account|failing fast/i)
    assert.equal(res.headers.get('retry-after'), String(200 * 60))
  } finally {
    resetQuotaWindows()
  }
})

test('the account serves again once the usage probe shows capacity', { timeout: 30_000 }, async () => {
  let t = Date.now()
  let exhausted = true
  const h = harness({
    now: () => t,
    quotaProbe: async () => ({ session: exhausted ? { exhausted: true, resumeInMinutes: 30 } : { exhausted: false } }),
  })
  try {
    const first = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    h.sayQuota(ws, tid)
    assert.equal((await first).status, 429)
    assert.equal((await h.bridge.handle(request('again'))).status, 429)

    exhausted = false
    t += 4 * 60_000 // past the re-probe interval for a 30-minute window
    const pending = h.bridge.handle(request('read it now'))
    const next = await h.primed(1)
    next.ws.emit({ type: 'text_delta', thread_id: next.tid, payload: { delta: 'done' } })
    next.ws.emit({ type: 'message_complete', thread_id: next.tid, payload: {} })
    const res = await pending
    assert.equal(res.status, 200, 'the revived account served the request')
    assert.equal((await res.json()).choices[0].message.content, 'done')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a reply that only starts like the quota sentence is delivered unchanged', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    const text = "You've reached the end of the file; nothing else to read."
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: "You've reached " } })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'the end of the file; nothing else to read.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending

    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, text)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a short reply that is only a prefix of the quota sentence is delivered', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'You' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'You')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('text held back by the quota check comes before the tool call that follows it', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file', { stream: true }))
    const { ws, tid } = await h.primed(0)
    const wire = `quickway__${crypto.createHash('sha256').update('Read').digest('hex').slice(0, 16)}_Read`
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: "You've " } })
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'call-1', tool_name: wire, arguments: '{}' } })
    const res = await pending
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let sse = ''
    while (!sse.includes('"tool_calls"')) {
      const { value, done } = await reader.read()
      if (done) break
      sse += dec.decode(value)
    }
    reader.cancel().catch(() => {})
    const textAt = sse.indexOf("You've ")
    const callAt = sse.indexOf('"tool_calls"')
    assert.ok(textAt >= 0, 'the held text was delivered')
    assert.ok(callAt > textAt, 'the held text came before the tool call')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

const BLOCKED_SENTENCE = 'That content did not pass our automated check. Try asking again - a small rephrase usually helps.'
const sayBlocked = (ws, tid) => {
  for (const part of ['That content ', 'did not pass our automated check. ', 'Try asking again - ', 'a small rephrase usually helps.']) {
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: part } })
  }
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}

test('the content-check sentence as a whole reply is a 400 content_filter error, not a 200 reply', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    sayBlocked(ws, tid)
    const res = await pending

    assert.ok(res, 'the bridge answered itself instead of resending through the text-convention path')
    assert.equal(res.status, 400, 'a content block is a client-side error code, not 200 and not a quota 429')
    const data = await res.json()
    assert.equal(data.error.type, 'invalid_request_error')
    assert.equal(data.error.code, 'content_filter')
    assert.match(data.error.message, /automated check/, 'the reason reaches the client')
    assert.ok(!data.choices, 'the sentence is not delivered as model output')
    assert.equal(h.probes.length, 0, 'the account is not marked exhausted')
    assert.equal(h.bridge.deviceCount, 0, 'the device of the failed turn was released')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a streaming request gets the content-check 400 as its HTTP status', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file', { stream: true }))
    const { ws, tid } = await h.primed(0)
    sayBlocked(ws, tid)
    const res = await pending

    assert.ok(res)
    assert.equal(res.status, 400)
    assert.match(res.headers.get('content-type') || '', /json/)
    assert.equal((await res.json()).error.code, 'content_filter')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a reply that only starts like the content-check sentence is delivered unchanged', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.primed(0)
    const text = 'That content did not change, so nothing to do.'
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'That content did not ' } })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'change, so nothing to do.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending

    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, text)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('the full quota sentence constant matches what the account sends', () => {
  assert.equal(QUOTA_SENTENCE, ["You've reached ", 'your usage limit. ', 'Check your profile ', 'for details.'].join(''))
})
