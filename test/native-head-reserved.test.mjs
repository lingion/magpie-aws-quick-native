// What a native turn's instruction channel carries, read from the frame Quick
// receives. The bridge hands three things to it: the tool routing (device,
// prefix, the device-online guard), the client's instruction file lifted out
// of the conversation, and the client's own system text. Each has to arrive
// once. The routing block states the device facts and is never clipped; the
// lifted block is reserved ahead of the system text; the system text is cut in
// the middle when the frame is full.
//
// The native path used to pass the guard text where the thread id belongs and
// the thread id where the options belong, so the lifted block was found by
// its marker instead of being handed over. Put right by moving the arguments
// alone, the guard and the block both went out twice and the opening of the
// system text was cut to make room. These tests read the frame so that either
// mistake shows.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge, composeSystemText, clientContextBlock } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { setInstructions, frameBytes, UPSTREAM_TEXT_LIMIT, CLIENT_CONTEXT_HEAD, CLIENT_CONTEXT_END } from '../lib/translate.mjs'

const tick = () => new Promise((r) => setTimeout(r, 1))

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

function catalog(n) {
  return Array.from({ length: n }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}_${'x'.repeat(20)}`,
      description: `Tool number ${i}. ${'Reads a file and returns its contents. '.repeat(8)}`,
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Path to the file. '.repeat(6) } }, required: ['path'] },
    },
  }))
}

// The client's own system text, with a marker at each end: a middle cut keeps
// both, a cut that makes room for a second copy of the head loses the first.
function baseSystem(kb) {
  const line = 'You are a coding agent. Read before you write. Run the tests after every change. '
  return `BASE-HEAD ${line.repeat(Math.ceil((kb * 1024) / line.length))} BASE-TAIL`
}

// The instruction file as Claude Code sends it: a reminder block at the head
// of the first user message, which the bridge lifts into the instruction
// channel.
function instructionFile(lines, extra = '') {
  return `<system-reminder>\nContents of /Users/me/project/CLAUDE.md (project instructions, checked into the codebase):\n\n# CLAUDE.md\nFILE-HEAD\n${extra}${'- Use the dedicated tools and say what you ran.\n'.repeat(lines)}FILE-TAIL\n</system-reminder>\n`
}

async function sendTurn(t, { tools, system, file, turnText, cutOff = false }) {
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  FakeSocket.open = []
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = class extends FakeSocket {}
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-head-')), 'threads.json') }),
    identity: 'head-test',
    log: (l) => { logs.push(l) },
  })
  t.after(async () => {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  })
  const req = bridge.handle({
    model: 'smart', stream: false, tools,
    messages: [{ role: 'system', content: system }, { role: 'user', content: `${file}${turnText}` }],
  }, { sessionKey: 'head-session' })
  const end = Date.now() + 20_000
  let request
  // Each turn before the request (the skill load) is answered once: a second
  // answer would arrive inside the request turn and be read as its reply.
  const answered = new Set()
  while (Date.now() < end && !request) {
    for (const ws of FakeSocket.open) {
      for (const m of ws.userMessages()) {
        if (String(m.text || '').includes(turnText)) { request = { ws, m }; break }
        if (answered.has(m)) continue
        answered.add(m)
        ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: '已加载' } })
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
      if (request) break
    }
    if (!request) await tick()
  }
  assert.ok(request, 'the request turn went out')
  // A reply the server stops while the model has only reasoned is asked for
  // again on the same thread: a second frame, built from what the first one
  // remembered.
  let resent
  if (cutOff) {
    request.ws.emit({ type: 'thinking_delta', thread_id: request.m.thread_id, payload: { delta: 'Reading the test files first.' } })
    request.ws.emit({ type: 'error', thread_id: request.m.thread_id, payload: { message: 'Something went wrong' } })
    let settled = false
    while (Date.now() < end && !resent) {
      // The stopped turn's own close: it settles the stop and is not an answer.
      if (!settled && request.ws.frames.some((f) => /stop/.test(f.type))) {
        settled = true
        request.ws.emit({ type: 'message_complete', thread_id: request.m.thread_id, payload: {} })
      }
      resent = request.ws.userMessages().find((m) => String(m.text || '').includes('cut off before finishing'))
      if (!resent) await tick()
    }
    assert.ok(resent, 'the turn was asked for again')
  }
  request.ws.emit({ type: 'text_delta', thread_id: request.m.thread_id, payload: { delta: 'done' } })
  request.ws.emit({ type: 'message_complete', thread_id: request.m.thread_id, payload: {} })
  await req
  return { sent: request.m, prompt: promptOf(request.m), resent, logs }
}

