// A plugin host that magpie replaced keeps running while it answers the
// requests it already has, and those connections count against the account's
// five. The old host must let go of every connection no request of its own
// holds, without unregistering the device, so the new host can use the id.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { createHostRoster } from '../lib/host-roster.mjs'
import { createDeviceLeases } from '../lib/device-lease.mjs'

const LIMIT = 5
const SID = (n) => `0199c1de-7a41-7c3e-9d55-1f2e3dabc${String(n).padStart(3, '0')}`

const tick = () => new Promise((r) => setTimeout(r, 1))
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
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

// One account with its own connection limit, counted on the open sockets.
class FakeSocket {
  static open = []
  static maxOpen = 0
  static rejected = 0
  // A closed socket still counts for a moment, as it does on the real
  // service: a slot freed by closing is not usable at once.
  static slotDelayMs = 0
  static active() {
    const now = Date.now()
    return FakeSocket.open.filter((s) => s.readyState === 1 || (s.closedAt && now - s.closedAt < FakeSocket.slotDelayMs)).length
  }
  constructor(url) {
    if (FakeSocket.active() >= LIMIT) {
      FakeSocket.rejected++
      throw new Error('Too many active connections. Maximum allowed: 5')
    }
    this.url = url
    this.outpostId = new URL(url).searchParams.get('outpostId')
    this.readyState = 1
    this.frames = []
    FakeSocket.open.push(this)
    FakeSocket.maxOpen = Math.max(FakeSocket.maxOpen, FakeSocket.active())
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established', payload: {} }))
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.closedAt = Date.now()
    this.onclose?.({ code: 1000 })
  }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  users() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
  results() { return this.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload) }
}
const live = () => FakeSocket.open.filter((s) => s.readyState === 1)

const realFetch = globalThis.fetch
const realSocket = globalThis.WebSocket
let events = []
const alive = setInterval(() => {}, 1000)
test.beforeEach(() => {
  events = []
  FakeSocket.open = []
  FakeSocket.maxOpen = 0
  FakeSocket.rejected = 0
  FakeSocket.slotDelayMs = 0
  globalThis.WebSocket = FakeSocket
  globalThis.fetch = async (_url, init) => {
    const e = JSON.parse(init.body)
    events.push(e)
    return { status: 200 }
  }
})
test.after(() => { clearInterval(alive); globalThis.fetch = realFetch; globalThis.WebSocket = realSocket })

const puts = () => events.filter((e) => e.eventType === 'putOutpost').map((e) => e.eventBody.putOutpost)
const gone = () => events.filter((e) => e.eventType === 'unregisterOutpost').map((e) => e.eventBody.unregisterOutpost.outpostId)
const wire = (re = /./) => puts().at(-1).capabilities[0].tools.find((t) => re.test(t.name)).name

const newDir = () => mkdtempSync(path.join(tmpdir(), 'retired-host-'))
// Where a host's card goes: the `hosts` directory of the device-table root.
const hosts = (slotDir) => path.join(slotDir, 'hosts')
// A host process that has announced itself, as magpie starts it. `startedAt`
// is when the process started, which is what the roster compares; the tests
// make it up, since every fake host here shares one real process.
const announce = (slotDir, pid, ppid, isAlive = () => true, startedAt = 1_000) => {
  const roster = createHostRoster({ dir: slotDir, pid, ppid, isAlive, startedAt })
  roster.announce()
  return roster
}

// A roster that counts how often the bridge asked it, so a test waits for a
// number of checks instead of sleeping for a fixed time: under load a fixed
// sleep proves nothing about what did not happen.
const counted = (slotDir, pid, ppid, startedAt, isAlive = () => true) => {
  const inner = createHostRoster({ dir: slotDir, pid, ppid, isAlive, startedAt })
  const roster = {
    checks: 0,
    inner,
    announce() { inner.announce() },
    retired() { roster.checks++; return inner.retired() },
  }
  return roster
}

function make({ slotDir, sessions = createSessionStore(), roster, pollMs, textPath, log, identity = 'test' }) {
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 't', ws_host: 'ws.example', actor_arn: '' }) },
    sessions, identity, deviceId: 'this-machine', slotDir,
    log: log ?? ((l) => logs.push(l)),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
    ...(textPath ? { textPath } : {}),
    ...(roster ? { hostRoster: roster } : {}),
    ...(pollMs ? { hostRosterPollMs: pollMs } : {}),
  })
  return { bridge, logs, roster }
}

