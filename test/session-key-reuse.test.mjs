// The session-keyed reuse fallback of the native bridge.
//
// OpenAI clients resend their whole history every request, and the bridge
// recognises a continuation by hashing that history (strict prefix chain, then
// the reply echo). Both fail when the client rewrites the part of the history
// the thread never saw: Claude Code re-emits its environment and reminder
// blocks when a session is resumed, and a gateway may stamp a different
// request id, so a live session that had been continuing natively for dozens
// of turns suddenly replayed its whole transcript. The model then answered
// "the values come from the conversation record you pasted", which is exactly
// the outcome this fallback removes: the client's own session id identifies
// the thread, and the conversation continues on it natively.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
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
}

function harness() {
  FakeSocket.open = []
  const calls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  // Prime a new thread, then answer its request turn with text.
  const serveText = async (index, text = 'done') => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    return tid
  }
  return { bridge, logs, serveText, restore }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const TOOLS = [tool('Read')]

test('a rewritten history resumes the thread by session id instead of replaying it', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
      ],
    }, { sessionKey: 'sess-1' })
    const tid = await h.serveText(0, 'the file says 120')
    const reply = (await (await first).json()).choices[0].message

    // The client resends its history with the opening message rewritten (the
    // environment block it re-emits on resume): the strict prefix chain and
    // the reply echo both miss, and only the session id still identifies the
    // conversation.
    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file\n\n# Environment\nresumed' },
        reply,
        { role: 'user', content: 'and what did it say?' },
      ],
    }, { sessionKey: 'sess-1' })
    // A reused thread keeps its device: the continuation rides the socket the
    // first turn opened, as a third message on the same thread.
    const ws = FakeSocket.open[0]
    await until(() => ws.userMessages().length >= 3, 'the continuation')
    const t2 = ws.userMessages()[2].thread_id
    ws.emit({ type: 'text_delta', thread_id: t2, payload: { delta: '120' } })
    ws.emit({ type: 'message_complete', thread_id: t2, payload: {} })

    assert.ok(await second, 'the second request was served by the bridge')
    assert.equal(t2, tid, 'the session id resumed the same thread')
    assert.ok(h.logs.some((l) => l.includes('by session id')), 'the fallback logged why it resumed')
    assert.equal(FakeSocket.open.length, 1, 'no fresh thread and no priming turn')
    // A reused thread needs no priming turn and no replayed transcript: the
    // only message it got is the new question itself.
    assert.equal(ws.userMessages().length, 3, 'the priming turn, the first request, then the continuation')
    assert.ok(!/\[Required first step/.test(ws.userMessages()[2].text), 'no first-step directive was re-sent')
    assert.ok(!/^user: |^assistant: /m.test(ws.userMessages()[2].text), 'the transcript was not replayed')
    assert.ok(ws.userMessages()[2].text.includes('and what did it say?'), 'the continuation carried the new question')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// Resuming a Claude Code session under another model changes both the system
// text ("You are powered by the model …") and the agent mode. The mode is part
// of the thread scope, so a session-keyed fallback that hashes it misses and
// the whole history is replayed (live, 2026-12-19: fast → balanced on resume,
// `exact=no fuzzy=no session=no messages=7`). The client's session id is the
// stable anchor; the call-id guard still keeps subagents apart.
test('a resume under another model and mode still resumes by session id', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
      ],
    }, { sessionKey: 'sess-3' })
    const tid = await h.serveText(0, 'the file says 120')
    const reply = (await (await first).json()).choices[0].message

    const second = h.bridge.handle({
      model: 'balanced',
      stream: false,
      tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.\n\nYou are powered by the model aws-quick/balanced[1m].' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'user', content: 'and what did it say?' },
      ],
    }, { sessionKey: 'sess-3' })
    const ws = FakeSocket.open[0]
    await until(() => ws.userMessages().length >= 3, 'the continuation')
    const t2 = ws.userMessages()[2].thread_id
    ws.emit({ type: 'text_delta', thread_id: t2, payload: { delta: '120' } })
    ws.emit({ type: 'message_complete', thread_id: t2, payload: {} })

    assert.ok(await second, 'the second request was served by the bridge')
    assert.equal(t2, tid, 'the session id resumed the same thread')
    assert.equal(FakeSocket.open.length, 1, 'no fresh thread and no priming turn')
    assert.ok(!/^user: |^assistant: /m.test(ws.userMessages()[2].text), 'the transcript was not replayed')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// The client's own system prompt is rewritten on resume too: Claude Code
