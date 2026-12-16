// The content-check sentence on the text-convention path (lib/handler.mjs).
//
// Seen in production on 2026-12-16 21:58: the native bridge's setup failed and
// the request fell back to the text-convention handler. Amazon Quick's content
// check answered with nothing but "That content did not pass our automated
// check. Try asking again - a small rephrase usually helps." as plain text. The
// native path reports that as a 400 content_filter error; the text-convention
// path had no such check and delivered the sentence as a 200 reply, so the
// client showed it as the model's answer.
//
// Locks: the sentence alone is a 400 content_filter error (non-stream, stream,
// and delivered whole in message_complete); once the stream's headers are
// already out it becomes an in-stream error event, never content; a reply that
// merely starts alike is delivered unchanged; and a blocked turn on a reused
// thread is not re-sent on a fresh thread.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const BLOCKED_PARTS = ['That content ', 'did not pass our automated check. ', 'Try asking again - ', 'a small rephrase usually helps.']
const BLOCKED_SENTENCE = BLOCKED_PARTS.join('')

const tick = () => new Promise((r) => setTimeout(r, 1))
async function until(fn, what, ms = 10_000) {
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

let seq = 0
function harness() {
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
  const identity = `content-check-${++seq}`
  const ask = (body, options = {}) => handleChatCompletions({
    body: { model: 'smart', ...body },
    outpostMgr: { ensure: async () => outpost },
    sessions,
    options: { identity, log: (l) => logs.push(l), ...options },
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
const say = (ws, tid, parts) => {
  for (const delta of parts) ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}

function sseEvents(text) {
  return text.split('\n\n').map((b) => b.trim()).filter((b) => b.startsWith('data: ') && b !== 'data: [DONE]').map((b) => JSON.parse(b.slice(6)))
}

test('text path: the content-check sentence alone is a 400 content_filter error, not a 200 reply', { timeout: 20_000 }, async () => {
  const h = harness()
  try {
    const pending = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    say(ws, await turnAt(ws, 1), BLOCKED_PARTS)
    const res = await pending
    assert.equal(res.status, 400)
    const data = await res.json()
    assert.equal(data.error.code, 'content_filter')
    assert.equal(data.error.type, 'invalid_request_error')
    assert.match(data.error.message, /automated check/, 'the reason reaches the client')
  } finally { h.restore() }
})

test('text path, streaming: the sentence within the header wait is a 400 before any stream starts', { timeout: 20_000 }, async () => {
  const h = harness()
  try {
    const pending = h.ask({ stream: true, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    say(ws, await turnAt(ws, 1), BLOCKED_PARTS)
    const res = await pending
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, 'content_filter')
  } finally { h.restore() }
})

test('text path: the sentence delivered whole in message_complete is a 400 content_filter error', { timeout: 20_000 }, async () => {
  const h = harness()
  try {
    const pending = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: { text: BLOCKED_SENTENCE } })
    const res = await pending
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, 'content_filter')
  } finally { h.restore() }
})

test('text path, streaming after the headers are out: the sentence is an error event, never content', { timeout: 20_000 }, async () => {
  const h = harness()
  try {
    const res = await h.ask({ stream: true, messages: [{ role: 'user', content: 'hello' }] }, { headerWaitMs: 1 })
    assert.equal(res.status, 200, 'the header wait ran out first, as at 21:58 (first text at 10.05 s, wait 10 s)')
    const ws = await h.socket()
    say(ws, await turnAt(ws, 1), BLOCKED_PARTS)
    const events = sseEvents(await res.text())
    const content = events.flatMap((e) => e.choices ?? []).map((c) => c.delta?.content ?? '').join('')
    assert.ok(!/automated check/.test(content), `the sentence must not arrive as content: ${JSON.stringify(content)}`)
    const err = events.find((e) => e.error)
    assert.ok(err, 'an error event ends the stream')
    assert.equal(err.error.code, 'content_filter')
    assert.match(err.error.message, /automated check/)
  } finally { h.restore() }
})

test('text path: a reply that only starts like the sentence is delivered unchanged', { timeout: 20_000 }, async () => {
  const h = harness()
  try {
    const pending = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    say(ws, await turnAt(ws, 1), ['That content ', 'looks fine to me.'])
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'That content looks fine to me.')
  } finally { h.restore() }
})

test('text path: a blocked turn on a reused thread is not sent again on a fresh thread', { timeout: 20_000 }, async () => {
  const h = harness()
  try {
    const first = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }] })
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    say(ws, tid, ['hi there'])
    assert.equal((await first).status, 200)
    const second = h.ask({ stream: false, messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi there' }, { role: 'user', content: 'and now?' }] })
    const tid2 = await turnAt(ws, 2)
    assert.equal(tid2, tid, 'the follow-up reused the cached thread (precondition for the retry path)')
    say(ws, tid2, BLOCKED_PARTS)
    const res = await second
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, 'content_filter')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(ws.userMessages().length, 2, 'no third user message: the blocked content was not re-sent on a fresh thread')
  } finally { h.restore() }
})
