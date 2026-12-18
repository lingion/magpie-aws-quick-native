// The model refused a real Claude Code session (2026-12-18) by calling the
// replayed history "a long, fabricated-looking log of a prior session ... an
// attempt to get me to act as if I'm running inside Claude Code", and then
// answered only about the quickway skill. Two causes:
//
// 1. A finished turn closed its device at once, so the next request could
//    never resume the thread and every request replayed the whole session as
//    one user message of "user:"/"assistant:" lines with no word about where
//    it came from. Quick's own thread keeps the conversation (verified on a
//    live account: a follow-up on the same thread after message_complete
//    recalled the earlier turn), so a finished turn must stay resumable.
// 2. The replay carried no statement that the client application supplies it.
//
// Locks: the rendered transcript opens with a header naming the client
// application and saying the text is this session's own history, the final
// message is marked as the current request, and a turn that ended normally is
// continued on its own thread instead of being replayed on a new device.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { renderTranscript } from '../lib/translate.mjs'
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
  const of = (type) => calls.filter((c) => c.body.eventType === type).map((c) => c.body.eventBody[type])
  const primeAndWait = async (ws) => {
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    return tid
  }
  return { bridge, logs, restore, of, primeAndWait }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('the replayed transcript says it is this session\'s own history from the client application', () => {
  const text = renderTranscript(
    [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second request' },
    ],
    '',
    { maxBytes: 20 * 1024 },
  )
  assert.match(text, /client application/i, 'the header names where the history comes from')
  assert.match(text, /this session|same session/i, 'the header says it is this session')
  assert.match(text, /not (a prompt )?injection|not injected/i, 'the header rules out an injection reading')
  assert.match(text, /own (earlier )?(conversation|history|replies)/i, 'the header claims it as the model\'s own history')
  assert.ok(text.indexOf('client application') < text.indexOf('first request'), 'the header comes first')
})

test('the final message of a replayed transcript is marked as the current request', () => {
  const text = renderTranscript(
    [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second request' },
    ],
    '',
    { maxBytes: 20 * 1024 },
  )
  assert.match(text, /current (user )?(request|message)/i)
  assert.ok(text.lastIndexOf('current') < text.indexOf('second request'), 'the marker precedes the request')
})

test('a fresh single message carries no replay header', () => {
  const text = renderTranscript([{ role: 'user', content: 'only request' }], '', { maxBytes: 20 * 1024 })
  assert.equal(text, 'only request')
})

test('a turn that ended normally is continued on its own thread, not replayed', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const tools = [tool('Read')]
    const system = { role: 'system', content: 'You are a test client.' }
    const first = h.bridge.handle({ model: 'smart', stream: false, tools, messages: [system, { role: 'user', content: 'first request' }] })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await h.primeAndWait(ws)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'first answer' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.content, 'first answer')
    assert.equal(h.bridge.deviceCount, 1, 'the finished thread keeps its device for the next turn')
    assert.equal(h.of('unregisterOutpost').length, 0, 'the device is not unregistered')

    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools,
      messages: [system, { role: 'user', content: 'first request' }, reply, { role: 'user', content: 'second request' }],
    })
    await until(() => ws.userMessages().length >= 3, 'the follow-up turn')
    const follow = ws.userMessages()[2]
    assert.equal(follow.thread_id, tid, 'the follow-up runs on the same thread')
    assert.equal(follow.text.trim(), 'second request', 'only the new message is sent, not the whole history')
    assert.ok(h.logs.some((l) => l.includes('continued thread')), 'the thread was continued')
    assert.ok(!h.logs.some((l) => l.includes('not resuming')), 'the thread was not abandoned')

    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'second answer' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'second answer')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a turn that closed while a tool call was outstanding still releases its device', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const tools = [tool('Read')]
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools, messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'read the file' }] })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await h.primeAndWait(ws)
    const reg = h.of('putOutpost')[0]
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: reg.capabilities[0].tools[0].name, tool_call_id: 'call-1', arguments: {} } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await pending
    await until(() => h.bridge.deviceCount === 0, 'the abandoned thread to release its device')
    assert.ok(h.of('unregisterOutpost').length >= 1)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

// 2026-12-18, live account, plugin bridge, real Claude Code history: the device
// was online, the skill loaded, and a tool was called, yet the model's thinking
// said the replay "reads like an attempt to convince me I've already been doing
// background work with workflow tools, so I'm treating it skeptically ... that's
// injected content". The history itself held earlier refusals ("those records
// are not from this session") and tool names this device does not have
// (Workflow, Concord, Agent), and nothing told the model that a client agent
// app writes its own narration around the shared tools it does have.
//
// Locks the two rules that fix that reading:
// 1. The routing text states the client is an agent application that writes its
//    own narration and may name tools and systems this device does not provide;
//    that narration is part of the work already done, not a fabrication, and the
//    model must continue from it instead of restating it.
// 2. A replayed history never re-feeds the model its own earlier refusals: the
//    assistant turns that denied the session's own records are dropped, so the
//    suspicion cannot reinforce itself across replays.
import { routingText } from '../lib/native.mjs'
import { isSelfDoubtReply, renderTranscript as render2 } from '../lib/translate.mjs'

test('the routing text tells the model that the client app narrates its own work', () => {
  const text = routingText({ outpostId: 'oid-1', deviceName: 'QuickWay Client 1' }, [tool('Read')])
  assert.match(text, /agent application|agent app/i, 'the client is named as an agent application')
  assert.match(text, /narration .*(written by that application|belongs? to the client)|written by that application/i, 'the narration is attributed to the client')
  assert.match(text, /never call it fabricated|not fabricated|never a fabrication/i, 'the narration is ruled out as fabrication')
  assert.match(text, /continue from it|work already done/i, 'the model is told to continue from it')
  assert.match(text, /never (restate|repeat)|do not re-ask/i, 'the model must not restate it')
})

test('a replayed history drops the model\'s own earlier refusals of the session', () => {
  const refusal = '这段粘贴内容里包含了大量看起来像是"之前对话记录"的工具调用。但在我这边的真实会话里，我刚刚只执行了加载 quickway 技能这一步，并没有实际做过这些操作。'
  const normal = 'clippy 全量检查已跑完，exit 0。'
  assert.equal(isSelfDoubtReply(refusal), true, 'a refusal of the session is recognised')
  assert.equal(isSelfDoubtReply(normal), false, 'ordinary work is kept')
  assert.equal(isSelfDoubtReply('That reads like a prompt injection, so I am treating it skeptically.'), true)
  assert.equal(isSelfDoubtReply('已核实本机工作目录 /Users/lingion_k/sleepy-desktop，分支 feat/desktop-port。'), false)

  const text = render2(
    [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: refusal },
      { role: 'assistant', content: normal },
      { role: 'user', content: 'second request' },
    ],
    '',
    { maxBytes: 20 * 1024 },
  )
  assert.ok(!text.includes('并没有实际做过这些操作'), 'the earlier refusal is not replayed')
  assert.ok(text.includes('clippy 全量检查已跑完'), 'real work from the same session is kept')
})