// re-emits the environment, the model line and the skills roster, and a
// gateway may add a note. A session-keyed fallback scoped by that text would
// miss exactly when it is needed, and the request would replay the transcript
// — the outcome this fallback exists to prevent (live, 2026-12-19: a resumed
// Claude Code session whose second turn replayed while the first matched).
test('a rewritten system prompt still resumes by session id', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
      ],
    }, { sessionKey: 'sess-2' })
    const tid = await h.serveText(0, 'the file says 120')
    const reply = (await (await first).json()).choices[0].message

    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: TOOLS,
      messages: [
        // same conversation, a longer system prompt after the resume
        { role: 'system', content: 'You are a test client.\n\n# Environment\nresumed on another day' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'user', content: 'and what did it say?' },
      ],
    }, { sessionKey: 'sess-2' })
    const ws = FakeSocket.open[0]
    await until(() => ws.userMessages().length >= 3, 'the continuation')
    const t2 = ws.userMessages()[2].thread_id
    ws.emit({ type: 'text_delta', thread_id: t2, payload: { delta: '120' } })
    ws.emit({ type: 'message_complete', thread_id: t2, payload: {} })

    assert.ok(await second, 'the second request was served by the bridge')
    assert.equal(t2, tid, 'the session id resumed the same thread')
    assert.equal(FakeSocket.open.length, 1, 'no fresh thread and no priming turn')
    assert.ok(!/^user: |^assistant: /m.test(ws.userMessages()[2].text), 'the transcript was not replayed')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a session id never splices another conversation\'s tool results into a thread', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
      ],
    }, { sessionKey: 'sess-2' })
    const tid = await h.serveText(0, 'done')
    const reply = (await (await first).json()).choices[0].message

    // Same session id, but the tool result answers a call this thread never
    // made (a subagent of the same client session): the thread is not reused.
    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file\n\n# Environment\nresumed' },
        reply,
        { role: 'tool', tool_call_id: 'call-from-another-subagent', content: 'other content' },
      ],
    }, { sessionKey: 'sess-2' })
    const ws = await until(() => FakeSocket.open[1], 'a socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn of a fresh thread')
    const t2 = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: t2, payload: { delta: 'load_skill quickway' } })
    ws.emit({ type: 'message_complete', thread_id: t2, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: t2, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: t2, payload: {} })

    assert.ok(await second, 'the request was served')
    assert.notEqual(t2, tid, 'a foreign tool result did not resume the old thread')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// The plugin host restarts on every plugin update and is not kept alive
// between requests, so the thread cache is reloaded from disk constantly. A
// reloaded entry used to lose the device binding and the tool signature it was
// registered with, and the native bridge then read it as a thread whose tool
// set had changed: a new thread and a replayed transcript on the next request.
test('a reloaded thread keeps its device binding and tool signature', async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'aqy-sess-'))
  const file = join(dir, 'native-threads.json')
  const store = createSessionStore({ file, now: () => 1_000 })
  const entry = {
    threadId: 'thread-1',
    deviceId: 'outpost-1',
    nameSig: 'Read\nBash',
    sig: 'sig-1',
    replyKey: 'rk',
    tailKey: 'tk',
    callIds: ['call-1'],
  }
  store.set('k1', entry)
  // The store writes on a debounce; flush it the way a process exit would.
  await new Promise((r) => setTimeout(r, 400))
  const onDisk = JSON.parse(writeFileSync === undefined ? '{}' : (await import('node:fs')).readFileSync(file, 'utf8'))
  assert.equal(onDisk.entries.k1.deviceId, 'outpost-1')
  assert.equal(onDisk.entries.k1.nameSig, 'Read\nBash')
  assert.equal(onDisk.entries.k1.sig, 'sig-1')

  const reloaded = createSessionStore({ file, now: () => 1_000 })
  const back = reloaded.peek('k1')
  assert.equal(back?.threadId, 'thread-1')
  assert.equal(back?.deviceId, 'outpost-1', 'the device binding survived the reload')
  assert.equal(back?.nameSig, 'Read\nBash', 'the tool signature survived the reload')
  assert.equal(back?.sig, 'sig-1')
  assert.deepEqual(back?.callIds, ['call-1'])
})

