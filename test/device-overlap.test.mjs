// A device belongs to a request from the moment the request picks it until it
// ends: while it connects, settles the previous turn, loads the skill or writes
// the history, neither another conversation of the session nor another host may
// close it or take it over.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { createDeviceLeases } from '../lib/device-lease.mjs'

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
    if (evt.type === 'session_connect') setTimeout(() => this.emit({ type: 'session_established' }), ackMs)
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  users() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
  results() { return this.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload) }
}

const realFetch = globalThis.fetch
const realSocket = globalThis.WebSocket
let events = []
let ackMs = 0
let answer = null
// The bridge's own timers do not keep the process alive.
const alive = setInterval(() => {}, 1000)
test.beforeEach(() => {
  events = []
  ackMs = 0
  answer = null
  FakeSocket.open = []
  globalThis.WebSocket = FakeSocket
  globalThis.fetch = async (_url, init) => {
    const e = JSON.parse(init.body)
    events.push(e)
    return answer ? await answer(e) : { status: 200 }
  }
})
test.after(() => { clearInterval(alive); globalThis.fetch = realFetch; globalThis.WebSocket = realSocket })
const puts = () => events.filter((e) => e.eventType === 'putOutpost').map((e) => e.eventBody.putOutpost)
const gone = () => events.filter((e) => e.eventType === 'unregisterOutpost').map((e) => e.eventBody.unregisterOutpost.outpostId)
const wire = (re = /./) => puts().at(-1).capabilities[0].tools.find((t) => re.test(t.name)).name

const newDir = () => mkdtempSync(path.join(tmpdir(), 'bound-device-'))
function make({ slotDir = newDir(), sessions = createSessionStore(), extra = {} } = {}) {
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 't', ws_host: 'ws.example', actor_arn: '' }) },
    sessions, ...extra, identity: 'test', deviceId: 'this-machine', slotDir,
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

const history = (question, reply, next) => body([{ role: 'user', content: question }, reply, { role: 'user', content: next }])
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
// Device tables are 16 hex-digit directories; pick by name, not position,
// since other entries (e.g. the host roster) can share the same dir.
const leaseFile = (dir) => path.join(dir, readdirSync(dir).find((n) => /^[0-9a-f]{16}$/.test(n)), 'slots.json')

test('a device that is still connecting is not taken by another conversation of the session', async () => {
  const h = make()
  const a = await start(h, 'first', SID); say(a.ws, 'one'); const r1 = await message(a.pending); await settle()
  const b = await start(h, 'second', SID); say(b.ws, 'two'); const r2 = await message(b.pending); await settle()
  ackMs = 150
  const n = FakeSocket.open.length
  const p1 = h.bridge.handle(history('first', r1, 'go on'), { sessionKey: SID })
  const w1 = await until(() => FakeSocket.open[n], 'the first reconnect')
  const p2 = h.bridge.handle(history('second', r2, 'more'), { sessionKey: SID })
  p2.catch(() => {})
  await until(() => w1.users().length, 'the first request on its own socket')
  assert.equal(w1.readyState, 1, 'the connecting device stays open')
  say(w1, 'answer')
  assert.equal((await message(p1)).content, 'answer')
  await h.bridge.close()
})

test('a device that settles the previous turn is not taken by another conversation', async () => {
  const h = make({ extra: { busyWaitMs: 400 } })
  const a = await start(h, 'first', SID)
  call(a.ws, wire(/Read$/), 'c1')
  const m = await message(a.pending); await settle()
  const p1 = h.bridge.handle(body([{ role: 'user', content: 'first' }, m, { role: 'tool', tool_call_id: 'c1', content: 'R' }, { role: 'user', content: 'next question' }]), { sessionKey: SID })
  await until(() => a.ws.results().length, 'the tool result')
  const p2 = h.bridge.handle(body([{ role: 'user', content: 'another conversation' }]), { sessionKey: SID })
  p2.catch(() => {})
  await until(() => a.ws.users().some((u) => JSON.stringify(u).includes('next question')), 'the new question')
  assert.equal(a.ws.readyState, 1)
  say(a.ws, 'done')
  assert.equal((await message(p1)).content, 'done')
  await h.bridge.close()
})