const TOOLS = ['Read', 'mcp__files__write_file'].map((name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }))
const body = (messages) => ({ model: 'smart', stream: false, tools: TOOLS, messages })
const say = (ws, text, threadId = ws.users()[0].thread_id) => {
  ws.emit({ type: 'text_delta', thread_id: threadId, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: threadId, payload: {} })
}
const call = (ws, name, id = 'c1') => ws.emit({ type: 'tool_call', thread_id: ws.users()[0].thread_id, payload: { tool_call_id: id, tool_name: name, arguments: {} } })
const message = async (pending) => (await (await pending).json()).choices[0].message

/** A new thread up to its request turn on the bridge's own socket. */
async function start(h, text, sid) {
  const before = FakeSocket.open.length
  const pending = h.bridge.handle(body([{ role: 'user', content: text }]), { sessionKey: sid })
  const ws = await until(() => FakeSocket.open[before], 'a socket')
  await until(() => ws.users().length >= 1, 'the priming turn')
  ws.emit({ type: 'thinking_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'calling load_skill for quickway' } })
  ws.emit({ type: 'message_complete', thread_id: ws.users()[0].thread_id, payload: {} })
  await until(() => ws.users().length >= 2, 'the request turn')
  return { ws, pending }
}

/** A session whose device is idle and waits on one tool result. */
async function waitingOnResult(h, sid) {
  const { ws, pending } = await start(h, `question ${sid.slice(-3)}`, sid)
  call(ws, wire(/Read$/), 'c1')
  const reply = await message(pending)
  return { sid, ws, reply, threadId: ws.users()[0].thread_id, outpostId: ws.outpostId }
}

const resultRequest = (sid, waiting, text = 'the tool output') => body([
  { role: 'user', content: `question ${sid.slice(-3)}` },
  waiting.reply,
  { role: 'tool', tool_call_id: 'c1', content: text },
])

// Device tables are 16 hex-digit directories; pick by name, not by excluding
// the known non-device entry, so a future sibling directory cannot break this.
const leaseFile = (slotDir) => path.join(slotDir, readdirSync(slotDir).find((n) => /^[0-9a-f]{16}$/.test(n)), 'slots.json')

test('旧宿主 5 台等工具结果的设备占满连接时，新宿主仍走原生通道接上原来的线程，连接数不超过 5', { timeout: 60_000 }, async () => {
  const slotDir = newDir()
  const sessions = createSessionStore()
  const old = make({ slotDir, sessions, roster: announce(slotDir, 5001, 1000, () => true, 1_000), pollMs: 20 })
  const sessionsWaiting = []
  for (let i = 0; i < LIMIT; i++) sessionsWaiting.push(await waitingOnResult(old, SID(i)))
  assert.equal(live().length, LIMIT, 'the old host holds all five connections')

  const target = sessionsWaiting[0]
  let fallbacks = 0
  const next = make({
    slotDir, sessions, roster: createHostRoster({ dir: slotDir, pid: 5002, ppid: 1000, startedAt: 2_000 }), pollMs: 20,
    textPath: async () => { fallbacks++; return new Response(JSON.stringify({ choices: [{ message: { content: 'text channel' } }] }), { status: 200 }) },
  })
  const pending = next.bridge.handle(resultRequest(target.sid, target), { sessionKey: target.sid })
  // The new host's first request opens a device and runs its own priming turn
  // before the tool result goes out: answer that turn as a model would.
  const before = FakeSocket.open.length
  const ws = await until(() => {
    const s = FakeSocket.open.slice(before).find((x) => x.readyState === 1 && x.users().length)
    return s || null
  }, 'the new host\'s socket')
  const carriesResult = (u) => JSON.stringify(u).includes('the tool output')
  const answered = new Set()
  await until(() => {
    for (const u of ws.users()) {
      if (answered.has(u)) continue
      answered.add(u)
      // Every turn before the result is the device's priming turn: answer it.
      if (!carriesResult(u)) {
        ws.emit({ type: 'thinking_delta', thread_id: u.thread_id, payload: { delta: 'calling load_skill for quickway' } })
        ws.emit({ type: 'message_complete', thread_id: u.thread_id, payload: {} })
      }
    }
    return ws.users().some(carriesResult)
  }, 'the tool result in the thread')
  assert.ok(ws.users()[0].thread_id === target.threadId, 'the priming turn is on the same thread')
  say(ws, 'native answer', target.threadId)
  const reply = await message(pending)

  assert.equal(reply.content, 'native answer', 'answered on the native channel')
  assert.equal(fallbacks, 0, 'never fell back to the text channel')
  assert.equal(ws.users()[0].thread_id, target.threadId, 'the same Quick thread continued')
  assert.ok(FakeSocket.maxOpen <= LIMIT, `at most 5 connections open, saw ${FakeSocket.maxOpen}`)
  assert.equal(existsSync(path.join(hosts(slotDir), '5002.json')), true, 'the new host announced itself')
  await old.bridge.close()
  await next.bridge.close()
})

test('新宿主 announce 之后，旧宿主在下一轮检查时关掉等工具结果的连接，不注销设备', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const old = make({ slotDir, roster: counted(slotDir, 5101, 1000, 1_000), pollMs })
  const w = await waitingOnResult(old, SID(1))
  assert.equal(w.ws.readyState, 1)
  // The poll runs while the old host has a connection open: wait until it has
  // checked the roster several times, then nothing has closed yet.
  await until(() => old.roster.checks >= 3, 'the old host to check the roster')
  assert.equal(w.ws.readyState, 1, 'nothing closes before the new host exists')

  const next = make({ slotDir, roster: counted(slotDir, 5102, 1000, 2_000), pollMs })
  // The new host opens no device here: its card alone is the news.
  next.roster.announce()
  await until(() => w.ws.readyState === 3, 'the old host to close its socket')
  assert.ok(!gone().includes(w.outpostId), 'the old host did not unregister the device')
  assert.ok(old.logs.some((l) => /newer plugin host has taken over/.test(l)), 'the old host logged the takeover')
  await old.bridge.close()
  await next.bridge.close()
})

test('旧宿主放开等工具结果的设备之前，先让那条线程停下', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const old = make({ slotDir, roster: counted(slotDir, 5111, 1000, 1_000), pollMs })
  const w = await waitingOnResult(old, SID(1))
  const next = make({ slotDir, roster: counted(slotDir, 5112, 1000, 2_000), pollMs })
  next.roster.announce()
  await until(() => w.ws.readyState === 3, 'the old host to close its socket')
  // Without the stop Quick tells the model that its call failed, and the model
  // writes a turn about a device that is gone, which it reads again later.
  const stops = w.ws.frames.filter((f) => f.type === 'stop_generation')
  assert.equal(stops.length, 1, 'one stop, sent while the socket was still open')
  assert.ok(stops[0].payload.thread_id, 'the stop names the thread')
  await old.bridge.close()
  await next.bridge.close()
})