// End to end: a host restart is modelled by building the bridge against a
// store reloaded from disk. The continuation must still resolve to the same
// thread (content chain first, session id as the fallback) and must not open a
// new thread with the transcript replayed.
test('a bridge rebuilt from disk continues the same thread instead of replaying', { timeout: 30_000 }, async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'aqy-e2e-'))
  const file = join(dir, 'native-threads.json')

  FakeSocket.open = []
  const calls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const mk = (store, logs) => createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 't', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: store,
    identity: 'test',
    log: (l) => logs.push(l),
  })
  try {
    const logs1 = []
    const store1 = createSessionStore({ file })
    const b1 = mk(store1, logs1)
    const first = b1.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'read the file' }],
    }, { sessionKey: 'sess-e2e' })
    const tid = await (async () => {
      const ws = await until(() => FakeSocket.open[0], 'socket 0')
      await until(() => ws.userMessages().length >= 1, 'priming')
      const t = ws.userMessages()[0].thread_id
      ws.emit({ type: 'thinking_delta', thread_id: t, payload: { delta: 'load_skill quickway' } })
      ws.emit({ type: 'message_complete', thread_id: t, payload: {} })
      await until(() => ws.userMessages().length >= 2, 'request')
      ws.emit({ type: 'text_delta', thread_id: t, payload: { delta: 'it says 120' } })
      ws.emit({ type: 'message_complete', thread_id: t, payload: {} })
      return t
    })()
    const reply = (await (await first).json()).choices[0].message
    await new Promise((r) => setTimeout(r, 400))
    assert.ok(readFileSync(file, 'utf8').includes('nameSig'), 'the signature reached the disk')

    // The host restarts: a new bridge over a store reloaded from that file.
    await b1.close().catch(() => {})
    FakeSocket.open.length = 0
    const logs2 = []
    const b2 = mk(createSessionStore({ file }), logs2)
    const second = b2.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'user', content: 'and what did it say?' },
      ],
    }, { sessionKey: 'sess-e2e' })
    const ws2 = await until(() => FakeSocket.open[0], 'the rebound socket')
    await until(() => ws2.userMessages().length >= 1, 'the continuation')
    const t2 = ws2.userMessages()[0].thread_id
    ws2.emit({ type: 'text_delta', thread_id: t2, payload: { delta: '120' } })
    ws2.emit({ type: 'message_complete', thread_id: t2, payload: {} })

    assert.ok(await second, 'the request was served')
    assert.equal(t2, tid, 'the reloaded entry resolved to the same thread')
    assert.ok(!logs2.some((l) => l.includes('tool names changed') || l.includes('tool schemas changed')), 'the reload was not read as a tool change')
    assert.ok(!logs2.some((l) => l.includes('priming turn')), 'no new thread was primed')
    assert.ok(!/^user: |^assistant: /m.test(ws2.userMessages()[0].text), 'the transcript was not replayed')
    await b2.close().catch(() => {})
  } finally {
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})

// A resumed client session resends its whole history and keeps its last
// assistant message at the end, so there is no appendable delta at all. The
// session id still identifies the thread; the turn carries only the newest
// user message, never the history the thread already holds.
test('a resent history resumes the thread and sends only the new question', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const first = h.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'count the lines' }],
    }, { sessionKey: 'sess-resend' })
    const tid = await h.serveText(0, 'there are 6 lines')
    const reply = (await (await first).json()).choices[0].message

    const second = h.bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'count the lines\n\n# Environment\nresumed' },
        { role: 'assistant', content: 'there are 6 lines' },
        reply,
        { role: 'user', content: 'so what was the number?' },
        { role: 'assistant', content: 'it was 6' },
      ],
    }, { sessionKey: 'sess-resend' })
    const ws = FakeSocket.open[0]
    await until(() => ws.userMessages().length >= 3, 'the continuation')
    const t2 = ws.userMessages()[2].thread_id
    ws.emit({ type: 'text_delta', thread_id: t2, payload: { delta: '6' } })
    ws.emit({ type: 'message_complete', thread_id: t2, payload: {} })

    assert.ok(await second, 'the request was served')
    assert.equal(t2, tid, 'the same thread continued')
    assert.equal(FakeSocket.open.length, 1, 'no new thread and no priming turn')
    const text = ws.userMessages()[2].text
    assert.ok(text.includes('so what was the number?'), 'the new question was sent')
    assert.ok(!text.includes('count the lines'), 'the history was not resent')
    assert.ok(!/^user: |^assistant: /m.test(text), 'no transcript rendering')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// A client that times out and resends while the previous turn is still
// generating must not get its history replayed: the resend waits for the turn
// to settle and continues on the same thread.
test('a resent request waits for a busy thread instead of replaying it', { timeout: 40_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 't', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
  })
  try {
    const first = bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'read the file' }],
    })
    const ws = await until(() => FakeSocket.open[0], 'socket 0')
    await until(() => ws.userMessages().length >= 1, 'priming')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'load_skill quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'request')
    // The turn is answered, so the thread stays reusable.
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'six lines' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await first).json()).choices[0].message
    // Mark the device busy as an interrupted turn would leave it, then release
    // it shortly after: the resend must wait rather than replay.
    const dev = [...bridge.__devices ?? []][0]
    if (dev) dev.busy = true
    setTimeout(() => { if (dev) dev.busy = false }, 600)

    const second = bridge.handle({
      model: 'smart', stream: false, tools: TOOLS,
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'user', content: 'and the number?' },
      ],
    })
    await until(() => ws.userMessages().length >= 3, 'the continuation', 15_000)
    const t2 = ws.userMessages()[2].thread_id
    ws.emit({ type: 'text_delta', thread_id: t2, payload: { delta: '6' } })
    ws.emit({ type: 'message_complete', thread_id: t2, payload: {} })
    assert.ok(await second, 'the resend was served')
    assert.equal(t2, tid, 'the same thread continued after the wait')
    assert.ok(!logs.some((l) => l.includes('not resuming: device busy')), 'the resend did not replay')
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
