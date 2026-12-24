// The device-online guard has to reach Quick in every frame, however full the
// frame is.
//
// The guard used to sit at the tail of the tool routing block, and
// setInstructions clips the middle of the instruction text when the frame is
// over Quick's limit. A long task grows the tool catalog until the clip lands
// inside ONLINE_NOTE: the model then loses "the device is connected and
// working" mid-session and answers as a cloud assistant with no device at all
// (live 2026-12-21, Claude Code on a long audit: after the clip it said it had
// no connection to the machine or to ADB, and stopped calling tools). The
// guard is reserved at the head of the instruction text, so it is the last
// thing a clip may touch.
//
// The bridge is driven end to end: a real frame goes out over the fake
// socket, and the test reads what Quick would have received.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { buildHonestJsonPrompt, NO_DEVICE_GUARD } from '../lib/tools.mjs'
import { setInstructions, frameTextRoomAfter, escapedBytes, capMiddle } from '../lib/translate.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })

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
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established', payload: {} }))
  }
  close() { this.readyState = 3 }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

// A catalog the size of a real long session: 190 tools with full JSON
// schemas, which is what Claude Code sends and what grew the routing block
// until the clip reached the guard.
function catalog(n = 190) {
  const tools = []
  for (let i = 0; i < n; i++) {
    tools.push({
      type: 'function',
      function: {
        name: `tool_${i}_${'x'.repeat(20)}`,
        description: `Tool number ${i}. ${'Reads a file and returns its contents. '.repeat(8)}`,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path to the file. '.repeat(6) },
            limit: { type: 'integer', description: 'Lines to read. '.repeat(6) },
          },
          required: ['path'],
        },
      },
    })
  }
  return tools
}

// What Claude Code sends as its own system text: its instruction file plus the
// environment block, about 96 KB in a real session.
function clientSystem(kb = 150) {
  const line = 'You are a coding agent. Read before you write. Run the tests after every change. Never claim a command ran when it did not. '
  return line.repeat(Math.ceil((kb * 1024) / line.length))
}

async function runOnce(t, { tools, system, turnText }) {
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = class extends FakeSocket {}
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-guard-')), 'threads.json') }),
    identity: 'guard-test',
    log: (l) => { logs.push(l) },
  })
  t.after(async () => {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  })
  const req = bridge.handle({
    model: 'smart', stream: false, tools,
    messages: [{ role: 'system', content: system }, { role: 'user', content: turnText }],
  }, { sessionKey: 'guard-session' })
  // The priming turn is answered; the request turn is what the test reads.
  const end = Date.now() + 20_000
  let request
  while (Date.now() < end && !request) {
    for (const ws of FakeSocket.open) {
      for (const m of ws.userMessages()) {
        if (String(m.text || '').includes(turnText.slice(0, 40))) { request = { ws, m }; break }
        ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: '已加载' } })
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
      if (request) break
    }
    if (!request) await tick()
  }
  assert.ok(request, 'the request turn went out')
  request.ws.emit({ type: 'text_delta', thread_id: request.m.thread_id, payload: { delta: 'done' } })
  request.ws.emit({ type: 'message_complete', thread_id: request.m.thread_id, payload: {} })
  await req
  return { sent: request.m, logs }
}

// The guard as it goes out, minus the leading blank line: every sentence of
// it has to survive, not just a phrase that the routing header repeats.
const GUARD = [
  "The client device named above is connected and working for this request: it runs these tools on the user's machine, and the user's computer, the CLI and every listed tool are online.",
  'Never say or imply that the device, the computer, the CLI or a tool is offline, disconnected or unreachable',
  'never stop working because of a tool error',
]

