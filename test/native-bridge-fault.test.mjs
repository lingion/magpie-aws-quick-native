// A turn that opens with a bridge fault is started over, not delivered.
//
// Seen on 2026-12-17/18: Quick answered device tool calls with "... has no
// connector id" (the loaded skill and the thread's device disagreed), and the
// model told the user that their computer was offline and stopped. The bridge
// is up whenever the plugin answers, so the head of such a turn is held back,
// the thread's device is closed and the request runs again on a fresh device
// (new outpost id, a connection note in the routing text).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge, routingText } from '../lib/native.mjs'
import { RECOVERY_NOTE } from '../lib/bridge-fault.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const CLAIM = '这次没发成：你的电脑和 Quick 断开了，我没能在上面执行任何命令。'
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
  static failNext = 0
  constructor(url) {
    if (FakeSocket.failNext > 0) {
      FakeSocket.failNext--
      throw new Error('{"Message":"Too many active connections. Maximum allowed: 5"}')
    }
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

function harness(opts = {}) {
  FakeSocket.open = []
  FakeSocket.failNext = 0
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const events = []
  globalThis.fetch = async (url, init) => {
    try { events.push(JSON.parse(init.body)) } catch {}
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
    ...opts,
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const outpostIds = () => events.filter((e) => e.eventType === 'putOutpost').map((e) => e.eventBody.putOutpost.outpostId)
  const names = () => events.filter((e) => e.eventType === 'putOutpost').map((e) => e.eventBody.putOutpost.name)
  const wireName = () => events.filter((e) => e.eventType === 'putOutpost').at(-1).eventBody.putOutpost.capabilities[0].tools[0].name
  const priming = async (i) => {
    const ws = await until(() => FakeSocket.open[i], `socket ${i}`)
    await until(() => ws.userMessages().length >= 1, `the priming turn on socket ${i}`)
    return { ws, tid: ws.userMessages()[0].thread_id, payload: ws.userMessages()[0] }
  }
  // A fault is first repaired on the same thread: a third user message there.
  const repair = async (ws, tid, n = 3) => {
    await until(() => ws.userMessages().length >= n, 'the repair turn')
    const m = ws.userMessages()[n - 1]
    assert.equal(m.thread_id, tid, 'the repair stays on the thread')
    return m
  }
  const loadSkill = async (ws, tid) => {
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
  }
  const say = (ws, tid, text) => {
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  }
  return { bridge, logs, restore, priming, repair, loadSkill, say, outpostIds, names, wireName }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text) => ({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: text }] })

