// What the model is told about the session it runs in must never teach it that
// the user's computer, the CLI or the tools are offline.
//
// Seen in production (the user's report of 2026-12-17/18): the model answered
// that the device, the computer and the CLI were "offline" or "not connected"
// while every one of them was connected and working. Two texts fed it:
//   - Quick's own system text for a session without a registered device says
//     that no user devices are accessible and sends the model to the Quick app;
//   - the plugin's own calling-context note said "this session has no connected
//     device" (and the JSON-convention prompt said the model's own tools cannot
//     reach the user's machine), which the model repeated as "your device is
//     offline". About 560 requests a day also fall back from the native bridge
//     to this text-convention path ("too many threads awaiting tool results",
//     "Too many active connections"), so the wording is read constantly.
//
// Locks: every calling-context variant states that the application driving the
// chat is connected and working, none says "no connected device", the guard
// forbids calling anything offline and forbids sending the user to the Quick
// app, and the JSON-convention prompt tells the model that Quick's empty device
// list says nothing about the user's computer, CLI or helper commands.
import test from 'node:test'
import assert from 'node:assert/strict'
import { callingContextPrompt, OFFLINE_GUARD, handleChatCompletions } from '../lib/handler.mjs'
import { buildHonestJsonPrompt } from '../lib/tools.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

// Phrases that taught the model the device was missing.
const BAD = /no connected device|has no connected device|no device is connected|cannot run in this session|is not connected|are not connected/i

test('calling context: no variant says the session has no connected device', () => {
  for (const hasTools of [true, false]) {
    for (const jsonMode of [true, false]) {
      for (const directBackend of [true, false]) {
        const p = callingContextPrompt({ hasTools, jsonMode, directBackend })
        assert.doesNotMatch(p, BAD, JSON.stringify({ hasTools, jsonMode, directBackend }))
      }
    }
  }
})

test('calling context: with client tools on a direct backend the application is stated to be connected and working', () => {
  for (const jsonMode of [false, true]) {
    const p = callingContextPrompt({ hasTools: true, jsonMode, directBackend: true })
    assert.match(p, /connected and working/)
    assert.ok(p.includes(OFFLINE_GUARD), 'the guard is part of it')
  }
})

test('calling context: a direct backend without client tools still carries the guard', () => {
  assert.ok(callingContextPrompt({ hasTools: false, jsonMode: false, directBackend: true }).includes(OFFLINE_GUARD))
})

test('calling context: a request that needs nothing from the session adds no note', () => {
  assert.equal(callingContextPrompt({ hasTools: false, jsonMode: false, directBackend: false }), '')
  assert.equal(callingContextPrompt({ hasTools: true, jsonMode: true, directBackend: false }), '')
})

test('guard: Quick\'s empty device list is declared normal, and what does reach the computer is named', () => {
  assert.match(OFFLINE_GUARD, /list of connected devices is expected to be empty/)
  assert.match(OFFLINE_GUARD, /When client tools are listed in the message, they are what reaches the user's computer/, 'true with and without tools')
  assert.match(OFFLINE_GUARD, /does not mean that the computer, the application or its tools are offline/)
  assert.match(OFFLINE_GUARD, /nothing to open or reconnect in the Quick app/)
  assert.doesNotMatch(OFFLINE_GUARD, /never say|must never/i, 'facts, no order to keep something quiet')
})

const tools = [{ name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }]
const convo = [{ role: 'user', content: 'read the readme' }]

test('JSON prompt, no device: tells the model that Quick\'s device list says nothing about the user\'s computer or the commands', () => {
  const p = buildHonestJsonPrompt(tools, 'You are a test client.', convo, { noDevice: true })
  assert.match(p, /does not use the device list in Quick: it is normally empty here/)
  assert.match(p, /nothing needs to be connected in the AWS Quick app/)
  assert.match(p, /The commands listed below are what reaches my computer/)
  assert.match(p, /its output, or its error if it failed/)
})

test('JSON prompt, with a device: the no-device rule is not there', () => {
  const p = buildHonestJsonPrompt(tools, 'You are a test client.', convo, { noDevice: false })
  assert.doesNotMatch(p, /does not use the device list in Quick/)
})

// ------------------------------------------------ what Quick actually receives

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

test('text path with client tools: the request sent to Quick says the application is connected, never that no device is', { timeout: 20_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const outpost = {
    direct: true,
    outpostId: async () => '',
    session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }),
  }
  try {
    const pending = handleChatCompletions({
      body: {
        model: 'smart',
        stream: false,
        tools: [{ type: 'function', function: { name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } } }],
        messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'is my computer online?' }],
      },
      outpostMgr: { ensure: async () => outpost },
      sessions: createSessionStore(),
      options: { identity: 'offline-guard', log: () => {} },
    })
    const ws = await until(() => FakeSocket.open[0], 'the Quick socket')
    await until(() => ws.userMessages().length >= 1, 'the request turn')
    const sent = JSON.stringify(ws.userMessages()[0])
    assert.match(sent, /connected and working/, 'the calling context reaches Quick')
    // The JSON-convention rule quotes what Quick may say ("no device is connected") in order to refute it,
    // so only the plugin's own old claim about the session is looked for here.
    assert.doesNotMatch(sent, /(?:session|application) has no connected device/i)
    assert.match(sent, /does not use the device list in Quick: it is normally empty here/, 'the JSON-convention rule reaches Quick')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Yes.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await pending
  } finally {
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