// Magpie often ends a host without the takeover above: the process just exits.
test('宿主进程退出时，等工具结果的线程先收到停止；已关闭的桥不再处理', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const host = make({ slotDir, roster: counted(slotDir, 5121, 1000, 1_000), pollMs: 30 })
  const w = await waitingOnResult(host, SID(1))
  const stops = () => w.ws.frames.filter((f) => f.type === 'stop_generation').length
  const atExit = process.listeners('exit').filter((f) => f.name === 'stopWaitingAtExit')
  assert.equal(atExit.length, 1, 'one listener for all bridges of the process')
  atExit[0]()
  assert.equal(stops(), 1)
  await host.bridge.close()
  const after = stops()
  atExit[0]()
  assert.equal(stops(), after)
})

test('旧宿主上回合以文字回复结束的空闲设备，新宿主出现后同样立刻放开', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const old = make({ slotDir, roster: announce(slotDir, 5201, 1000, () => true, 1_000), pollMs })
  const { ws, pending } = await start(old, 'hello', SID(2))
  say(ws, 'done')
  assert.equal((await message(pending)).content, 'done')
  assert.equal(ws.readyState, 1)
  assert.equal(old.bridge.deviceCount, 1)

  announce(slotDir, 5202, 1000, () => true, 2_000)
  await until(() => ws.readyState === 3, 'the idle socket to close')
  assert.ok(!gone().includes(ws.outpostId))
  await old.bridge.close()
})

