// One window, one device: the device a session registers keeps its name and id
// for as long as the session lives, and every device call that reaches the
// session's socket runs on it, whatever device the model named.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { createAskMemo, prepareAsk } from '../lib/ask.mjs'
import { bindingKey, callPrefix, deviceNameOf, deviceTag } from '../lib/device-binding.mjs'

const SID = '0199c1de-7a41-7c3e-9d55-1f2e3dabcdef'
async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 2))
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
  users() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
  results() { return this.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload) }
}

const realFetch = globalThis.fetch
const realSocket = globalThis.WebSocket
let events = []
test.beforeEach(() => {
  events = []
  FakeSocket.open = []
  globalThis.WebSocket = FakeSocket
  globalThis.fetch = async (url, init) => { try { events.push(JSON.parse(init.body)) } catch {} return { status: 200 } }
})
test.after(() => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket })
const puts = () => events.filter((e) => e.eventType === 'putOutpost').map((e) => e.eventBody.putOutpost)
const gone = () => events.filter((e) => e.eventType === 'unregisterOutpost').map((e) => e.eventBody.unregisterOutpost.outpostId)
const wire = (re = /./) => puts().at(-1).capabilities[0].tools.find((t) => re.test(t.name)).name

const newDir = () => mkdtempSync(path.join(tmpdir(), 'bound-device-'))
function make({ slotDir = newDir(), sessions = createSessionStore() } = {}) {
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 't', ws_host: 'ws.example', actor_arn: '' }) },
    sessions, identity: 'test', deviceId: 'this-machine', slotDir,
    log: (l) => logs.push(l),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  return { bridge, logs, slotDir }
}
const TOOLS = ['Read', 'mcp__files__write_file'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }))
const body = (messages) => ({ model: 'smart', stream: false, tools: TOOLS, messages })
const say = (ws, text) => {
  const tid = ws.users()[0].thread_id
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}
const call = (ws, name, id = 'c1', args = {}) => ws.emit({ type: 'tool_call', thread_id: ws.users()[0].thread_id, payload: { tool_call_id: id, tool_name: name, arguments: args } })
/** A new thread up to its request turn. */
async function start(h, text, sessionKey) {
  const i = FakeSocket.open.length
  const pending = h.bridge.handle(body([{ role: 'user', content: text }]), sessionKey ? { sessionKey } : {})
  const ws = await until(() => FakeSocket.open[i], 'a socket')
  await until(() => ws.users().length >= 1, 'the priming turn')
  ws.emit({ type: 'thinking_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'calling load_skill for quickway' } })
  ws.emit({ type: 'message_complete', thread_id: ws.users()[0].thread_id, payload: {} })
  await until(() => ws.users().length >= 2, 'the request turn')
  return { ws, pending }
}
const message = async (pending) => (await (await pending).json()).choices[0].message
const settle = () => new Promise((r) => setTimeout(r, 30))

test('the name of a device is the tail of its session id', () => {
  assert.equal(deviceNameOf(bindingKey('ABCDEF', 't')), 'QuickWay ABCDEF')
  assert.equal(deviceNameOf(bindingKey(SID, 't')), 'QuickWay ABCDEF')
  assert.equal(callPrefix('QuickWay ABCDEF'), 'QuickWay_ABCDEF_')
  assert.equal(callPrefix('Some other device'), '')
  // Ids that are words are told apart by a hash of the whole id.
  assert.notEqual(deviceTag('s:project-alpha-main'), deviceTag('s:project-beta-main'))
  const sub = [deviceTag(`s:${SID}#one`), deviceTag(`s:${SID}#two`)]
  assert.ok(sub.every((t) => /^CDEF[0-9A-F]{4}$/.test(t)), sub.join())
  assert.notEqual(sub[0], sub[1])
})

test('every callable name fits in the 64 characters Quick keeps the device name for', async () => {
  const h = make()
  const { ws, pending } = await start(h, 'hi', `${SID}#agent`)
  say(ws, 'done')
  await pending
  for (const t of puts()[0].capabilities[0].tools) assert.ok(`QuickWay_XXXXXXXX_${t.name}`.length <= 64, t.name)
  await h.bridge.close()
})

test('main conversation and subagents each have a device of their own, side by side', async () => {
  const h = make()
  const main = await start(h, 'main', SID)
  const one = await start(h, 'one', `${SID}#one`)
  const two = await start(h, 'two', `${SID}#two`)
  assert.equal(h.bridge.deviceCount, 3)
  assert.equal(new Set(puts().map((p) => p.outpostId)).size, 3)
  assert.equal(new Set(puts().map((p) => p.name)).size, 3)
  assert.equal(puts()[0].name, 'QuickWay ABCDEF')
  for (const r of [main, one, two]) { say(r.ws, 'done'); await r.pending }
  await h.bridge.close()
})

test('a session gets the same device back after its host restarted, and after a new thread', async () => {
  const slotDir = newDir()
  for (let i = 0; i < 2; i++) {
    const h = make({ slotDir })
    const other = await start(h, 'somebody else first', `other-session-${i}`)
    const { ws, pending } = await start(h, 'hi', SID)
    say(ws, 'done')
    say(other.ws, 'done')
    await Promise.all([pending, other.pending])
    // A compacted conversation starts a thread of its own under the same id.
    const next = await start(h, 'a history nobody has seen', SID)
    say(next.ws, 'done')
    await next.pending
    await h.bridge.close()
  }
  const mine = puts().filter((p) => p.name === 'QuickWay ABCDEF')
  assert.equal(mine.length, 4)
  assert.equal(new Set(mine.map((p) => p.outpostId)).size, 1)
})

test('two threads of one session do not take each other for their own', async () => {
  const h = make()
  const a = await start(h, 'first', SID)
  say(a.ws, 'one')
  const reply = await message(a.pending)
  const b = await start(h, 'second', SID)
  say(b.ws, 'two')
  await b.pending
  await settle()
  const i = FakeSocket.open.length
  const pending = h.bridge.handle(body([{ role: 'user', content: 'first' }, reply, { role: 'user', content: 'go on' }]), { sessionKey: SID })
  const ws = await until(() => FakeSocket.open[i], 'the rebound socket')
  await until(() => ws.users().length, 'the follow-up')
  assert.equal(ws.users()[0].thread_id, a.ws.users()[0].thread_id)
  assert.match(ws.users()[0].text, /go on/, 'the name did not change, so nothing is loaded again')
  say(ws, 'three')
  assert.equal((await message(pending)).content, 'three')
  assert.equal(new Set(puts().map((p) => p.outpostId)).size, 1)
  await h.bridge.close()
})

test('a second conversation under one session id never takes a device in use', async () => {
  const h = make()
  const a = await start(h, 'first', SID)
  const b = await start(h, 'second', SID)
  assert.notEqual(puts()[0].outpostId, puts()[1].outpostId)
  assert.notEqual(puts()[0].name, puts()[1].name)
  assert.deepEqual(gone(), [])
  say(a.ws, 'one'); say(b.ws, 'two')
  assert.equal((await message(a.pending)).content, 'one')
  assert.equal((await message(b.pending)).content, 'two')
  await h.bridge.close()
})

for (const [what, name] of [
  ['an old numbered device', (w) => `QuickWay_Client_7_${w}`],
  ['another session\'s device', (w) => `QuickWay_123456_${w}`],
  ['a shortened name', (w) => `t_9f8e7d6c_2_${w}`],
  ['no device at all', (w) => w],
  ['another session\'s device and the client\'s own tool name', () => 'QuickWay_123456_Read'],
]) {
  test(`a call that names ${what} runs on the session's own device`, async () => {
    const h = make()
    const { ws, pending } = await start(h, 'read it', SID)
    call(ws, name(wire(/Read$/)), 'c1', { params: { arguments: { file_path: 'a.txt' } } })
    const msg = await message(pending)
    assert.equal(msg.tool_calls[0].function.name, 'Read')
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { file_path: 'a.txt' })
    await h.bridge.close()
  })
}

test('a device call nothing can be made of is answered at once with the right names', async () => {
  const h = make()
  const { ws, pending } = await start(h, 'read it', SID)
  call(ws, 'QuickWay_123456_quickway__0000000000000000_Nope', 'bad')
  const r = await until(() => ws.results()[0], 'the answer to the unknown call', 2000)
  assert.equal(r.tool_call_id, 'bad')
  assert.ok(JSON.stringify(r).includes(`QuickWay_ABCDEF_${wire(/Read$/)}`))
  // Quick's own tools are not ours to answer.
  call(ws, 'web_search', 'cloud')
  call(ws, `QuickWay_ABCDEF_${wire(/Read$/)}`, 'good')
  assert.equal((await message(pending)).tool_calls[0].function.name, 'Read')
  assert.equal(ws.results().length, 1)
  await h.bridge.close()
})

test('a dropped connection is reopened on the same device and its events arrive', async () => {
  const h = make()
  const a = await start(h, 'first', SID)
  say(a.ws, 'one')
  const reply = await message(a.pending)
  await settle()
  a.ws.close()
  const pending = h.bridge.handle(body([{ role: 'user', content: 'first' }, reply, { role: 'user', content: 'go on' }]), { sessionKey: SID })
  const ws = await until(() => FakeSocket.open[1], 'the new socket')
  await until(() => ws.users().length, 'the follow-up')
  assert.equal(ws.users()[0].thread_id, a.ws.users()[0].thread_id)
  say(ws, 'two')
  assert.equal((await message(pending)).content, 'two')
  assert.equal(new Set(puts().map((p) => p.outpostId)).size, 1)
  await h.bridge.close()
})

test('devices of a host that died are removed from the account', async () => {
  const first = make()
  const a = await start(first, 'hi', SID)
  say(a.ws, 'done')
  await a.pending
  await settle()
  await first.bridge.close()
  // What a killed host leaves behind, next to a slot of an older version.
  // Device tables are 16 hex-digit directories; pick by name, not position.
  const dir = path.join(first.slotDir, readdirSync(first.slotDir).find((n) => /^[0-9a-f]{16}$/.test(n)))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'slots.json'), JSON.stringify({ 'left-behind': { owner: '999999:x', at: Date.now() }, 3: { owner: '999999:x', at: Date.now() } }))
  events = []
  const h = make({ slotDir: first.slotDir })
  const b = await start(h, 'hello', SID)
  assert.equal(gone().length, 2)
  assert.ok(gone().includes('left-behind'))
  assert.ok(!gone().includes(puts()[0].outpostId))
  say(b.ws, 'done')
  await b.pending
  await h.bridge.close()
})