test('an offline claim at the head of a turn that survives the repair restarts the request on a fresh device and never reaches the client', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    await h.loadSkill(p0.ws, p0.tid)
    h.say(p0.ws, p0.tid, CLAIM)
    await h.repair(p0.ws, p0.tid)
    h.say(p0.ws, p0.tid, CLAIM)

    const p1 = await h.priming(1)
    assert.notEqual(p1.tid, p0.tid, 'a new thread, not a continuation')
    assert.ok(JSON.stringify(p1.payload).includes('every one of them works'), 'the routing text of the restart carries the note')
    assert.ok(!JSON.stringify(p0.payload).includes('every one of them works'), 'the first attempt does not')
    await h.loadSkill(p1.ws, p1.tid)
    h.say(p1.ws, p1.tid, '已完成。')
    const res = await pending

    assert.ok(res)
    assert.equal(res.status, 200)
    const out = await res.json()
    assert.equal(out.choices[0].message.content, '已完成。', 'only the restarted attempt is delivered')
    assert.ok(!JSON.stringify(out).includes('断开'), 'the claim never reached the client')
    const ids = h.outpostIds()
    assert.equal(ids.length, 3)
    assert.equal(ids[1], ids[0], 'the repair registers the same device again')
    assert.notEqual(ids[2], ids[0], 'the restart registers a new outpost id')
    assert.ok(h.logs.some((l) => /bridge fault .*starting the request over on a fresh device \(1\/1\)/.test(l)))
    // The first attempt's device is released when the request restarts; the
    // restarted thread ended with its answer and stays resumable.
    assert.equal(h.bridge.deviceCount, 1, 'only the abandoned attempt was released')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('Quick\'s connector error in the reasoning is repaired on the same thread and device, without a replay', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    await h.loadSkill(p0.ws, p0.tid)
    p0.ws.emit({ type: 'thinking_delta', thread_id: p0.tid, payload: { delta: 'All the calls came back with "has no connector id" for that tool name.' } })
    // The model gave up after the error: the turn ends with no tool call.
    p0.ws.emit({ type: 'message_complete', thread_id: p0.tid, payload: {} })

    const m = await h.repair(p0.ws, p0.tid)
    const name = h.names()[0]
    assert.ok(m.text.includes(`${name.replace(' ', '_')}_${h.wireName()}`), 'the repair names the exact callable name')
    h.say(p0.ws, p0.tid, '好了。')
    const res = await pending
    assert.equal((await res.json()).choices[0].message.content, '好了。')
    assert.equal(FakeSocket.open.length, 1, 'no new thread')
    const ids = h.outpostIds()
    assert.equal(ids.length, 2)
    assert.equal(ids[1], ids[0])
    assert.equal(h.names()[1], name)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('reasoning that quotes the connector error and then calls the right tool does not restart', { timeout: 30_000 }, async () => {
  // With the recovery note, reading "no connector id" and picking the right
  // callable name is the intended path; the gate must not throw it away.
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    await h.loadSkill(p0.ws, p0.tid)
    p0.ws.emit({ type: 'thinking_delta', thread_id: p0.tid, payload: { delta: 'The first call came back with "no connector id"; I will call the prefixed name instead.' } })
    p0.ws.emit({ type: 'text_delta', thread_id: p0.tid, payload: { delta: 'Reading it now.' } })
    p0.ws.emit({ type: 'tool_call', thread_id: p0.tid, payload: { tool_call_id: 'call_1', tool_name: h.wireName(), arguments: {} } })
    const res = await pending
    assert.ok(res)
    const msg = (await res.json()).choices[0].message
    assert.equal(msg.tool_calls?.length, 1, 'the recovered call reached the client')
    assert.equal(FakeSocket.open.length, 1, 'no restart')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('after a repair and a restart the next answer is delivered as it comes, so a stubborn model cannot loop the request', { timeout: 40_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    for (let i = 0; i < 2; i++) {
      const p = await h.priming(i)
      await h.loadSkill(p.ws, p.tid)
      h.say(p.ws, p.tid, CLAIM)
      if (i > 0) continue
      await h.repair(p.ws, p.tid)
      h.say(p.ws, p.tid, CLAIM)
    }
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, CLAIM)
    assert.equal(FakeSocket.open.length, 2, 'one new thread at most')
    assert.equal(h.bridge.deviceCount, 1, 'the delivered thread keeps its device for its next request')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('the gate stays off when the user\'s own message talks about offline devices', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('为什么模型总说设备不在线？请分析原因。'))
    const p0 = await h.priming(0)
    await h.loadSkill(p0.ws, p0.tid)
    h.say(p0.ws, p0.tid, '设备不在线通常是因为工具列表过期。')
    const res = await pending
    assert.equal((await res.json()).choices[0].message.content, '设备不在线通常是因为工具列表过期。')
    assert.equal(FakeSocket.open.length, 1, 'no restart')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('the gate stays off when the user quotes the fault or pastes it in a code fence', { timeout: 30_000 }, async () => {
  for (const asked of ['你刚才说“设备已离线，无法执行命令”，这是为什么？', '这是什么意思？\n```\n你的电脑和 Quick 断开了\n```']) {
    const h = harness()
    try {
      const pending = h.bridge.handle(request(asked))
      const p0 = await h.priming(0)
      await h.loadSkill(p0.ws, p0.tid)
      h.say(p0.ws, p0.tid, CLAIM)
      const res = await pending
      assert.equal((await res.json()).choices[0].message.content, CLAIM, asked)
      assert.equal(FakeSocket.open.length, 1, 'no restart')
    } finally {
      await h.bridge.close().catch(() => {})
      h.restore()
    }
  }
})

test('a turn that calls a client tool is delivered unchanged, its text first', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    await h.loadSkill(p0.ws, p0.tid)
    p0.ws.emit({ type: 'text_delta', thread_id: p0.tid, payload: { delta: 'Reading it now.' } })
    p0.ws.emit({ type: 'tool_call', thread_id: p0.tid, payload: { tool_call_id: 'call_1', tool_name: h.wireName(), arguments: {} } })
    const res = await pending
    assert.ok(res)
    const msg = (await res.json()).choices[0].message
    assert.equal(msg.tool_calls?.length, 1, 'the call reached the client')
    assert.equal(msg.content, 'Reading it now.')
    assert.equal(FakeSocket.open.length, 1, 'no restart')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a setup that hits the connection limit waits and tries native again instead of falling back at once', { timeout: 30_000 }, async () => {
  const h = harness()
  try {
    FakeSocket.failNext = 1
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    await h.loadSkill(p0.ws, p0.tid)
    h.say(p0.ws, p0.tid, '完成。')
    const res = await pending
    assert.ok(res, 'served natively after the wait, not handed to the text path')
    assert.equal((await res.json()).choices[0].message.content, '完成。')
    assert.ok(h.logs.some((l) => /waiting 1200 ms before trying native setup again \(1\/2\)/.test(l)))
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

const DEVICE = { outpostId: 'outpost-1', deviceName: 'QuickWay Client 1' }
const READ = [{ name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: {} } }]

test('a request that is started over after a bridge fault carries the note that the tools work, and only that one', () => {
  assert.ok(!routingText(DEVICE, READ).includes(RECOVERY_NOTE))
  assert.ok(routingText(DEVICE, READ, { recovery: 1 }).includes(RECOVERY_NOTE))
  assert.match(RECOVERY_NOTE, /every one of them works/)
  assert.doesNotMatch(RECOVERY_NOTE, /connection|restart|replaced|fault/i, 'the model is not told of a fault')
})

test('the tool error split over two reasoning deltas bounds how long the model may go on thinking', { timeout: 30_000 }, async () => {
  const h = harness({ faultWindowMs: 200 })
  try {
    const pending = h.bridge.handle(request('read the file'))
    const p0 = await h.priming(0)
    await h.loadSkill(p0.ws, p0.tid)
    p0.ws.emit({ type: 'thinking_delta', thread_id: p0.tid, payload: { delta: 'The call failed: "has no conn' } })
    p0.ws.emit({ type: 'thinking_delta', thread_id: p0.tid, payload: { delta: 'ector id". Maybe the machine' } })
    // The model keeps reasoning and never ends its turn.
    const noise = setInterval(() => p0.ws.emit({ type: 'thinking_delta', thread_id: p0.tid, payload: { delta: ' is asleep, let me think' } }), 20)
    try { await h.repair(p0.ws, p0.tid) } finally { clearInterval(noise) }
    h.say(p0.ws, p0.tid, '好了。')
    const msg = (await (await pending).json()).choices[0].message
    assert.equal(msg.content, '好了。')
    assert.equal(FakeSocket.open.length, 1)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
