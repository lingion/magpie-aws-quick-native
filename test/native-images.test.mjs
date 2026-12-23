// Pictures reach the model on the native channel.
//
// Live 2026-12-23: a request with a picture was sent to the text channel, where
// the model has no device; it then took the command format for a jailbreak.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { buildHonestJsonPrompt, normalizeTools, NO_DEVICE_GUARD } from '../lib/tools.mjs'

const PNG = 'iVBORw0KGgo='
const exec = { type: 'function', function: { name: 'exec_command', description: 'run', parameters: { type: 'object', properties: {} } } }
const picture = (data = PNG) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } })
const ask = (h, messages, more = {}) => h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages, ...more }, { sessionKey: 'pics' })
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

function nativeHarness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  // Asked at each call, so that a test can answer uploads its own way.
  const net = { fetch: async () => ({ status: 200 }) }
  globalThis.fetch = (...a) => net.fetch(...a)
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
  return { bridge, logs, net, restore, priming, loadSkill }
}

const reply = (ws, tid, text) => {
  if (text) ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}
const content = async (res) => (await res.json()).choices[0].message.content

const bodyOf = (m) => m.payload ?? m
const run = (name, fn) => test(name, { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try { await fn(h) } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

run('a picture in the first question goes out with the question, not with the skill turn', async (h) => {
  const pending = ask(h, [{ role: 'user', content: [{ type: 'text', text: '图里是什么' }, picture()] }])
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  const [prime, turn] = ws.userMessages().map(bodyOf)
  assert.equal(prime.attachments, undefined)
  assert.equal(turn.attachments.length, 1)
  assert.ok(JSON.stringify(turn.attachments).includes(PNG))
  reply(ws, tid, '一张图')
  assert.equal((await pending).status, 200)
  assert.ok(h.logs.some((l) => /1 image\(s\) attached/.test(l)))
})

run('a picture in a follow-up is attached to the follow-up', async (h) => {
  const first = [{ role: 'user', content: '你好' }]
  const pending = ask(h, first)
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  reply(ws, tid, '你好')
  await pending
  const next = ask(h, [...first, { role: 'assistant', content: '你好' }, { role: 'user', content: [{ type: 'text', text: '看图' }, picture()] }])
  await until(() => ws.userMessages().length >= 3, 'the follow-up')
  const turn = ws.userMessages()[2]
  assert.equal(turn.thread_id, tid)
  assert.equal(bodyOf(turn).attachments.length, 1)
  reply(ws, tid, '看到了')
  assert.equal((await next).status, 200)
})

run('a picture that cannot be delivered is named in the message and in the log', async (h) => {
  h.net.fetch = async (url) => (!/upload/.test(String(url)) ? { status: 200 } : { ok: false, status: 500, text: async () => 'no', json: async () => ({}) })
  const pending = ask(h, [{ role: 'user', content: [{ type: 'text', text: '大图' }, picture('A'.repeat(200_000))] }])
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  const turn = bodyOf(ws.userMessages()[1])
  assert.equal(turn.attachments, undefined)
  assert.match(turn.text, /1 image\(s\) could not be delivered/)
  assert.ok(h.logs.some((l) => /image upload failed/.test(l)))
  reply(ws, tid, '没收到图')
  assert.equal((await pending).status, 200)
})

run('unanswered pictures before the newest question go to a new thread with it', async (h) => {
  const pending = ask(h, [{ role: 'user', content: [{ type: 'text', text: '看图' }, picture()] }, { role: 'user', content: '里面是什么' }])
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  assert.equal(bodyOf(ws.userMessages()[1]).attachments?.length, 1)
  reply(ws, tid, '一张图')
  assert.equal((await pending).status, 200)
})

run('pictures over the limit are counted one by one', async (h) => {
  const pending = ask(h, [
    { role: 'user', content: [{ type: 'text', text: '照这四张做' }, picture(), picture(), picture(), picture()] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'exec_command', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: '截图' }, picture()] },
  ])
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  const turn = bodyOf(ws.userMessages()[1])
  assert.equal(turn.attachments.length, 4, 'the screenshot and three of the four')
  assert.match(turn.text, /1 image\(s\) could not be delivered/)
  reply(ws, tid, '好')
  assert.equal((await pending).status, 200)
})

run('a missing picture is named before a long result, where nothing is cut', async (h) => {
  const first = [{ role: 'user', content: '截图' }]
  const pending = ask(h, first)
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  const wire = /[\w-]*quickway[\w-]*exec_command/i.exec(JSON.stringify(ws.userMessages()))?.[0] ?? 'exec_command'
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'q1', tool_name: wire, arguments: {} } })
  const call = await Promise.race([pending.then((r) => r.json()), new Promise((r) => setTimeout(() => r(null), 3000))])
  const message = call?.choices[0].message
  assert.ok(message?.tool_calls?.length, 'the call reached the client')
  const next = ask(h, [...first, message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: [{ type: 'text', text: 'x'.repeat(60_000) }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }])
  const sent = await until(() => ws.frames.find((f) => f.type === 'tool_result'), 'the result')
  assert.match(sent.payload.result.content[0].text.slice(0, 200), /1 image\(s\) could not be delivered/)
  reply(ws, tid, '好')
  assert.equal((await next).status, 200)
})

run('a slow upload holds up no other conversation, and ends', async (h) => {
  process.env.NATIVE_UPLOAD_MS = '1500'
  try {
    h.net.fetch = (url, { signal } = {}) => (/upload-attachment/.test(String(url))
      ? new Promise((_, no) => signal?.addEventListener('abort', () => no(signal.reason), { once: true }))
      : Promise.resolve({ status: 200 }))
    const slow = ask(h, [{ role: 'user', content: [{ type: 'text', text: '大图' }, picture('A'.repeat(200_000))] }])
    const a = await h.priming(0)
    a.ws.emit({ type: 'thinking_delta', thread_id: a.tid, payload: { delta: 'calling load_skill for quickway' } })
    a.ws.emit({ type: 'message_complete', thread_id: a.tid, payload: {} })
    const other = h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages: [{ role: 'user', content: '另一个' }] }, { sessionKey: 'other' })
    const b = await h.priming(1)
    assert.equal(a.ws.userMessages().length, 1, 'the other one started while the upload was still running')
    await h.loadSkill(b.ws, b.tid)
    reply(b.ws, b.tid, '好')
    assert.equal((await other).status, 200)
    await until(() => a.ws.userMessages().length >= 2, 'the question without its picture')
    assert.match(bodyOf(a.ws.userMessages()[1]).text, /1 image\(s\) could not be delivered/)
    reply(a.ws, a.tid, '没收到图')
    assert.equal((await slow).status, 200)
  } finally { delete process.env.NATIVE_UPLOAD_MS }
})

run('a request that leaves the native channel says why in the log', async (h) => {
  assert.equal(await ask(h, [{ role: 'user', content: 'x' }], { tool_choice: 'none' }), null)
  assert.ok(h.logs.some((l) => /left to the text path: the client allows no tool call/.test(l)))
})

test('the text channel describes the setup and forbids no answer', () => {
  const text = buildHonestJsonPrompt(normalizeTools([exec]), 'You are Codex.', [{ role: 'user', content: 'x' }], { noDevice: true })
  assert.ok(text.includes(NO_DEVICE_GUARD))
  assert.match(text, /need_tool/)
  assert.match(text, /exec_command/)
  assert.ok(!/persona|do not refuse|never (tell|answer|ask)|do not point it out|local CLI|helper command/i.test(text), text)
})