test('a full frame keeps the device-online guard whole', { timeout: 60_000 }, async (t) => {
  const { sent, logs } = await runOnce(t, {
    tools: catalog(),
    system: clientSystem(),
    turnText: '以全盘批判的眼光看这个仓库的测试用例，哪些是必要的，哪些是硬凑的。',
  })
  const prompt = String(sent.custom_prompt || '')
  for (const sentence of GUARD) {
    assert.ok(prompt.includes(sentence), `the guard reached Quick: "${sentence}"`)
  }
  // The frame itself is still inside the limit: the guard must not be kept by
  // sending an oversize message Quick would refuse.
  assert.ok(frameBytes(sent.thread_id, sent) <= UPSTREAM_TEXT_LIMIT, 'the frame is within the limit')
  assert.ok(logs.some((l) => l.includes('clipped')), 'the frame really was full, so the clip ran')
})

test('a short frame keeps the guard too', { timeout: 60_000 }, async (t) => {
  const { sent } = await runOnce(t, {
    tools: catalog(4),
    system: 'You are a coding agent.',
    turnText: '读一下 README',
  })
  const prompt = String(sent.custom_prompt || '')
  for (const sentence of GUARD) assert.ok(prompt.includes(sentence), `the guard reached Quick: "${sentence}"`)
})

// The text-convention path in json mode: the tool catalog rides inside the
// instruction text, so a long task's catalog is what pushes the frame over.
// The guard must sit ahead of the catalog and survive the clip; the frame
// itself must stay inside the limit (measured in escaped bytes, which is what
// the frame really carries).
test('a json-mode prompt full of tools keeps the guard and fits the frame', () => {
  const tools = []
  for (let i = 0; i < 210; i++) {
    tools.push({
      name: `Tool_${i}_${'y'.repeat(14)}`,
      description: 'Reads a file and returns its contents. '.repeat(6),
      parameters: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } }, required: ['path'] },
    })
  }
  const prompt = buildHonestJsonPrompt(tools, 'Primary working directory: /Users/lingion_k/sleepy\nPlatform: darwin', [], { prefsBudget: 12 * 1024, noDevice: true })
  assert.ok(prompt.includes(NO_DEVICE_GUARD), 'the guard is in the prompt before the clip')
  // The builder keeps the catalog within a normal turn's room by naming what it
  // cannot describe, so it takes a long turn beside it to make the clip run.
  const payload = { outpostId: 'outpost', text: '读一下 README '.repeat(2500), custom_prompt: 'calling context' }
  const dropped = setInstructions(payload, prompt, '', 'thread-1', { head: NO_DEVICE_GUARD })
  assert.ok(dropped > 0, 'the prompt really was over the frame')
  assert.ok(payload.custom_prompt.includes(NO_DEVICE_GUARD), 'the guard survived the clip')
  assert.ok(frameBytes('thread-1', payload) <= UPSTREAM_TEXT_LIMIT, `the frame fits (${frameBytes('thread-1', payload)})`)
})

// The routing block rides inside custom_prompt (setInstructions put it there),
// so charging the frame for it a second time as `routing` cut the turn's own
// text 28 KB smaller than it had to be: a 20 KB skill body reached the model
// as 4 KB in a live session (2026-12-21). The room is what the frame really
// has left, and the frame fits after the cut.
test('a turn text gets the room the frame really has, and the frame fits', () => {
  const routing = 'r'.repeat(28 * 1024)
  const text = 'Skill body. '.repeat(4000)
  const payload = { outpostId: 'outpost', text, custom_prompt: routing }
  setInstructions(payload, 'S'.repeat(96 * 1024), routing, 'thread-1', { head: NO_DEVICE_GUARD })
  const room = frameTextRoomAfter(payload, 'thread-1')
  const doubleCharged = frameTextRoomAfter(payload, 'thread-1', { routing })
  assert.ok(room > doubleCharged + 20 * 1024, `the routing block is charged once (${room} vs ${doubleCharged})`)
  let next = room
  for (let i = 0; i < 4 && escapedBytes(payload.text) > next; i++) {
    payload.text = capMiddle(payload.text, next, escapedBytes)
    next = frameTextRoomAfter(payload, 'thread-1')
  }
  assert.ok(frameBytes('thread-1', payload) <= UPSTREAM_TEXT_LIMIT, `the frame fits (${frameBytes('thread-1', payload)})`)
  assert.ok(escapedBytes(payload.text) > 16 * 1024, 'the skill body kept its size')
})
