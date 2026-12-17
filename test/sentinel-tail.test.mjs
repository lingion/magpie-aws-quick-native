// The usage-limit and content-check sentences AFTER real output in the same turn.
//
// Seen in production on 2026-12-17/18 (assistant text blocks in the clients'
// transcripts): once the usage-limit sentence arrived as a text block of its own
// behind a reasoning block, once it was glued to the end of the last text
// ("...I'll write the parser file first.You've reached your usage limit. Check
// your profile for details."). The native bridge and the text-convention handler
// only looked at the START of a turn, so both reached the client as the model's
// own words, in the middle of a task, and the gateway never moved to another
// account.
//
// Locks: the guard holds back only the tail that could still become one of the
// sentences; a turn that ends on exactly such a sentence fails (429 quota, 400
// content_filter) on both channels, after text and after reasoning, whole or
// glued on; the text before it is still delivered; a MENTION of the sentence (after
// a colon, a quote, a list marker, inside a code block, or followed by more text)
// is delivered untouched; and any split of ordinary text comes out whole and in
// order.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { handleChatCompletions, createSentinelGuard } from '../lib/handler.mjs'

const QUOTA = "You've reached your usage limit. Check your profile for details."
const BLOCKED = 'That content did not pass our automated check. Try asking again - a small rephrase usually helps.'
const LEAD = "The tools are loaded. I'll write the parser file first."

// ---------------------------------------------------------------- guard alone

/** Feed `parts` through a guard like a stream does; `breaks` are the indexes a reasoning block follows. */
function run(parts, breaks = []) {
  const g = createSentinelGuard()
  let delivered = ''
  parts.forEach((p, i) => {
    delivered += g.push(p)
    if (breaks.includes(i)) g.breakRun()
  })
  const fin = g.end()
  return { delivered, sentinel: fin.sentinel, out: delivered + fin.text }
}
const words = (s) => s.split(/(?<= )/)

test('guard: the whole usage-limit sentence, however it is split, is held and reported at the end', () => {
  for (const parts of [[QUOTA], [...QUOTA], words(QUOTA)]) {
    const r = run(parts)
    assert.equal(r.out, '')
    assert.equal(r.sentinel, 'quota')
  }
})

test('guard: the "you have" form, curly apostrophe and trailing whitespace are the same sentence', () => {
  assert.equal(run(['You have reached your usage limit. Check your profile for details.']).sentinel, 'quota')
  assert.equal(run(['You’ve reached your usage limit. Check your profile for details.\n']).sentinel, 'quota')
})

test('guard: a sentence glued to the end of the last text: the text goes out, the sentence does not', () => {
  for (const parts of [[LEAD + QUOTA], [LEAD, QUOTA], [...(LEAD + QUOTA)]]) {
    const r = run(parts)
    assert.equal(r.sentinel, 'quota')
    assert.equal(r.out, LEAD, 'only the model\'s own words are delivered')
  }
})

test('guard: a sentence as a block of its own behind a reasoning block, even after text that ends in a colon', () => {
  const r = run(['Two existing pytest assertions constrain the edit:', QUOTA], [0])
  assert.equal(r.sentinel, 'quota')
  assert.equal(r.out, 'Two existing pytest assertions constrain the edit:')
})

test('guard: the content-check sentence at the end of a turn is reported as blocked', () => {
  const r = run([LEAD, BLOCKED])
  assert.equal(r.sentinel, 'blocked')
  assert.equal(r.out, LEAD)
  assert.equal(run([BLOCKED]).sentinel, 'blocked')
})

test('guard: a mention is delivered: after a colon, an opening quote or a list marker, or inside a code block', () => {
  for (const parts of [
    ['Quick says: ', QUOTA],
    ['The screen said "', QUOTA],
    ['Quick 回复：', QUOTA],
    ['Messages seen:\n- ', QUOTA],
    ['Output:\n```\n', QUOTA],
    ['> ', QUOTA],
  ]) {
    const r = run(parts)
    assert.equal(r.sentinel, null, JSON.stringify(parts))
    assert.equal(r.out, parts.join(''), 'delivered unchanged')
  }
})

test('guard: a sentence followed by more text is delivered', () => {
  for (const parts of [[QUOTA, ' is what Quick prints.'], ['Intro. ', QUOTA, '\n\nThat is all.']]) {
    const r = run(parts)
    assert.equal(r.sentinel, null)
    assert.equal(r.out, parts.join(''))
  }
})

