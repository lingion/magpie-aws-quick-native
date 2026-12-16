// Silent empty replies and content-filter stops.
//
// Seen in production on 2026-12-16: in Claude Code sessions served by aws-quick,
// after one normal round every later message ended within a few seconds with
// no reply and no error. app.log showed 157 native turns "0 tool call(s), 0
// chars of text, ended=true"; 154 of them right after "priming failed (The
// model's content filter stopped this reply. Rephrase, or start a new chat.);
// sending the request with the first-step note". The request turn then ended
// empty too, and the bridge delivered that as a normal 200 reply with no
// content, so the client neither showed an error nor retried.
//
// Locks:
//  - a content-filter stop (priming turn or request turn, error frame or
//    guardrail_blocked) is a 400 content_filter error, on both paths;
//  - a turn that ends with no text and no tool call is an error, never a 200
//    with nothing in it, on both paths, streaming or not;
//  - a compaction request (Claude Code's "create a detailed summary of the
//    conversation so far") skips the native bridge and its max reasoning
//    effort is capped at high.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions, isCompactionRequest } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const FILTER = "The model's content filter stopped this reply. Rephrase, or start a new chat."
const COMPACT = "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions."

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

function sseEvents(text) {
  return text.split('\n\n').map((b) => b.trim()).filter((b) => b.startsWith('data: ') && b !== 'data: [DONE]').map((b) => JSON.parse(b.slice(6)))
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, extra = {}) => ({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: text }], ...extra })

// --- native bridge ----------------------------------------------------------

function nativeHarness() {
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
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const priming = async (i = 0) => {
    const ws = await until(() => FakeSocket.open[i], `socket ${i}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    return { ws, tid: ws.userMessages()[0].thread_id }
  }
  const loadSkill = async (ws, tid) => {
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
  }
  return { bridge, logs, restore, priming, loadSkill }
}

test('native: a priming turn stopped by the content filter fails the request as 400 content_filter, no request turn is sent', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.priming()
    ws.emit({ type: 'error', thread_id: tid, payload: { message: FILTER } })
    const res = await pending
    assert.ok(res, 'answered here, not handed to the text-convention handler')
    assert.equal(res.status, 400)
    const data = await res.json()
    assert.equal(data.error.code, 'content_filter')
    assert.match(data.error.message, /content filter/)
    await tick()
    assert.equal(ws.userMessages().length, 1, 'the request turn was not sent after the filtered priming turn')
    assert.equal(h.bridge.deviceCount, 0)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('native: a request turn stopped by the content filter is a 400, not a fallback', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    ws.emit({ type: 'guardrail_blocked', thread_id: tid, payload: { message: FILTER } })
    const res = await pending
    assert.ok(res)
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, 'content_filter')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('native: a request turn that ends with no text and no tool call is a 502 error, not an empty 200 or a fallback', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.ok(res, 'answered here, not handed to the text-convention handler')
    assert.equal(res.status, 502)
    const data = await res.json()
    assert.equal(data.error.type, 'api_error')
    assert.match(data.error.message, /空回复/)
    await tick()
    assert.equal(h.bridge.deviceCount, 0, 'the device of the empty turn is released')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('native, streaming: a turn that only reasoned and then ended ends the stream with an error event', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle(request('read the file', { stream: true }))
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'let me think' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.equal(res.status, 200, 'the reasoning was already streamed')
    const events = sseEvents(await res.text())
    const err = events.find((e) => e.error)
    assert.ok(err, 'an error event ends the stream')
    assert.match(err.error.message, /空回复/)
    assert.ok(!events.some((e) => e.choices?.[0]?.finish_reason === 'stop'), 'no normal stop is reported')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('native: a normal reply still goes through', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'done')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('native: a compaction request is left to the text-convention handler without opening a device', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try {
    const body = request('ignored', { messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: [{ type: 'text', text: COMPACT }] }] })
    assert.equal(await h.bridge.handle(body), null)
    await tick()
    assert.equal(FakeSocket.open.length, 0, 'no socket was opened')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('isCompactionRequest looks at the last user message only', () => {
  assert.equal(isCompactionRequest({ messages: [{ role: 'user', content: COMPACT }] }), true)
  assert.equal(isCompactionRequest({ messages: [{ role: 'user', content: COMPACT }, { role: 'assistant', content: 'x' }, { role: 'user', content: 'go on' }] }), false)
  assert.equal(isCompactionRequest({ messages: [{ role: 'user', content: 'summarize this file' }] }), false)
  assert.equal(isCompactionRequest({}), false)
})

// --- text-convention handler --------------------------------------------------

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
  const identity = `empty-turn-${++seq}`
  const ask = (body, options = {}, effortHeader) => handleChatCompletions({
    body: { model: 'smart', ...body },
    outpostMgr: { ensure: async () => outpost },
    sessions,
    options: { identity, log: (l) => logs.push(l), ...options },
    effortHeader,
  })
  return {
    ask,
    logs,
    socket: () => until(() => FakeSocket.open[0], 'the Quick socket'),
    restore() { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket },
  }
}
async function turnAt(ws, n) {
  await until(() => ws.userMessages().length >= n, `user message #${n}`)
  return ws.userMessages()[n - 1].thread_id
}

test('text path: a turn that ends with nothing is a 502 error, not an empty 200', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    ws.emit({ type: 'message_complete', thread_id: await turnAt(ws, 1), payload: {} })
    const res = await pending
    assert.equal(res.status, 502)
    assert.match((await res.json()).error.message, /空回复/)
  } finally { h.restore() }
})

test('text path, streaming before the headers: an empty turn is a 502 before any stream starts', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: true, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    ws.emit({ type: 'message_complete', thread_id: await turnAt(ws, 1), payload: {} })
    const res = await pending
    assert.equal(res.status, 502)
  } finally { h.restore() }
})

test('text path, streaming after the headers: an empty turn ends with an error event', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const res = await h.ask({ stream: true, messages: [{ role: 'user', content: 'hello' }] }, { headerWaitMs: 1 })
    assert.equal(res.status, 200)
    const ws = await h.socket()
    ws.emit({ type: 'message_complete', thread_id: await turnAt(ws, 1), payload: {} })
    const events = sseEvents(await res.text())
    const err = events.find((e) => e.error)
    assert.ok(err, 'an error event ends the stream')
    assert.match(err.error.message, /空回复/)
  } finally { h.restore() }
})

test('text path: a content-filter stop is a 400 content_filter error', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    ws.emit({ type: 'error', thread_id: await turnAt(ws, 1), payload: { message: FILTER } })
    const res = await pending
    assert.equal(res.status, 400)
    const data = await res.json()
    assert.equal(data.error.code, 'content_filter')
    assert.match(data.error.message, /content filter/)
  } finally { h.restore() }
})

test('text path: a compaction request asks for at most high reasoning effort', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: COMPACT }] }, {}, 'max')
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    assert.equal(ws.userMessages()[0].thinking_effort, 'high')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: '<summary>ok</summary>' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await pending).status, 200)
  } finally { h.restore() }
})

test('text path: an ordinary request keeps max reasoning effort', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }] }, {}, 'max')
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    assert.equal(ws.userMessages()[0].thinking_effort, 'max')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'hi' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await pending).status, 200)
  } finally { h.restore() }
})