test('旧宿主上正在生成的回合：新宿主出现时连接不关，答完后关掉', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const old = make({ slotDir, roster: counted(slotDir, 5301, 1000, 1_000), pollMs })
  const { ws, pending } = await start(old, 'write a long answer', SID(3))
  ws.emit({ type: 'thinking_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'still working' } })
  await until(() => ws.users().length >= 2, 'the request turn')
  await tick()

  announce(slotDir, 5302, 1000, () => true, 2_000)
  // The old host's next check sees the takeover and logs it; the turn is still
  // generating, so the connection it reads stays until the turn ends.
  await until(() => old.logs.some((l) => /newer plugin host has taken over/.test(l)), 'the old host to know it was replaced')
  await tick()
  assert.equal(ws.readyState, 1, 'the generating turn keeps its connection')
  assert.equal(old.bridge.deviceCount, 1)

  say(ws, 'finished')
  assert.equal((await message(pending)).content, 'finished')
  await until(() => ws.readyState === 3, 'the socket to close after the turn')
  assert.equal(old.bridge.deviceCount, 0)
  assert.ok(!gone().includes(ws.outpostId))
  await old.bridge.close()
})

test('被替换的旧宿主再收到手上会话的请求能正常服务，结束后再次放开', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const sessions = createSessionStore()
  const pollMs = 30
  const old = make({ slotDir, sessions, roster: announce(slotDir, 5401, 1000, () => true, 1_000), pollMs })
  const w = await waitingOnResult(old, SID(4))
  announce(slotDir, 5402, 1000, () => true, 2_000)
  await until(() => w.ws.readyState === 3, 'the first socket to close')
  assert.equal(old.bridge.deviceCount, 0)

  const before = FakeSocket.open.length
  const pending = old.bridge.handle(resultRequest(SID(4), w), { sessionKey: SID(4) })
  const ws = await until(() => FakeSocket.open[before], 'the old host\'s new socket')
  await until(() => ws.users().length, 'the request on the new socket')
  say(ws, 'served after retirement', w.threadId)
  assert.equal((await message(pending)).content, 'served after retirement')
  assert.equal(ws.users()[0].thread_id, w.threadId, 'still the same thread')
  await until(() => ws.readyState === 3, 'the socket to close after the request')
  assert.equal(old.bridge.deviceCount, 0)
  assert.ok(!gone().includes(w.outpostId), 'the old host never unregisters the device')
  await old.bridge.close()
})

test('两个桥 pid 相同时不被判成被替换，连接都不关', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const a = make({ slotDir, roster: counted(slotDir, 5501, 1000, 1_000), pollMs })
  const b = make({ slotDir, roster: counted(slotDir, 5501, 1000, 1_000), pollMs })
  const w = await waitingOnResult(a, SID(5))
  announce(slotDir, 5501, 1000, () => true, 2_000)
  await until(() => a.roster.checks >= 4, 'the bridge to keep checking the roster')
  assert.equal(w.ws.readyState, 1, 'the old bridge keeps its connection')
  assert.equal(a.bridge.deviceCount, 1)
  assert.ok(!a.logs.some((l) => /newer plugin host has taken over/.test(l)))
  await a.bridge.close()
  await b.bridge.close()
})

test('ppid 不同的宿主互不影响，连接都不关', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const a = make({ slotDir, roster: counted(slotDir, 5601, 1001, 1_000), pollMs })
  const b = make({ slotDir, roster: counted(slotDir, 5602, 1002, 1_000), pollMs })
  const w = await waitingOnResult(a, SID(6))
  announce(slotDir, 5602, 1002, () => true, 2_000)
  await until(() => a.roster.checks >= 4, 'the bridge to keep checking the roster')
  assert.equal(w.ws.readyState, 1, 'another magpie\'s host does not replace this one')
  assert.equal(a.bridge.deviceCount, 1)
  await a.bridge.close()
  await b.bridge.close()
})

test('更新的卡片所属 pid 已经不在时，旧宿主不被替换，连接不关', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const a = make({ slotDir, roster: counted(slotDir, 5701, 1000, 1_000, (pid) => pid !== 5702), pollMs })
  const b = make({ slotDir, roster: counted(slotDir, 5702, 1000, 1_000, (pid) => pid !== 5702), pollMs })
  const w = await waitingOnResult(a, SID(7))
  announce(slotDir, 5702, 1000, (pid) => pid !== 5702, 2_000)
  await until(() => a.roster.checks >= 4, 'the bridge to keep checking the roster')
  assert.equal(w.ws.readyState, 1, 'a dead newer host does not replace a live one')
  assert.equal(a.bridge.deviceCount, 1)
  await a.bridge.close()
  await b.bridge.close()
})