test('guard: text that only starts like a sentence is delivered unchanged', () => {
  for (const parts of [['You', "'ve been great."], ["You've reached your usage", ' of the library today.'], ['That content ', 'looks fine to me.'], ["You've reached"]]) {
    const r = run(parts)
    assert.equal(r.sentinel, null)
    assert.equal(r.out, parts.join(''))
  }
})

test('guard: any split of ordinary text comes out whole and in order', () => {
  let seed = 20261218
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
  const text = [
    "Thank You've reached the end. You've reached your usage of the tool, that content did not pass review.",
    "You have reached your goal. Check your profile for details? No. That content did not",
    'Plain answer. '.repeat(30) + "You've reached your usage limit. Check your profile for details and more.",
  ].join('\n')
  for (let round = 0; round < 200; round++) {
    const parts = []
    for (let i = 0; i < text.length;) { const n = 1 + Math.floor(rand() * 9); parts.push(text.slice(i, i + n)); i += n }
    const r = run(parts)
    assert.equal(r.sentinel, null)
    assert.equal(r.out, text)
  }
})

test('guard: only a tail of at most one sentence is ever held back', () => {
  const g = createSentinelGuard()
  let out = g.push('x'.repeat(5000))
  out += g.push("You've reached your usage limit. Check your profile")
  assert.ok(out.length >= 5000, `held ${5000 + 51 - out.length} chars`)
  assert.ok(5051 - out.length <= 110)
})

test('guard: flush hands over the held text, as a tool call does', () => {
  const g = createSentinelGuard()
  assert.equal(g.push("You've reached your usage"), '')
  assert.equal(g.flush(), "You've reached your usage")
  assert.deepEqual(g.end(), { text: '', sentinel: null })
})

// -------------------------------------------------------------- native bridge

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

function nativeHarness() {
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
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'sentinel-tail',
    log: (l) => logs.push(l),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const registrations = () => calls.filter((c) => c.eventType === 'putOutpost').length
  const primed = async (index) => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    return { ws, tid }
  }
  return { bridge, logs, registrations, primed, restore }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, { stream = false } = {}) => ({ model: 'smart', stream, tools: [tool('Read')], messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: text }] })
const text = (ws, tid, delta) => ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta } })
const think = (ws, tid, delta = 'checking') => ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta } })
const complete = (ws, tid) => ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })

function sseEvents(body) {
  return body.split('\n\n').map((b) => b.trim()).filter((b) => b.startsWith('data: ') && b !== 'data: [DONE]').map((b) => JSON.parse(b.slice(6)))
}
const contentOf = (events) => events.flatMap((e) => e.choices ?? []).map((c) => c.delta?.content ?? '').join('')

async function nativeCase(stream, emit) {
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle(request('read the file', { stream }))
    const { ws, tid } = await h.primed(0)
    emit(ws, tid)
    complete(ws, tid)
    return { h, res: await pending }
  } catch (e) {
    await h.bridge.close().catch(() => {})
    h.restore()
    throw e
  }
}
const done = async (h) => { await h.bridge.close().catch(() => {}); h.restore() }

test('native: the usage-limit sentence as a text block of its own behind a reasoning block is a 429', { timeout: 30_000 }, async () => {
  const { h, res } = await nativeCase(false, (ws, tid) => {
    text(ws, tid, 'Two existing pytest assertions constrain the edit:')
    think(ws, tid)
    text(ws, tid, QUOTA)
  })
  try {
    assert.equal(res.status, 429, 'quota exhaustion reaches the gateway as 429 so it fails over')
    const data = await res.json()
    assert.equal(data.error.type, 'rate_limit_error')
    assert.ok(!JSON.stringify(data).includes('Check your profile'), 'the sentence is not delivered as model output')
    assert.ok(h.logs.some((l) => /usage limit reached; failing fast/.test(l)), 'the account is marked exhausted')
  } finally { await done(h) }
})

test('native: the sentence glued to the end of the last text is a 429, and the account then fails fast', { timeout: 30_000 }, async () => {
  const { h, res } = await nativeCase(false, (ws, tid) => {
    text(ws, tid, LEAD)
    text(ws, tid, QUOTA)
  })
  try {
    assert.equal(res.status, 429)
    assert.ok(!JSON.stringify(await res.json()).includes('Check your profile'))
    const before = h.registrations()
    const again = await h.bridge.handle(request('and again'))
    assert.equal(again.status, 429, 'the exhausted account answers at once')
    assert.equal(h.registrations(), before, 'no device is registered for an account that is out of quota')
  } finally { await done(h) }
})

