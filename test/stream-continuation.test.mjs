// Ported from upstream magpie-aws-quick 0.1.21 (handler.mjs) to the native
// path, which runs its own turn loop and never reaches upstream's handler:
//
// 1. A turn the server cuts off mid-stream ("Something went wrong" or
//    stream_truncated) while the model has only reasoned so far is continued
//    once on the same thread, anchored on the tail of that reasoning. The
//    stopped turn's stale terminal events must not end the continuation.
// 2. Out of continuations, a reasoning-only cutoff after long thinking fails
//    as a non-retryable 422: re-sending the same request thinks the same way
//    and dies the same way.
// 3. Once visible text or a tool call has reached the client, nothing is
//    continued: the error surfaces as before.
// 4. Clip archive (opt-in): turns the 64KB frame cannot carry are written to
//    disk and the frame points at the file instead of only counting them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createNativeBridge, turnText } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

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
  stops() { return this.frames.filter((f) => f.type === 'stop_generation').length }
}

function harness(bridgeOpts = {}) {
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
    ...bridgeOpts,
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  // Answer each turn as it is sent — the priming turn, then one turn per
  // replayed history message — and stop before the request turn, which the
  // test drives itself. `historyTurns` is how many earlier messages the
  // bridge will write into the thread (see seedHistory: every user and
  // assistant message before the final user message).
  const primeAndWait = async ({ historyTurns = 0 } = {}) => {
    const ws = await until(() => FakeSocket.open[0], 'socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    for (let i = 0; i < historyTurns; i++) {
      await until(() => ws.userMessages().length >= 2 + i, `history turn ${i + 1}`)
      const m = ws.userMessages()[1 + i]
      assert.equal(m.thread_id, tid, 'the history is written on the same thread')
      assert.doesNotMatch(m.text, /^user: |^assistant: /m, 'a written turn is not a pasted transcript')
      ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'noted' } })
      ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    }
    await until(() => ws.userMessages().length >= 2 + historyTurns, 'the request turn')
    return { ws, tid }
  }
  return { bridge, logs, restore, primeAndWait }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (messages, tools = [tool('Read')]) => ({ model: 'smart', stream: false, tools, messages: [{ role: 'system', content: 'You are a test client.' }, ...messages] })

test('a reasoning-only mid-stream cutoff continues once on the same thread', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'step one: read the config file' } })
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'Something went wrong' } })
    await until(() => ws.stops() >= 1, 'stop_generation for the killed turn')
    // the killed turn's tail: settles the stop and must be discarded
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 3, 'the continuation message')
    // a late stale terminal before any new generation must not end the turn
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.choices[0].message.content, 'done', 'the continued turn answered')
    assert.match(data.choices[0].message.reasoning_content, /resuming/i, 'the client sees that the stream was resumed')
    const cont = ws.userMessages()[2]
    assert.equal(cont.thread_id, tid, 'continued on the same thread')
    assert.match(cont.text, /cut off/)
    assert.match(cont.text, /step one: read the config file/, 'anchored on the reasoning already captured')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('out of continuations, a long reasoning-only cutoff fails as a non-retryable 422', { timeout: 30_000 }, async () => {
  const h = harness({ streamContinuations: 0, thinkOnlyStallMs: 0 })
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'thinking for a long time' } })
    ws.emit({ type: 'stream_truncated', thread_id: tid, payload: {} })
    const res = await pending

    assert.equal(res.status, 422)
    const data = await res.json()
    assert.equal(data.error.type, 'invalid_request_error')
    assert.match(data.error.message, /单轮输出上限/)
    assert.equal(ws.userMessages().length, 2, 'nothing was re-sent')
    await until(() => h.bridge.deviceCount === 0, 'the failed device to be released')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a short reasoning-only cutoff out of continuations keeps the plain stream error', { timeout: 30_000 }, async () => {
  const h = harness({ streamContinuations: 0 })
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'brief thought' } })
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'Something went wrong' } })
    const res = await pending
    assert.equal(res.status, 502, 'below the stall threshold the error stays retryable')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a cutoff after visible text is not continued', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request([{ role: 'user', content: 'plan the refactor' }]))
    const { ws, tid } = await h.primeAndWait()
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'thinking' } })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Here is the plan:' } })
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'Something went wrong' } })
    const res = await pending
    assert.equal(res.status, 502)
    assert.equal(ws.userMessages().length, 2, 'no continuation after visible output')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

const bigConvo = () => {
  const m = [{ role: 'user', content: 'start the task' }]
  for (let i = 0; i < 10; i++) {
    m.push({ role: 'assistant', content: `old-reply-${i} ${'x'.repeat(12_000)}` })
    m.push({ role: 'user', content: `old-ask-${i} ${'y'.repeat(12_000)}` })
  }
  m.push({ role: 'user', content: 'now continue' })
  return m
}

test('clip archive is off by default: the frame only counts dropped turns', () => {
  const text = turnText(bigConvo(), { maxBytes: 40_000 })
  assert.match(text, /earlier message\(s\) omitted/)
  assert.doesNotMatch(text, /Full text on disk/)
})

test('clip archive writes dropped turns to disk and points the frame at them', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'native-clip-'))
  try {
    const text = turnText(bigConvo(), { maxBytes: 40_000, archive: { tools: [{ name: 'Bash' }, { name: 'Read' }], threadId: 'thread-1', dir } })
    const files = readdirSync(path.join(dir, 'threads'))
    assert.equal(files.length, 1, 'one clip file')
    const file = path.join(dir, 'threads', files[0])
    assert.ok(text.includes(`Full text on disk: ${file}`), 'the frame names the file')
    assert.match(text, /`Bash` or `Read`/, 'the note names the client tools that can read it')
    assert.ok(Buffer.byteLength(text) <= 40_000 + 512, 'the note fits the frame budget')
    const body = readFileSync(file, 'utf8')
    assert.match(body, /old-reply-0 x{12000}/, 'dropped turns are kept at full length')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a new thread receives the user turns as turns of their own and never its own replies as user text', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'native-clip-'))
  const prev = process.env.MAGPIE_QUICK_CLIP_DIR
  process.env.MAGPIE_QUICK_CLIP_DIR = dir
  const h = harness({ clipArchive: true })
  try {
    // Only the user's own words are written into the thread: a user turn
    // carrying the model's own earlier reply is what it answered "this is my
    // own output wrapped up as user input" on a live account.
    const historyTurns = bigConvo().filter((m) => m.role === 'user').length - 1
    const pending = h.bridge.handle(request(bigConvo(), [tool('Bash')]))
    const { ws, tid } = await h.primeAndWait({ historyTurns })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await pending
    assert.equal(res.status, 200)
    const msgs = ws.userMessages()
    // One priming turn, then the user's earlier messages as turns of their
    // own, and the request as a plain user message. No turn is a transcript,
    // and no turn carries the model's own earlier reply.
    assert.ok(msgs.length > 3, 'the history was written as several turns')
    const turns = msgs.slice(1)
    assert.ok(turns.every((m) => !/^user: |^assistant: /m.test(m.text ?? '')), 'no turn is a pasted transcript')
    assert.ok(turns.every((m) => m.thread_id === tid), 'one thread')
    assert.ok(turns.every((m) => !/old-reply-\d/.test(m.text ?? '')), 'the model never gets its own reply back as user text')
    assert.equal(turns[turns.length - 1].text.split('\n')[0], 'now continue', 'the request is the newest user message alone')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
    if (prev === undefined) delete process.env.MAGPIE_QUICK_CLIP_DIR
    else process.env.MAGPIE_QUICK_CLIP_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