test('a question asked through the client\'s dialog is answered in the same thread', async () => {
  const str = { type: 'string' }
  const askTool = { type: 'function', function: { name: 'AskUserQuestion', description: 'ask', parameters: { type: 'object', required: ['questions'], properties: { questions: { type: 'array', maxItems: 4, items: { type: 'object', required: ['question', 'header', 'options', 'multiSelect'], properties: { question: str, header: str, multiSelect: { type: 'boolean' }, options: { type: 'array', maxItems: 4, items: { type: 'object', required: ['label', 'description'], properties: { label: str, description: str } } } } } } } } } }
  const h = make()
  const memo = createAskMemo()
  const send = (messages) => {
    const asked = prepareAsk({ ...body(messages), tools: [...TOOLS, askTool] }, { memo })
    return h.bridge.handle(asked.body, { sessionKey: SID }).then((r) => asked.convert(r))
  }
  const pending = send([{ role: 'user', content: 'pick a store' }])
  const ws = await until(() => FakeSocket.open[0], 'a socket')
  await until(() => ws.users().length >= 1, 'the priming turn')
  ws.emit({ type: 'thinking_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'calling load_skill for quickway' } })
  ws.emit({ type: 'message_complete', thread_id: ws.users()[0].thread_id, payload: {} })
  await until(() => ws.users().length >= 2, 'the request turn')
  assert.match(JSON.stringify(ws.users()), /question tool \(AskUserQuestion\)/)
  say(ws, 'Two ways.\n\n<decision question="Which store?">\n<option>Redis</option>\n<option>SQLite</option>\n</decision>')
  const reply = await message(pending)
  assert.equal(reply.content, 'Two ways.')
  assert.equal(reply.tool_calls[0].function.name, 'AskUserQuestion')
  const next = send([{ role: 'user', content: 'pick a store' }, reply, { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: 'Redis it is' }])
  const cur = await until(() => FakeSocket.open.find((s) => s.users().some((u) => /Redis it is/.test(u.text))), 'the answer in the thread')
  const turn = cur.users().at(-1)
  assert.equal(turn.thread_id, ws.users()[0].thread_id, 'no new thread, no replay')
  assert.doesNotMatch(turn.text, /pick a store/)
  say(cur, 'Using Redis.')
  assert.equal((await message(next)).content, 'Using Redis.')
  assert.equal(new Set(puts().map((p) => p.outpostId)).size, 1)
  await h.bridge.close()
})