test('native, streaming: the text before the sentence is delivered, the sentence is an error event, never content', { timeout: 30_000 }, async () => {
  const { h, res } = await nativeCase(true, (ws, tid) => {
    text(ws, tid, LEAD)
    think(ws, tid)
    text(ws, tid, QUOTA)
  })
  try {
    assert.equal(res.status, 200, 'the first text was already on its way when the sentence arrived')
    const events = sseEvents(await res.text())
    assert.equal(contentOf(events), LEAD)
    const err = events.find((e) => e.error)
    assert.ok(err, 'an error event ends the stream')
    assert.equal(err.error.type, 'rate_limit_error')
    assert.ok(h.logs.some((l) => /usage limit reached; failing fast/.test(l)), 'the account is marked exhausted')
  } finally { await done(h) }
})

test('native: the content-check sentence after real text is a 400 content_filter', { timeout: 30_000 }, async () => {
  const { h, res } = await nativeCase(false, (ws, tid) => {
    text(ws, tid, LEAD)
    text(ws, tid, BLOCKED)
  })
  try {
    assert.equal(res.status, 400)
    const data = await res.json()
    assert.equal(data.error.code, 'content_filter')
    assert.ok(!JSON.stringify(data).includes('Try asking again - a small rephrase') || /automated check/.test(data.error.message))
  } finally { await done(h) }
})

test('native: a mention of the usage-limit sentence after a colon is an ordinary reply', { timeout: 30_000 }, async () => {
  const mention = `The usage page shows: ${QUOTA}`
  const { h, res } = await nativeCase(false, (ws, tid) => {
    text(ws, tid, 'The usage page shows: ')
    text(ws, tid, QUOTA)
  })
  try {
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, mention)
  } finally { await done(h) }
})

// ------------------------------------------------- text-convention handler

let seq = 0
function textHarness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const outpost = {
    direct: true,
    outpostId: async () => '',
    session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }),
  }
  const sessions = createSessionStore()
  const identity = `sentinel-tail-${++seq}`
  const ask = (body, options = {}) => handleChatCompletions({
    body: { model: 'smart', ...body },
    outpostMgr: { ensure: async () => outpost },
    sessions,
    options: { identity, log: (l) => logs.push(l), ...options },
  })
  return {
    ask,
    logs,
    socket: () => until(() => FakeSocket.open[0], 'the Quick socket', 10_000),
    restore() { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket },
  }
}
async function turnAt(ws, n) {
  await until(() => ws.userMessages().length >= n, `user message #${n}`, 10_000)
  return ws.userMessages()[n - 1].thread_id
}
const user = (stream) => ({ stream, messages: [{ role: 'user', content: 'hello' }] })

test('text path: the sentence glued to the end of the last text is a 429, not a 200 reply', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask(user(false))
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    text(ws, tid, LEAD)
    text(ws, tid, QUOTA)
    complete(ws, tid)
    const res = await pending
    assert.equal(res.status, 429)
    const data = await res.json()
    assert.equal(data.error.type, 'rate_limit_error')
    assert.ok(!JSON.stringify(data).includes('Check your profile'))
  } finally { h.restore() }
})

test('text path: the sentence as a text block behind a reasoning block is a 429', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask(user(false))
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    text(ws, tid, 'Two existing pytest assertions constrain the edit:')
    think(ws, tid)
    text(ws, tid, QUOTA)
    complete(ws, tid)
    const res = await pending
    assert.equal(res.status, 429)
    assert.ok(!JSON.stringify(await res.json()).includes('Check your profile'))
  } finally { h.restore() }
})

test('text path, streaming after the headers are out: the sentence is an error event, never content', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const res = await h.ask(user(true), { headerWaitMs: 1 })
    assert.equal(res.status, 200, 'the header wait ran out first')
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    text(ws, tid, LEAD)
    text(ws, tid, QUOTA)
    complete(ws, tid)
    const events = sseEvents(await res.text())
    assert.ok(!/usage limit/.test(contentOf(events)), `the sentence must not arrive as content: ${JSON.stringify(contentOf(events))}`)
    assert.ok(contentOf(events).startsWith('The tools are loaded.'), 'the text before it is delivered')
    const err = events.find((e) => e.error)
    assert.ok(err, 'an error event ends the stream')
    assert.equal(err.error.type, 'rate_limit_error')
  } finally { h.restore() }
})

test('text path: a mention of the sentence after a colon is an ordinary reply', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask(user(false))
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    text(ws, tid, 'The usage page shows: ')
    text(ws, tid, QUOTA)
    complete(ws, tid)
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, `The usage page shows: ${QUOTA}`)
  } finally { h.restore() }
})