test('a second host does not take over a device that is loading the skill', async () => {
  const slotDir = newDir()
  const h1 = make({ slotDir }); const h2 = make({ slotDir })
  const p1 = h1.bridge.handle(body([{ role: 'user', content: 'one' }]), { sessionKey: SID })
  const w1 = await until(() => FakeSocket.open[0], 'a socket')
  await until(() => w1.users().length, 'the priming turn'); await settle()
  const b = await start(h2, 'two', SID)
  assert.notEqual(puts()[0].outpostId, puts()[1].outpostId)
  w1.emit({ type: 'thinking_delta', thread_id: w1.users()[0].thread_id, payload: { delta: 'load_skill' } })
  w1.emit({ type: 'message_complete', thread_id: w1.users()[0].thread_id, payload: {} })
  await until(() => w1.users().length >= 2, 'the request turn')
  say(b.ws, 'done'); await b.pending
  await h2.bridge.close()
  assert.ok(!gone().includes(puts()[0].outpostId), 'the first host keeps its device')
  say(w1, 'x')
  assert.equal((await message(p1)).content, 'x')
  await h1.bridge.close()
})

test('a lease says when another host holds it', async () => {
  const dir = newDir()
  const mine = createDeviceLeases({ key: 'k', dir })
  assert.equal(await mine.claim('d1'), 'ok')
  assert.equal(await mine.refresh('d1', () => true), true)
  const file = leaseFile(dir)
  writeFileSync(file, JSON.stringify({ d1: { owner: `${process.pid}:someone-else`, at: Date.now(), live: true } }))
  assert.equal(await mine.refresh('d1', () => true), false)
})

for (const [name, thought] of [
  ['plain', 'Which function prints it? '],
  ['quoting the tool error', 'The log line in src/a.js reads "no connector id". Which function prints it? '],
]) {
  test(`long thinking is not stopped: ${name}`, async () => {
    const h = make({ extra: { faultWindowMs: 200 } })
    const { ws, pending } = await start(h, 'why does my code print that error?', SID)
    const think = (delta) => ws.emit({ type: 'thinking_delta', thread_id: ws.users()[0].thread_id, payload: { delta } })
    think(thought)
    for (let i = 0; i < 6; i++) { await pause(80); think('still analysing. ') }
    assert.equal(ws.frames.filter((f) => f.type === 'stop_generation').length, 0)
    call(ws, wire(/Read$/))
    assert.equal((await message(pending)).tool_calls[0].function.name, 'Read')
    await h.bridge.close()
  })
}

test('a device whose removal failed stays listed, and hosts that die later are cleaned up too', async (t) => {
  const slotDir = newDir()
  const x = make({ slotDir })
  const a = await start(x, 'hi', SID); say(a.ws, 'd'); await a.pending; await settle(); await x.bridge.close()
  const file = leaseFile(slotDir)
  writeFileSync(file, JSON.stringify({ dead1: { owner: '999999:x', at: Date.now() } }))
  answer = (e) => ({ status: e.eventType === 'unregisterOutpost' ? 503 : 200 })
  const h = make({ slotDir })
  const b = await start(h, 'hey', SID); say(b.ws, 'd'); await b.pending; await settle()
  const table = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(table.dead1, 'kept for a later try')
  table.dead2 = { owner: '999998:x', at: Date.now() }
  writeFileSync(file, JSON.stringify(table))
  answer = null
  events = []
  const real = Date.now
  t.mock.method(Date, 'now', () => real() + 61_000)
  const c = await start(h, 'other', 'zzz'); say(c.ws, 'd'); await c.pending
  await until(() => gone().includes('dead1') && gone().includes('dead2'), 'both removals')
  await h.bridge.close()
})

test('late output of the stopped turn is not the answer after a repair', async () => {
  const h = make()
  const { ws, pending } = await start(h, 'do it', SID)
  const tid = ws.users()[0].thread_id
  let release
  answer = async (e) => { if (e.eventType === 'putOutpost') await new Promise((r) => { release = r }); return { status: 200 } }
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Your device is offline, so I cannot run commands.' } })
  await until(() => release, 'the new registration')
  const before = ws.users().length
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: ' Please reconnect later.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  answer = null
  release()
  await until(() => ws.users().length > before, 'the repair message')
  say(ws, 'the real answer')
  assert.equal((await message(pending)).content, 'the real answer')
  await h.bridge.close()
})

const emitTo = (ws, type, payload) => ws.emit({ type, thread_id: ws.users()[0].thread_id, payload })
const FAULT = 'The call failed with "no connector id", so I load the tools again.'

test('a call being written after the tools were loaded again is not cut off', async () => {
  const h = make({ extra: { faultWindowMs: 200 } })
  const { ws, pending } = await start(h, 'write the file', SID)
  emitTo(ws, 'tool_start', { tool_name: wire(/Read$/) })
  emitTo(ws, 'thinking_delta', { delta: FAULT })
  for (const tool_name of ['load_skill', 'search_tools', 'load_tools', wire(/write_file$/)]) emitTo(ws, 'tool_start', { tool_name })
  for (let i = 0; i < 12; i++) { await pause(50); emitTo(ws, 'tool_arguments', { delta: 'x' }) }
  assert.equal(ws.frames.filter((f) => f.type === 'stop_generation').length, 0)
  call(ws, wire(/write_file$/))
  assert.equal((await message(pending)).tool_calls.length, 1)
  await h.bridge.close()
})