// The line that names the shortened sections quotes the first words of each,
// which here are the marker of the system text: the counts below are of the
// text itself, so that line is set aside.
function promptOf(m) {
  return String(m.custom_prompt || '').replace(/^\[(?:Some|Most) sections of these instructions are shortened[^\n]*\]\n\n/m, '')
}

const times = (text, piece) => text.split(piece).length - 1
const ONLINE = 'The client device named above is connected and working for this request'
const DEVICE = "This session's device"

test('a full frame carries the instruction file, the guard and the device facts once each, and both ends of the system text', { timeout: 60_000 }, async (t) => {
  const { sent, prompt, logs } = await sendTurn(t, {
    tools: catalog(190), system: baseSystem(150), file: instructionFile(300), turnText: '看一下这个仓库的测试用例',
  })

  assert.ok(logs.some((l) => l.includes('clipped')), 'the frame really was full, so the clip ran')
  assert.ok(frameBytes(sent.thread_id, sent) <= UPSTREAM_TEXT_LIMIT, 'the frame is within the limit')
  assert.equal(times(prompt, CLIENT_CONTEXT_HEAD), 1, 'the lifted block opens once')
  assert.equal(times(prompt, CLIENT_CONTEXT_END), 1, 'the lifted block closes once')
  assert.equal(times(prompt, 'FILE-HEAD'), 1, 'the head of the instruction file is there once')
  assert.equal(times(prompt, 'FILE-TAIL'), 1, 'the tail of the instruction file is there once')
  assert.equal(times(prompt, ONLINE), 1, 'the device-online guard is there once')
  assert.equal(times(prompt, DEVICE), 1, 'the session device is named once')
  assert.equal(times(prompt, 'BASE-HEAD'), 1, 'the opening of the system text survives the cut')
  assert.equal(times(prompt, 'BASE-TAIL'), 1, 'the close of the system text survives the cut')
  assert.ok(prompt.indexOf(ONLINE) < prompt.indexOf(CLIENT_CONTEXT_HEAD), 'the routing block comes before the instruction file')
})

test('a frame with room to spare carries each of them once too', { timeout: 60_000 }, async (t) => {
  const { prompt, logs } = await sendTurn(t, {
    tools: catalog(4), system: baseSystem(4), file: instructionFile(40), turnText: '读一下 README',
  })

  assert.ok(!logs.some((l) => l.includes('clipped')), 'nothing was cut')
  assert.equal(times(prompt, CLIENT_CONTEXT_HEAD), 1, 'the lifted block opens once')
  assert.equal(times(prompt, 'FILE-HEAD'), 1, 'the instruction file is there once')
  assert.equal(times(prompt, 'FILE-TAIL'), 1, 'the instruction file is there to its end')
  assert.equal(times(prompt, ONLINE), 1, 'the device-online guard is there once')
  assert.equal(times(prompt, DEVICE), 1, 'the session device is named once')
  assert.equal(times(prompt, 'BASE-HEAD'), 1)
  assert.equal(times(prompt, 'BASE-TAIL'), 1)
})

test('the instruction file is joined to the system text by one blank line', { timeout: 60_000 }, async (t) => {
  const { prompt } = await sendTurn(t, {
    tools: catalog(190), system: baseSystem(150), file: instructionFile(300), turnText: '列出改过的文件',
  })

  const after = prompt.slice(prompt.indexOf(CLIENT_CONTEXT_END) + CLIENT_CONTEXT_END.length)
  assert.equal(JSON.stringify(after.slice(0, 11)), JSON.stringify('\n\nBASE-HEAD'), 'the block was handed over as the head, so its separator is not sent twice')
})