test('旧宿主进程死掉之后，它放开过但没人认领的设备由下一个宿主注销', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const old = make({ slotDir, roster: announce(slotDir, 5801, 1000, () => true, 1_000), pollMs })
  const w = await waitingOnResult(old, SID(8))
  announce(slotDir, 5802, 1000, () => true, 2_000)
  await until(() => w.ws.readyState === 3, 'the old socket to close')
  await old.bridge.close()
  assert.ok(!gone().includes(w.outpostId), 'the old host unregistered nothing')

  // The old host dies: its leases stay on disk, owned by a pid that is gone.
  const file = leaseFile(slotDir)
  const table = JSON.parse(readFileSync(file, 'utf8'))
  for (const id of Object.keys(table)) table[id] = { ...table[id], owner: '999999:dead-host' }
  writeFileSync(file, JSON.stringify(table))
  events = []

  const next = make({ slotDir, roster: announce(slotDir, 5803, 1000, () => true, 3_000), pollMs })
  const { ws, pending } = await start(next, 'after the old host died', SID(9))
  await until(() => gone().includes(w.outpostId), 'the dead host\'s device to be unregistered')
  say(ws, 'done')
  assert.equal((await message(pending)).content, 'done')
  await next.bridge.close()
})

test('同一宿主的两个身份不同的桥各自建名册，新宿主出现后两个桥的连接都关掉', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  // index.mjs builds one bridge per account, each with its own roster instance
  // of the same host: the second bridge must learn of the takeover as well.
  const one = make({ slotDir, identity: 'account-one', pollMs, roster: announce(slotDir, 5901, 1000, () => true, 1_000) })
  const two = make({ slotDir, identity: 'account-two', pollMs, roster: announce(slotDir, 5901, 1000, () => true, 1_000) })
  const w1 = await waitingOnResult(one, SID(10))
  const w2 = await waitingOnResult(two, SID(11))
  assert.equal(live().length, 2)
  announce(slotDir, 5902, 1000, () => true, 2_000)
  await until(() => w1.ws.readyState === 3 && w2.ws.readyState === 3, 'both bridges to release their connections')
  assert.equal(one.bridge.deviceCount, 0)
  assert.equal(two.bridge.deviceCount, 0)
  assert.ok(!gone().includes(w1.outpostId))
  assert.ok(!gone().includes(w2.outpostId))
  await one.bridge.close()
  await two.bridge.close()
})

test('被替换的旧宿主关闭一台设备后，新宿主立刻能认领同一 id，且旧宿主不注销它', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const sessions = createSessionStore()
  const pollMs = 30
  const old = make({ slotDir, sessions, roster: announce(slotDir, 5911, 1000, () => true, 1_000), pollMs })
  // A turn still generating when the new host appears: its device stays open
  // until the turn ends, and closing it goes through closeDevice.
  const { ws, pending } = await start(old, 'long answer', SID(12))
  ws.emit({ type: 'thinking_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'working' } })
  await until(() => ws.users().length >= 2, 'the request turn')
  await tick()
  const outpostId = ws.outpostId
  announce(slotDir, 5912, 1000, () => true, 2_000)
  await until(() => old.logs.some((l) => /newer plugin host has taken over/.test(l)), 'the old host to know it was replaced')
  assert.equal(ws.readyState, 1, 'the generating turn kept its connection')

  // The turn ends on a tool call: Quick ended it with the call outstanding, so
  // the bridge closes the device itself (native.mjs, the `d.ended` branch of
  // run()'s finally).
  call(ws, wire(/Read$/), 'c1')
  ws.emit({ type: 'message_complete', thread_id: ws.users()[0].thread_id, payload: {} })
  assert.equal((await message(pending)).tool_calls[0].function.name, 'Read')
  await until(() => old.bridge.deviceCount === 0, 'the old host to close its device')
  await tick()

  // Another host's lease object on the same id: it must be claimable now.
  const other = createDeviceLeases({ key: `test|this-machine`, dir: slotDir, owner: `${process.pid}:another-host` })
  assert.equal(await other.claim(outpostId), 'ok', 'the new host claims the same id at once')
  assert.ok(!gone().includes(outpostId), 'the old host unregistered nothing')
  await old.bridge.close()
})

test('新宿主先接到请求先 announce、旧宿主后 announce 时，被替换的是旧宿主，新宿主的连接不动', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const sessions = createSessionStore()
  const pollMs = 30
  // The new host (started later) gets a request first and announces; the old
  // host (started earlier) only announces when its first device opens, after.
  const next = make({ slotDir, sessions, pollMs, roster: counted(slotDir, 6202, 1000, 2_000) })
  const n = await waitingOnResult(next, SID(20))
  assert.equal(existsSync(path.join(hosts(slotDir), '6202.json')), true, 'the new host announced first')
  await tick()

  const old = make({ slotDir, sessions, pollMs, roster: counted(slotDir, 6201, 1000, 1_000) })
  const o = await waitingOnResult(old, SID(21))
  assert.equal(existsSync(path.join(hosts(slotDir), '6201.json')), true, 'the old host announced later')

  // The old host sees it was replaced and lets go; the new host, still the
  // one serving, keeps its connection.
  await until(() => o.ws.readyState === 3, 'the old host to release its connection')
  await until(() => next.roster.checks >= 4, 'the new host to keep checking the roster')
  assert.equal(n.ws.readyState, 1, 'the host that is serving keeps its connection')
  assert.equal(next.bridge.deviceCount, 1)
  assert.ok(!next.logs.some((l) => /newer plugin host has taken over/.test(l)), 'the new host never thinks it was replaced')
  assert.ok(!gone().includes(n.outpostId), 'the new host unregisters nothing')
  await old.bridge.close()
  await next.bridge.close()
})

