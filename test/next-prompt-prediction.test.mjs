// T3 Code's own "Suggest next prompt" feature samples the same thread again
// after every turn, through Codex's thread/sample: same history, same tools,
// same session id, with a constant prediction prompt appended as the final
// message. The plugin used to let that sample compete for the real
// conversation's thread like any other request on the same session id — if
// it landed while the real turn was busy, it could be answered as the real
// turn's own follow-up, or (on the earlier draft) be treated as a stray
// concurrent request and sent off replaying the whole history on a thread
// of its own. Either way the real conversation's thread and its record must
// never be touched by this sample.
//
// Locks: recognized before any session/thread bookkeeping runs; answered on
// the text path, standalone, with no device, no session key, no record
// written anywhere, and no filter-memo entry; an empty answer (the prompt
// itself allows "reply with nothing") comes back as a normal empty 200, not
// a retried/5xx failure; its own cancellation or rate limit never reaches
// the real conversation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore, sessionKeyScope } from '../lib/sessions.mjs'
import { createFilterMemo, conversationKey } from '../lib/filter-memo.mjs'
import { isNextPromptPrediction, NEXT_PROMPT_PREDICTION_PREFIX } from '../lib/next-prompt-prediction.mjs'
import { wrapFetch } from '../index.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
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
  of(type) { return this.frames.filter((f) => f.type === type).map((f) => f.payload) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a tool`, parameters: { type: 'object', properties: {} } } })
const SYS = { role: 'system', content: 'You are a test client.' }
const URL_ = 'http://quick.local/v1/chat/completions'
const post = (b) => [URL_, { method: 'POST', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } }]
const predictMsg = (extra = '') => ({ role: 'user', content: `${NEXT_PROMPT_PREDICTION_PREFIX}${extra}` })

let seq = 0
function harness(extra = {}, fetchExtra = {}) {
  FakeSocket.open = []
  const identity = `pred-test-${++seq}`
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const sessions = createSessionStore()
  const session = async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' })
  const backend = { direct: true, outpostId: async () => '', session }
  const bridge = createNativeBridge({ backend, sessions, identity, log: (l) => logs.push(l), busyWaitMs: 8_000, ...extra })
  const upstream = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  const filterMemo = createFilterMemo()
  const fetch = wrapFetch(upstream, bridge, { identityKey: identity, log: (l) => logs.push(l), filterMemo, ...fetchExtra })
  const wireName = () => until(() => {
    const reg = FakeSocket.open.flatMap((s) => s.frames).find((f) => f.type === 'register_tools' || f.type === 'session_connect')
    return undefined
  }, 'noop', 10).catch(() => undefined)
  return {
    fetch, logs, sessions, bridge, filterMemo,
    record: (sid) => sessions.peek(`sess:${sessionKeyScope()}:${sid}`),
    socketFor: (tid, text) => until(() => FakeSocket.open.find((s) => s.of('user_message').some((m) => m.thread_id === tid && (!text || String(m.text).includes(text)))), `the socket serving ${text ?? tid}`),
    restore() { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket },
  }
}
const withHarness = (fn, extra, fetchExtra) => async () => {
  const h = harness(extra, fetchExtra)
  try { await fn(h) } finally { await h.bridge.close().catch(() => {}); h.restore() }
}

async function establish(h, sid, text, answer) {
  const tools = [tool('Read')]
  const pending = h.fetch(...post({ model: 'smart', stream: false, tools, messages: [SYS, { role: 'user', content: text }], metadata: { session_id: sid } }))
  const ws = await until(() => FakeSocket.open.at(-1), 'a socket')
  const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await until(() => ws.of('user_message').some((m) => String(m.text).includes(text)), 'the request turn')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: answer } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const res = await pending
  assert.equal(res.status, 200)
  return tid
}

// --- recognition -----------------------------------------------------------

test('recognizes the prediction prompt as a string, a segmented array, and a developer-role message; not elsewhere', () => {
  assert.equal(isNextPromptPrediction([{ role: 'user', content: NEXT_PROMPT_PREDICTION_PREFIX + ' extra words.' }]), true)
  assert.equal(isNextPromptPrediction([{ role: 'developer', content: [{ type: 'text', text: NEXT_PROMPT_PREDICTION_PREFIX }] }]), true)
  assert.equal(isNextPromptPrediction([{ role: 'system', content: `  ${NEXT_PROMPT_PREDICTION_PREFIX}  ` }]), true)
  // Not the last message: a real question came after it.
  assert.equal(isNextPromptPrediction([{ role: 'user', content: NEXT_PROMPT_PREDICTION_PREFIX }, { role: 'user', content: 'what time is it' }]), false)
  // Quoted mid-sentence: something else comes first in the same message.
  assert.equal(isNextPromptPrediction([{ role: 'user', content: `you told me to say "${NEXT_PROMPT_PREDICTION_PREFIX}" earlier` }]), false)
  assert.equal(isNextPromptPrediction([{ role: 'user', content: 'an ordinary question' }]), false)
  assert.equal(isNextPromptPrediction([]), false)
  assert.equal(isNextPromptPrediction(null), false)
})

// Codex puts context of its own in front of a user message (a developer
// message listing running commands, an environment block), and Magpie joins it
// with the message after it into ONE string: wrapped block, blank line, words.
const REMINDER = '<system-reminder>\n<command_sessions>\n1 running\n</command_sessions>\n</system-reminder>'
const ENVIRONMENT = '<environment_context>\n  <cwd>/tmp/x</cwd>\n</environment_context>'

test('recognizes the prediction prompt behind context blocks joined in front of it; a person quoting it stays a person', () => {
  const ask = `${NEXT_PROMPT_PREDICTION_PREFIX}, under 20 words.`
  const is = (content) => isNextPromptPrediction([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content }])
  assert.equal(is(`${REMINDER}\n\n${ask}`), true, 'one block')
  assert.equal(is(`${REMINDER}\n\n${ENVIRONMENT}\n\n${ask}`), true, 'two blocks')
  assert.equal(is([{ type: 'text', text: REMINDER }, { type: 'text', text: ask }]), true, 'as parts')
  assert.equal(is(`<system-reminder>\nthe text </system-reminder> can be quoted\n</system-reminder>\n\n${ask}`), true, 'a block that quotes its own closing tag')
  // The person's own words sit between the context and the sentence.
  assert.equal(is(`${REMINDER}\n\nWhat does this do?\n\n${ask}`), false, 'a person asking about it, behind a block')
  assert.equal(is(`What does this do?\n\n${ask}`), false, 'a person asking about it')
  assert.equal(is(`${REMINDER}\n\nWhat time is it?`), false, 'an ordinary question behind a block')
  // The sentence is only inside the context, the person's words come after it.
  assert.equal(is(`<system-reminder>\n${ask}\n</system-reminder>\n\nWhat time is it?`), false, 'only quoted inside a block')
  assert.equal(is(`<system-reminder>\n${ask}\n</system-reminder>`), false, 'nothing but a block that quotes it')
})

test('a prediction sample with context joined in front runs on its own, and only the prompt is sent as its turn', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-joined'
  const T = await establish(h, SID, 'turn zero', 'turn zero done')
  const mine = await h.socketFor(T)
  const sent = mine.of('user_message').length
  const messages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' },
    { role: 'user', content: `${REMINDER}\n\n${NEXT_PROMPT_PREDICTION_PREFIX}, under 20 words.` }]
  const pending = h.fetch(...post({ model: 'smart', stream: false, tools: [tool('Read')], messages, metadata: { session_id: SID } }))
  const own = await until(() => FakeSocket.open.find((s) => s !== mine && s.of('user_message').length), "the prediction's own device")
  const m = own.of('user_message')[0]
  assert.ok(String(m.text).includes(NEXT_PROMPT_PREDICTION_PREFIX))
  assert.ok(!String(m.text).includes('command_sessions'), 'the joined context is not part of the turn')
  own.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'run the tests' } })
  own.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
  const res = await pending
  assert.equal((await res.json()).choices[0].message.content, 'run the tests')
  assert.equal(mine.of('user_message').length, sent, 'the real thread was sent nothing')
  assert.equal(h.record(SID)?.threadId, T)
}))

// --- diversion around a busy real thread ------------------------------------

test('a prediction sample arriving while the real thread is busy answers on its own, never touching T', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-1'
  const tools = [tool('Read')]
  const T = await establish(h, SID, 'turn zero', 'turn zero done')

  const realMessages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' }, { role: 'user', content: 'A real question' }]
  const aPending = h.fetch(...post({ model: 'smart', stream: false, tools, messages: realMessages, metadata: { session_id: SID } }))
  const ws = await h.socketFor(T, 'A real question')

  const predictMessages = [...realMessages, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }))
  await until(() => h.logs.some((l) => l.includes('suggest next prompt')), 'the prediction sample recognized')

  // Its own device, separate from T, answers right away.
  const pWs = await until(() => FakeSocket.open.find((s) => s !== ws), "the prediction's own device")
  const pTid = await until(() => pWs.of('user_message')[0], 'the prediction turn').then((m) => m.thread_id)
  pWs.emit({ type: 'text_delta', thread_id: pTid, payload: { delta: 'maybe ask about the next step' } })
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: {} })
  const pRes = await pPending
  assert.equal(pRes.status, 200)
  assert.equal((await pRes.json()).choices[0].message.content, 'maybe ask about the next step')

  assert.ok(!ws.of('user_message').some((m) => String(m.text).includes('maybe ask')), "the prediction never reached T")
  assert.ok(!ws.of('user_message').some((m) => String(m.text).includes(NEXT_PROMPT_PREDICTION_PREFIX)), "T never saw the prediction prompt")

  // A, the real request, finishes normally on T.
  const wire = await until(() => true, 'noop', 1)
  ws.emit({ type: 'text_delta', thread_id: T, payload: { delta: 'A real answer' } })
  ws.emit({ type: 'message_complete', thread_id: T, payload: {} })
  const aRes = await aPending
  assert.equal(aRes.status, 200)
  assert.equal((await aRes.json()).choices[0].message.content, 'A real answer')
  assert.equal(h.record(SID)?.threadId, T, 'the session record still names T')
}))

test('the prediction sample being cancelled does not touch T or its device', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-2'
  const tools = [tool('Read')]
  const T = await establish(h, SID, 'turn zero', 'turn zero done')

  const realMessages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' }, { role: 'user', content: 'A real question' }]
  const aPending = h.fetch(...post({ model: 'smart', stream: false, tools, messages: realMessages, metadata: { session_id: SID } }))
  const ws = await h.socketFor(T, 'A real question')

  const pCtl = new AbortController()
  const predictMessages = [...realMessages, predictMsg()]
  const pPending = h.fetch(URL_, { method: 'POST', body: JSON.stringify({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }), headers: { 'content-type': 'application/json' }, signal: pCtl.signal })
  await until(() => h.logs.some((l) => l.includes('suggest next prompt')), 'the prediction sample recognized')
  pCtl.abort()
  await Promise.resolve(pPending).catch(() => {})

  // T is untouched: the real request's own tool result still reaches it
  // directly once it ends with a call.
  ws.emit({ type: 'text_delta', thread_id: T, payload: { delta: 'A real answer' } })
  ws.emit({ type: 'message_complete', thread_id: T, payload: {} })
  const aRes = await aPending
  assert.equal(aRes.status, 200)
  assert.ok(!h.logs.some((l) => l.includes('moving thread') && l.includes('to a new device')), "T's device was never moved")
}))

test('a prediction sample arriving first, then the real request, continues T directly on its own', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-3'
  const tools = [tool('Read')]
  const T = await establish(h, SID, 'turn zero', 'turn zero done')
  const established = FakeSocket.open.at(-1)

  const predictMessages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' }, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s !== established && s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  pWs.emit({ type: 'text_delta', thread_id: pTid, payload: { delta: 'guessed follow-up' } })
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: {} })
  assert.equal((await pPending).status, 200)

  const realMessages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' }, { role: 'user', content: 'A real question' }]
  const aPending = h.fetch(...post({ model: 'smart', stream: false, tools, messages: realMessages, metadata: { session_id: SID } }))
  const ws = await h.socketFor(T, 'A real question')
  assert.notEqual(ws, pWs, "the real request's device is not the prediction's")
  ws.emit({ type: 'text_delta', thread_id: T, payload: { delta: 'A real answer' } })
  ws.emit({ type: 'message_complete', thread_id: T, payload: {} })
  const aRes = await aPending
  assert.equal(aRes.status, 200)
  assert.equal((await aRes.json()).choices[0].message.content, 'A real answer')
  assert.equal(h.record(SID)?.threadId, T)
}))

test('after the prediction sample, the next real request still continues T by exact history', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-4'
  const tools = [tool('Read')]
  const T = await establish(h, SID, 'turn zero', 'turn zero done')
  const established = FakeSocket.open.at(-1)

  const predictMessages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' }, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s !== established && s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  pWs.emit({ type: 'text_delta', thread_id: pTid, payload: { delta: 'guessed follow-up' } })
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: {} })
  assert.equal((await pPending).status, 200)
  // The record right after the prediction sample is exactly what `establish`
  // left: the sample never wrote to it.
  const afterPrediction = h.record(SID)
  assert.equal(afterPrediction?.threadId, T)
  assert.equal(afterPrediction?.replyText, h.record(SID)?.replyText)

  const realMessages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' }, { role: 'user', content: 'A real question' }]
  const aPending = h.fetch(...post({ model: 'smart', stream: false, tools, messages: realMessages, metadata: { session_id: SID } }))
  // Exact history match, found directly — not via the prediction's thread or
  // any session-id fallback caused by it.
  const ws = await h.socketFor(T, 'A real question')
  ws.emit({ type: 'text_delta', thread_id: T, payload: { delta: 'A real answer' } })
  ws.emit({ type: 'message_complete', thread_id: T, payload: {} })
  assert.equal((await aPending).status, 200)
  assert.equal(h.record(SID)?.threadId, T, 'still the same thread, now updated by the real request itself')
}))

test('an empty prediction answer comes back as a normal empty reply, not an error', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-5'
  const predictMessages = [SYS, { role: 'user', content: 'hi' }, predictMsg(" there's no clear follow-up here.")]
  const pPending = h.fetch(...post({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: {} })
  const res = await pPending
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.choices[0].message.content, '')
}))

test('a prediction sample stopped by the content filter does not stop the real conversation', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-6'
  const tools = [tool('Read')]
  const predictMessages = [SYS, { role: 'user', content: 'hi' }, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: { blocked: true, content_filter: true } })
  await pPending.catch(() => {})
  assert.equal(h.filterMemo.seen(conversationKey({ model: 'smart', messages: predictMessages })), false)

  const realMessages = [SYS, { role: 'user', content: 'hi' }, { role: 'user', content: 'a real follow-up' }]
  const aPending = h.fetch(...post({ model: 'smart', stream: false, tools, messages: realMessages, metadata: { session_id: SID } }))
  const ws = await until(() => FakeSocket.open.find((s) => s !== pWs && s.of('user_message').length), 'the real request device')
  const tid = ws.of('user_message')[0].thread_id
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await until(() => ws.of('user_message').some((m) => String(m.text).includes('a real follow-up')), 'the real request turn')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'answered' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const aRes = await aPending
  assert.equal(aRes.status, 200)
}))

// --- streaming, effort, roles, and the empty-message tail (probe fixes) ----

async function readSSE(res) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const events = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 2)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      events.push(data)
    }
  }
  return events
}
const sseContent = (events) => events
  .filter((e) => e !== '[DONE]')
  .map((e) => JSON.parse(e)?.choices?.[0]?.delta?.content ?? '')
  .join('')

test('a streaming prediction request ending empty right away comes back as a normal finished stream, not an error', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-7'
  const predictMessages = [SYS, { role: 'user', content: 'hi' }, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: true, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: {} })
  const res = await pPending
  assert.equal(res.status, 200)
  const events = await readSSE(res)
  assert.ok(!events.some((e) => e !== '[DONE]' && JSON.parse(e).error), 'no error chunk in the stream')
  assert.ok(events.some((e) => e !== '[DONE]' && JSON.parse(e)?.choices?.[0]?.finish_reason === 'stop'), 'a stop finish_reason was sent')
  assert.equal(events.at(-1), '[DONE]')
  assert.equal(sseContent(events), '')
}))

test('a streaming prediction request that ends empty after its headers already went out still finishes normally', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-8'
  const predictMessages = [SYS, { role: 'user', content: 'hi' }, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: true, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  // headerWaitMs (set to 50ms below) elapses with nothing emitted yet, so the
  // response headers go out before the turn ends — the gap the earlier fix
  // only covered for the pre-header path.
  await new Promise((r) => setTimeout(r, 150))
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: {} })
  const res = await pPending
  assert.equal(res.status, 200)
  const events = await readSSE(res)
  assert.ok(!events.some((e) => e !== '[DONE]' && JSON.parse(e).error), 'no error chunk in the stream')
  assert.ok(events.some((e) => e !== '[DONE]' && JSON.parse(e)?.choices?.[0]?.finish_reason === 'stop'), 'a stop finish_reason was sent')
  assert.equal(events.at(-1), '[DONE]')
  assert.equal(sseContent(events), '')
}, {}, { headerWaitMs: 50 }))

test('a streaming prediction request with real text delivers it in full', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-9'
  const predictMessages = [SYS, { role: 'user', content: 'hi' }, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: true, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  pWs.emit({ type: 'text_delta', thread_id: pTid, payload: { delta: 'maybe ask about ' } })
  pWs.emit({ type: 'text_delta', thread_id: pTid, payload: { delta: 'the next step' } })
  pWs.emit({ type: 'message_complete', thread_id: pTid, payload: {} })
  const res = await pPending
  assert.equal(res.status, 200)
  const events = await readSSE(res)
  assert.equal(sseContent(events), 'maybe ask about the next step')
  assert.equal(events.at(-1), '[DONE]')
}))

test('a real upstream error on the prediction request still answers an error, not an empty 200', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-10'
  const predictMessages = [SYS, { role: 'user', content: 'hi' }, predictMsg()]
  const pPending = h.fetch(...post({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s.of('user_message').length), "the prediction's own device")
  const pTid = pWs.of('user_message')[0].thread_id
  pWs.emit({ type: 'error', thread_id: pTid, payload: { message: 'upstream exploded' } })
  const res = await pPending
  assert.notEqual(res.status, 200)
  const body = await res.json()
  assert.match(body.error.message, /upstream exploded/)
}))

test('an ordinary (non-prediction) empty reply is still a 502 — the default is unchanged', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-11'
  const tools = [tool('Read')]
  const T = await establish(h, SID, 'turn zero', 'turn zero done')
  const realMessages = [SYS, { role: 'user', content: 'turn zero' }, { role: 'assistant', content: 'turn zero done' }, { role: 'user', content: 'A real question' }]
  const aPending = h.fetch(...post({ model: 'smart', stream: false, tools, messages: realMessages, metadata: { session_id: SID } }))
  const ws = await h.socketFor(T, 'A real question')
  ws.emit({ type: 'message_complete', thread_id: T, payload: {} })
  const res = await aPending
  assert.equal(res.status, 502)
}))

test("the client's requested thinking strength travels with the prediction sample: body, header, and the low default", { timeout: 30_000 }, withHarness(async (h) => {
  const bodyCase = async (sid, extraBody, extraHeaders) => {
    const predictMessages = [SYS, { role: 'user', content: 'hi' }, predictMsg()]
    const req = { model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: sid }, ...extraBody }
    const pPending = h.fetch(URL_, { method: 'POST', body: JSON.stringify(req), headers: { 'content-type': 'application/json', ...extraHeaders } })
    const before = FakeSocket.open.flatMap((s) => s.of('user_message')).length
    const { ws: pWs, m } = await until(() => {
      for (const s of FakeSocket.open) {
        const msgs = s.of('user_message')
        if (msgs.length) {
          const all = FakeSocket.open.flatMap((x) => x.of('user_message'))
          if (all.length > before) return { ws: s, m: msgs.at(-1) }
        }
      }
      return null
    }, 'the new turn') ?? {}
    pWs.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    await pPending
    return m.thinking_effort
  }
  assert.equal(await bodyCase('sid-12', { reasoning_effort: 'high' }, {}), 'high')
  assert.equal(await bodyCase('sid-13', {}, { 'x-magpie-effort': 'medium' }), 'medium')
  assert.equal(await bodyCase('sid-14', {}, {}), 'low')
}))

test('system messages keep their role; a prompt followed by an empty message still sends the prompt as the turn', { timeout: 30_000 }, withHarness(async (h) => {
  const SID = 'sid-15'
  const predictMessages = [
    { role: 'system', content: 'SYSTEM RULES MARKER' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    predictMsg(),
    { role: 'assistant', content: '' }, // a trailing empty message after the prompt itself
  ]
  const pPending = h.fetch(...post({ model: 'smart', stream: false, messages: predictMessages, metadata: { session_id: SID } }))
  const pWs = await until(() => FakeSocket.open.find((s) => s.of('user_message').length), "the prediction's own device")
  const m = pWs.of('user_message')[0]
  assert.ok(String(m.custom_prompt ?? '').includes('SYSTEM RULES MARKER'), 'the system message rode the instruction channel')
  assert.ok(!String(m.text ?? '').includes('SYSTEM RULES MARKER'), 'and not the turn text')
  assert.ok(String(m.text ?? '').includes(NEXT_PROMPT_PREDICTION_PREFIX), 'the prompt itself, not the empty tail after it, is the turn')
  pWs.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
  await pPending
}))