// The line Antigravity opens its own prompt with is reworded on the way out
// (clientNamed). An instruction file that carries the same line alone on a
// line is reworded too, and the head the caller holds is the text from before
// that: compared as it was, it no longer matched the start of the system text
// and was put in front of it a second time.
const SELF_NAME = 'You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.\n'

test('a head that carries the reworded client line is reserved once (setInstructions)', () => {
  const lifted = `FILE-HEAD\n${SELF_NAME}${'- Use the dedicated tools.\n'.repeat(60)}FILE-TAIL`
  const head = clientContextBlock(lifted)
  const system = composeSystemText(baseSystem(150), lifted)
  const payload = { text: '请优化 README', outpostId: 'outpost' }
  const routing = 'R'.repeat(20 * 1024)

  setInstructions(payload, system, routing, 'thread-1', { head })

  const prompt = payload.custom_prompt
  assert.ok(frameBytes('thread-1', payload) <= UPSTREAM_TEXT_LIMIT, 'the frame is within the limit')
  assert.equal(times(prompt, CLIENT_CONTEXT_HEAD), 1, 'the lifted block opens once')
  assert.equal(times(prompt, 'FILE-HEAD'), 1, 'the instruction file is there once')
  assert.equal(times(prompt, 'FILE-TAIL'), 1, 'the instruction file is there to its end')
  assert.equal(times(prompt, 'The user works in Antigravity'), 1, 'the line went out reworded')
  assert.equal(times(prompt, 'You are Antigravity'), 0, 'and not as the client wrote it')
  assert.equal(times(prompt, 'BASE-HEAD'), 1, 'the opening of the system text survives the cut')
})

test('an instruction file that carries the client line reaches Quick once through the bridge', { timeout: 60_000 }, async (t) => {
  const { sent, prompt } = await sendTurn(t, {
    tools: catalog(190), system: baseSystem(150), file: instructionFile(300, SELF_NAME), turnText: '继续上一步',
  })

  assert.ok(frameBytes(sent.thread_id, sent) <= UPSTREAM_TEXT_LIMIT, 'the frame is within the limit')
  assert.equal(times(prompt, CLIENT_CONTEXT_HEAD), 1, 'the lifted block opens once')
  assert.equal(times(prompt, 'FILE-HEAD'), 1, 'the instruction file is there once')
  assert.equal(times(prompt, 'FILE-TAIL'), 1, 'the instruction file is there to its end')
  assert.equal(times(prompt, 'The user works in Antigravity'), 1, 'the line went out reworded')
  assert.equal(times(prompt, 'BASE-HEAD'), 1, 'the opening of the system text survives the cut')
})

test('the frame that asks again after a cut-off reply carries each of them once as well', { timeout: 60_000 }, async (t) => {
  const { sent, resent } = await sendTurn(t, {
    tools: catalog(190), system: baseSystem(150), file: instructionFile(300), turnText: '把失败的用例修好', cutOff: true,
  })

  const prompt = promptOf(resent)
  assert.equal(resent.thread_id, sent.thread_id, 'it goes out on the same thread')
  // The head this frame is built from is the one the first frame remembered.
  const after = prompt.slice(prompt.indexOf(CLIENT_CONTEXT_END) + CLIENT_CONTEXT_END.length)
  assert.equal(JSON.stringify(after.slice(0, 11)), JSON.stringify('\n\nBASE-HEAD'), 'the remembered head is the lifted block, so its separator is not sent twice')
  assert.ok(frameBytes(resent.thread_id, resent) <= UPSTREAM_TEXT_LIMIT, 'the frame is within the limit')
  assert.equal(times(prompt, CLIENT_CONTEXT_HEAD), 1, 'the lifted block opens once')
  assert.equal(times(prompt, 'FILE-HEAD'), 1, 'the instruction file is there once')
  assert.equal(times(prompt, 'FILE-TAIL'), 1, 'the instruction file is there to its end')
  assert.equal(times(prompt, ONLINE), 1, 'the device-online guard is there once')
  assert.equal(times(prompt, DEVICE), 1, 'the session device is named once')
  assert.equal(times(prompt, 'BASE-HEAD'), 1, 'the opening of the system text survives the cut')
  assert.equal(times(prompt, 'BASE-TAIL'), 1, 'the close of the system text survives the cut')
})