test('旧宿主先启动先 announce、新宿主后启动后 announce 时，同样是旧宿主被替换', { timeout: 30_000 }, async () => {
  const slotDir = newDir()
  const pollMs = 30
  const old = make({ slotDir, pollMs, roster: counted(slotDir, 6301, 1000, 1_000) })
  const o = await waitingOnResult(old, SID(22))
  await tick()
  const next = make({ slotDir, pollMs, roster: counted(slotDir, 6302, 1000, 2_000) })
  const n = await waitingOnResult(next, SID(23))
  await until(() => o.ws.readyState === 3, 'the old host to release its connection')
  await until(() => next.roster.checks >= 4, 'the new host to keep checking the roster')
  assert.equal(n.ws.readyState, 1, 'the new host keeps its connection')
  assert.ok(!next.logs.some((l) => /newer plugin host has taken over/.test(l)))
  await old.bridge.close()
  await next.bridge.close()
})

test('假后端关闭连接后延迟一小段才腾出名额，新宿主仍能开出连接，不退回文字通道也不重放历史', { timeout: 60_000 }, async () => {
  const slotDir = newDir()
  const sessions = createSessionStore()
  const pollMs = 30
  // Five devices of the old host, all waiting on a tool result.
  const old = make({ slotDir, sessions, pollMs, roster: announce(slotDir, 6401, 1000, () => true, 1_000) })
  const waiting = []
  for (let i = 0; i < LIMIT; i++) waiting.push(await waitingOnResult(old, SID(30 + i)))
  assert.equal(live().length, LIMIT)

  // The new host appears; the old one lets go of its connections, but the
  // service only frees each slot a moment after the socket closes.
  const next = make({
    slotDir, sessions, pollMs, roster: announce(slotDir, 6402, 1000, () => true, 2_000),
    textPath: async () => { throw new Error('must not fall back to the text channel') },
  })
  FakeSocket.slotDelayMs = 300
  const target = waiting[0]
  const pending = next.bridge.handle(resultRequest(target.sid, target), { sessionKey: target.sid })
  const before = FakeSocket.open.length
  const ws = await until(() => FakeSocket.open.slice(before).find((x) => x.readyState === 1 && x.users().length) || null, 'the new host\'s socket', 30_000)
  assert.equal(FakeSocket.rejected > 0, true, 'the first attempt was refused and retried')
  const carriesResult = (u) => JSON.stringify(u).includes('the tool output')
  const answered = new Set()
  await until(() => {
    for (const u of ws.users()) {
      if (answered.has(u)) continue
      answered.add(u)
      if (!carriesResult(u)) {
        ws.emit({ type: 'thinking_delta', thread_id: u.thread_id, payload: { delta: 'calling load_skill for quickway' } })
        ws.emit({ type: 'message_complete', thread_id: u.thread_id, payload: {} })
      }
    }
    return ws.users().some(carriesResult)
  }, 'the tool result in the thread')
  say(ws, 'native answer', target.threadId)
  assert.equal((await message(pending)).content, 'native answer')
  assert.equal(ws.users()[0].thread_id, target.threadId, 'the same Quick thread continued')
  assert.ok(!ws.users().some((u) => JSON.stringify(u).includes('question 019') && u !== ws.users()[0]), 'history was not replayed into a new thread')
  assert.ok(FakeSocket.maxOpen <= LIMIT, `at most 5 connections counted open, saw ${FakeSocket.maxOpen}`)
  await old.bridge.close()
  await next.bridge.close()
})