test('an answer about a log that contains the error text is delivered', async () => {
  const h = make()
  const { ws, pending } = await start(h, 'why does the build fail?', SID)
  call(ws, wire(/Read$/), 'c1')
  const m = await message(pending); await settle()
  const next = h.bridge.handle(body([{ role: 'user', content: 'why does the build fail?' }, m, { role: 'tool', tool_call_id: 'c1', content: 'error: tool x has no connector id' }]), { sessionKey: SID })
  await until(() => ws.results().length, 'the result')
  const users = ws.users().length
  emitTo(ws, 'thinking_delta', { delta: 'The log says: no connector id.' })
  say(ws, 'The build has no id for tool x.')
  assert.equal((await message(next)).content, 'The build has no id for tool x.')
  assert.equal(ws.users().length, users)
  await h.bridge.close()
})

test('a device call that fails is repaired although the conversation once quoted the error text', async () => {
  for (const gaveUp of [true, false]) {
    const h = make({ extra: { faultWindowMs: 100 } })
    const { ws, pending } = await start(h, 'what is "no connector id"?', SID)
    say(ws, 'An error text.')
    const m = await message(pending); await settle()
    const next = h.bridge.handle(history('what is "no connector id"?', m, 'read a.txt'), { sessionKey: SID })
    next.catch(() => {})
    await until(() => ws.users().some((u) => JSON.stringify(u).includes('read a.txt')), 'the question')
    const users = ws.users().length
    emitTo(ws, 'tool_start', { tool_name: wire(/Read$/) })
    emitTo(ws, 'thinking_delta', { delta: 'The call failed with "no connector id".' })
    if (gaveUp) say(ws, 'I could not read a.txt, please paste its content.')
    await until(() => ws.frames.some((f) => f.type === 'stop_generation'), 'the stop')
    emitTo(ws, 'turn_aborted', {})
    await until(() => ws.users().length > users, 'the repair')
    say(ws, 'RECOVERED')
    assert.equal((await message(next)).content, 'RECOVERED')
    await h.bridge.close()
    FakeSocket.open = []
  }
})

test('a request sent again after the client gave up continues on its device', async () => {
  const h = make({ extra: { busyWaitMs: 400 } })
  const { ws, pending } = await start(h, 'first', SID)
  call(ws, wire(/Read$/), 'c1')
  const m = await message(pending); await settle()
  const again = body([{ role: 'user', content: 'first' }, m, { role: 'tool', tool_call_id: 'c1', content: 'R' }, { role: 'user', content: 'next question' }])
  const stop = new AbortController()
  const p1 = h.bridge.handle(again, { sessionKey: SID, signal: stop.signal })
  p1.catch(() => {})
  await until(() => ws.results().length, 'the tool result')
  stop.abort()
  await p1.then((r) => r?.text?.(), () => {})
  const p2 = h.bridge.handle(again, { sessionKey: SID })
  p2.catch(() => {})
  await settle()
  say(ws, 'the old turn')
  await until(() => ws.users().some((u) => JSON.stringify(u).includes('next question')), 'the question')
  say(ws, 'done')
  assert.equal((await message(p2)).content, 'done')
  assert.equal(FakeSocket.open.length, 1)
  assert.equal(ws.results().length, 1)
  await h.bridge.close()
})

test('windows that come back at once open no more devices than the account takes', async () => {
  const sessions = createSessionStore()
  const slotDir = newDir()
  const h = make({ sessions, slotDir })
  const sids = Array.from({ length: 7 }, (_, i) => `0199c1de-7a41-7c3e-9d55-1f2e3dabcd0${i}`)
  const replies = []
  for (const sid of sids) { const s = await start(h, `q ${sid}`, sid); say(s.ws, `a ${sid}`); replies.push(await message(s.pending)); await settle() }
  await h.bridge.close()
  FakeSocket.open = []
  const h2 = make({ sessions, slotDir })
  const all = sids.map((sid, i) => h2.bridge.handle(history(`q ${sid}`, replies[i], 'go on'), { sessionKey: sid }).catch(() => {}))
  await pause(400)
  assert.ok(FakeSocket.open.filter((s) => s.readyState === 1).length <= 5, `${FakeSocket.open.length} sockets`)
  await h2.bridge.close()
  await Promise.race([Promise.all(all), pause(500)])
})
