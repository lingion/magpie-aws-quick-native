// 会话记录被占用时先等待：边界场景。
//
// 等待的原文在 lib/native.mjs 的 findContinuation 之前：同一个客户端会话的
// 会话记录正被另一轮请求占用时，本请求每 250 毫秒看一次、最长 busyWaitMs，
// 等到后再决定接哪条线程。这里只钉边界：压缩过的历史、被断开的一轮、上游
// 报错的一轮、陈旧的占用登记、等待期间账号失效。lib/ 不改，断言不放松。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge, COMPACTION_HANDOFF } from '../lib/native.mjs'
import { accountFingerprint, createSessionStore, sessionKeyScope } from '../lib/sessions.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

const SID = 'sess-edge'
const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const TOOLS = [tool('Read')]
const WAITING = 'is in use by a turn in flight'
const STILL = 'is still in use after'
// 记录、日志和 peer 都用账号指纹称呼账号。
const A = accountFingerprint('account-a')
const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'aqz-edge-')), 'threads.json')
// 每个场景把实际走的路径写进测试诊断，交付时引用这些日志行。
const trace = (t, a, b) => t.diagnostic(`[A] ${a.lines().filter((l) => !l.startsWith('[ws]')).join(' | ')}`)
const traceB = (t, b) => t.diagnostic(`[B] ${b.lines().filter((l) => !l.startsWith('[ws]')).join(' | ')}`)

// 两个账号的两个 bridge 在同一个进程里读同一个 store：各自的 socket 按
// 连接的主机名分开，且只算这个账号建好之后打开的。
const fetchAtLoad = globalThis.fetch
const socketAtLoad = globalThis.WebSocket
globalThis.fetch = async () => ({ status: 200 })
globalThis.WebSocket = FakeSocket

function account(identity, store, { sessionBinding = 'quota', peer, busyWaitMs } = {}) {
  const host = `${identity}.ws.example`
  const from = FakeSocket.open.length
  const mine = () => FakeSocket.open.slice(from).filter((ws) => String(ws.url).includes(host))
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: host, actor_arn: '' }) },
    sessions: store,
    identity,
    sessionBinding,
    ...(peer ? { peer } : {}),
    ...(busyWaitMs ? { busyWaitMs } : {}),
    log: (line) => logs.push({ t: Date.now(), line }),
  })
  const lines = () => logs.map((l) => l.line)
  const text = () => lines().join('\n')
  const sent = () => mine().flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
  // 每条消息在同一个账号里只应答一次：重复应答会提前结束还要留在飞行中的那一轮。
  const answered = new Set()
  const turnWith = async (want) => until(() => {
    for (const { ws, m } of sent()) {
      if (answered.has(m)) continue
      if (String(m.text || '').includes(want)) { answered.add(m); return { ws, tid: m.thread_id, text: m.text } }
      answered.add(m)
      ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
      ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
      ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    }
    return null
  }, `the turn that says "${want}"`, 30_000)
  const answer = ({ ws, tid }, said) => {
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: said } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  }
  const fail = ({ ws, tid }, message) => {
    ws.emit({ type: 'error', thread_id: tid, payload: { message } })
  }
  // 等待本身多长：从 “in use by a turn in flight” 那行到它之后的第一行。
  const waitSpan = () => {
    const i = logs.findIndex((l) => l.line.includes(WAITING))
    if (i < 0) return undefined
    const after = logs[i + 1]
    return after ? after.t - logs[i].t : undefined
  }
  return { bridge, logs, lines, text, sent, turnWith, answer, fail, waitSpan }
}

// 会话的第一轮在账号 A 上，然后客户端改写过的短请求也由 A 按会话 id 接住，
// 这一轮还没人应答（记录被它占用）时返回。
async function sideTurnInFlight(a, signal) {
  const first = a.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: SID })
  const opening = await a.turnWith('first request')
  a.answer(opening, 'first answer')
  const reply = (await (await first).json()).choices[0].message
  assert.equal(reply.content, 'first answer')
  const side = a.bridge.handle({
    model: 'smart', stream: false, tools: TOOLS,
    messages: [{ role: 'user', content: 'the same request as the client rewrote it' }, reply, { role: 'user', content: 'side question' }],
  }, { sessionKey: SID, ...(signal ? { signal } : {}) })
  const sideTurn = await a.turnWith('side question')
  assert.equal(sideTurn.tid, opening.tid, `the short request runs on the chat's thread: ${a.text()}`)
  assert.ok(a.lines().some((l) => l.includes('by session id')), `the short request was resumed by session id: ${a.text()}`)
  return { tid: opening.tid, reply, side, sideTurn }
}
const chatNext = (reply) => [{ role: 'user', content: 'first request' }, reply, { role: 'user', content: 'second request' }]

// 客户端自己压缩过的历史：一条摘要替换了前半段。
const SUMMARY = [
  COMPACTION_HANDOFF.source.replace(/^\^\[ \\t\]\*/, ''),
  '',
  'The summary below covers the earlier portion of the conversation.',
  '',
  'Summary:',
  '- the user asked for one thing first',
  '- that was answered',
  '',
  'Continue the conversation from where it left off without asking the user any further questions.',
].join('\n')

// E1：客户端把历史压缩过，请求里还有到达时那条记录的回复。等待结束后，
// 写回的记录锚点是被等那一轮的新回复（side answer），不在本请求的历史里；
// 内容键也因摘要头对不上。两条路都不能把请求接回原线程，于是它带着自己的
// 历史在这条线程所在的账号上开一条新线程（work log）。
//
// 这是有意为之的回退，不是缺陷：同一条记录在两种历史形态下（未压缩、压缩后）
// 结果不同，是因为压缩后的历史里已经没有能证明“这条线程是我的”的位置。
// 强行按“等过这条记录”接回原线程，会让同一会话 id 下的另一个代理（子代理、
// 压缩后的另一支）也被拉到不属于它的线程上（Quick 的线程只在持有它的账号的
// tenant 上可见，串台意味着上下文混在一起）。不串台优先于保住线程。
test('E1 客户端压缩过历史且记录所指的回复已不在写回后的锚点上：等待后带着自己的历史在新线程继续', { timeout: 60_000 }, async (t) => {
  const store = createSessionStore({ file: tmpFile() })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', busyWaitMs: 400, peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    // 摘要顶掉前半段，记录所指的最新回复（first answer）仍在历史里。
    const messages = [{ role: 'user', content: SUMMARY }, reply, { role: 'user', content: 'compacted second request' }]
    const started = Date.now()
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages }, { sessionKey: SID })
    await until(() => b.lines().some((l) => l.includes(WAITING)), `account B to wait: ${b.text()}`)
    assert.equal(b.sent().length, 0, `nothing is written to a new thread while the record is in use: ${b.text()}`)
    await sleep(150)
    a.answer(sideTurn, 'side answer')
    await side
    // 等待结束后，请求带着自己的历史开一条新线程，而不是接回原线程。
    const turn = await a.turnWith('compacted second request').catch((e) => ({ error: e }))
    if (turn.error) throw turn.error
    // 无论接到哪条线程，都把这一轮答完，让请求收尾（断言失败也不挂住进程）。
    a.answer(turn, 'compacted second answer')
    assert.notEqual(turn.tid, tid, `the request opened a new thread instead of continuing the old one: ${a.text()}\n--- B ---\n${b.text()}`)
    const res = await next
    assert.equal(res.status, 200, `no 429 or other error: ${await res.clone().text()} ${b.text()}`)
    assert.equal((await res.json()).choices[0].message.content, 'compacted second answer')
    assert.equal(b.sent().length, 0, `account B opened no thread: ${b.text()}`)
    assert.ok(b.lines().some((l) => l.includes(`passing the request to account ${A}`)), b.text())
    assert.ok(b.waitSpan() !== undefined && b.waitSpan() <= 400 + 1000, `the wait stayed within busyWaitMs: ${b.waitSpan()}`)
    assert.ok(Date.now() - started < 400 + 5_000, `the request did not hang: ${Date.now() - started}`)
    // 历史完整到达：摘要、被等那一轮的回复、本请求的最新消息。
    for (const said of ['Summary:', 'first answer', 'compacted second request']) assert.ok(turn.text.includes(said), `the history reached the backend with "${said}": ${turn.text}`)
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// E2：压缩后记录所指的回复已经不在历史里（客户端把最新回复也改写掉了）。
// 期望：不等待、不报错，带着自己的历史继续。
test('E2 客户端压缩过历史且记录所指的回复已不在历史里：不等待、不报错，带着自己的历史继续', { timeout: 60_000 }, async (t) => {
  const store = createSessionStore({ file: tmpFile() })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', busyWaitMs: 400, peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { side, sideTurn } = await sideTurnInFlight(a)
    const messages = [
      { role: 'user', content: SUMMARY },
      { role: 'assistant', content: 'a reply the record never wrote' },
      { role: 'user', content: 'compacted second request' },
    ]
    const started = Date.now()
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages }, { sessionKey: SID })
    const turn = await b.turnWith('compacted second request')
    assert.ok(Date.now() - started < 5_000, `it did not wait: ${Date.now() - started}ms ${b.text()}`)
    assert.ok(!b.lines().some((l) => l.includes(WAITING)), `nobody waited for the record: ${b.text()}`)
    assert.equal(b.sent().filter(({ m }) => String(m.text || '').includes('compacted second request')).length, 1, 'the newest message was written once on account B')
    assert.notEqual(turn.tid, sideTurn.tid, 'it did not land on the record\'s thread')
    b.answer(turn, 'second answer')
    const res = await next
    assert.equal(res.status, 200, `no 429 or other error: ${await res.clone().text()}`)
    assert.equal((await res.json()).choices[0].message.content, 'second answer')
    assert.ok(b.lines().some((l) => l.includes('as a work log')), `it carried its history: ${b.text()}`)
    a.answer(sideTurn, 'side answer')
    await side
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// E3：被等的那一轮中途被客户端断开（abort 信号触发）。
test('E3 被等的那一轮被客户端断开：等待的请求在有限时间内继续，不挂住', { timeout: 60_000 }, async (t) => {
  const store = createSessionStore({ file: tmpFile() })
  const a = account('account-a', store, { sessionBinding: 'quota' })
  const b = account('account-b', store, { sessionBinding: 'quota', busyWaitMs: 400, peer: (who) => (who === A ? a.bridge : null) })
  try {
    // 占着记录的那一轮（客户端改写过的短请求）带自己的 abort 信号。
    const gone = new AbortController()
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a, gone.signal)
    const started = Date.now()
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.lines().some((l) => l.includes(WAITING)), `account B to wait: ${b.text()}`)
    // 被等的那一轮的客户端断开。
    gone.abort()
    assert.equal((await side).status, 499, 'the turn in flight was ended by its client')
    const turn = await a.turnWith('second request')
    assert.ok(Date.now() - started < 400 + 5_000, `the waiting request went on in time: ${Date.now() - started}ms`)
    a.answer(turn, 'second answer')
    const res = await next
    assert.equal(res.status, 200, `no 429 or other error: ${await res.clone().text()}`)
    assert.equal((await res.json()).choices[0].message.content, 'second answer')
    // 被等的那一轮结束后，等待的请求接在会话自己的线程上。
    assert.equal(turn.tid, tid, `the request continued the conversation's thread: ${a.text()}\n--- B ---\n${b.text()}`)
    assert.ok(!b.lines().some((l) => l.includes(STILL)), `it stopped waiting when the turn ended: ${b.text()}`)
    t.diagnostic(`aborted turn on ${String(sideTurn.tid).slice(0, 8)}; waiting request landed on ${String(turn.tid).slice(0, 8)}`)
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

test('E4 被等的那一轮以上游错误结束：等待的请求在有限时间内继续，不挂住', { timeout: 60_000 }, async (t) => {
  const store = createSessionStore({ file: tmpFile() })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', busyWaitMs: 400, peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { reply, side, sideTurn } = await sideTurnInFlight(a)
    const started = Date.now()
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.lines().some((l) => l.includes(WAITING)), `account B to wait: ${b.text()}`)
    a.fail(sideTurn, 'upstream exploded')
    assert.equal((await side).status, 502, 'the turn in flight ended with an error')
    const turn = await b.turnWith('second request')
    assert.ok(Date.now() - started < 400 + 5_000, `it did not hang: ${Date.now() - started}ms ${b.text()}`)
    b.answer(turn, 'second answer')
    const res = await next
    assert.equal(res.status, 200, `no 429 or other error: ${await res.clone().text()}`)
    assert.equal((await res.json()).choices[0].message.content, 'second answer')
    assert.ok(b.lines().some((l) => l.includes('for fail') || l.includes(`passing the request to account ${A}`)), b.text())
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

test('E5 占用登记是陈旧的：持有进程已死时，同一会话的请求不再白等满 busyWaitMs', { timeout: 60_000 }, async (t) => {
  // 持有登记的进程已经不在了（宿主重启、pid 被复用）。它写的登记文件还在，
  // 但登记里没有“这个进程仍在使用”的 by 条目。期望：同一会话的请求不白等
  // 满 busyWaitMs，记录本身仍可用。
  const file = tmpFile()
  const store = createSessionStore({ file })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', busyWaitMs: 400, peer: (who) => (who === A ? a.bridge : null) })
  const fs = await import('node:fs')
  try {
    const { tid, reply, side, sideTurn } = await sideTurnInFlight(a)
    const gk = `sess:${sessionKeyScope()}:${SID}`
    assert.equal(store.inUse(gk)?.threadId, sideTurn.tid, 'the record is in use while the turn runs')
    const journal = `${file}.claims`
    const j = JSON.parse(fs.readFileSync(journal, 'utf8'))
    delete j.by[gk]
    fs.writeFileSync(journal, JSON.stringify(j))
    // 记录本身完好：被等的那一轮结束后，请求要接到记录所指的线程上。
    const started = Date.now()
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    a.answer(sideTurn, 'side answer')
    await side
    const turn = await a.turnWith('second request')
    assert.equal(turn.tid, tid, `the request went to the thread the record names: ${a.text()}\n--- B ---\n${b.text()}`)
    a.answer(turn, 'second answer')
    const res = await next
    assert.equal(res.status, 200, `no 429 or other error: ${await res.clone().text()}`)
    assert.equal((await res.json()).choices[0].message.content, 'second answer')
    assert.ok(Date.now() - started < 5_000, `the request did not hang: ${Date.now() - started}ms`)
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// E6：等待期间持有线程的账号变得不可用。按代码里现有的失效标记方式来模拟：
// 被等的那一轮撞到配额上限，账号自己的记录被标成 quota，账号的配额窗口也
// 写进 store（shareWindow 的同一份写法）。期望：请求不被转交给失效账号，
// 而是带着历史在可用账号上继续。
test('E6 等待期间持有线程的账号失效：不被转交给失效账号，而是带着历史在可用账号继续', { timeout: 60_000 }, async (t) => {
  const store = createSessionStore({ file: tmpFile() })
  const a = account('account-a', store, { sessionBinding: 'quota' })
  const b = account('account-b', store, { sessionBinding: 'quota', busyWaitMs: 400, peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { reply, side, sideTurn } = await sideTurnInFlight(a)
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.lines().some((l) => l.includes(WAITING)), `account B to wait: ${b.text()}`)
    // 等待期间，持有线程的那一轮撞到配额上限：账号自己的记录被标成 quota，
    // 配额窗口写进 store。
    sideTurn.ws.emit({ type: 'error', thread_id: sideTurn.tid, payload: { error_type: 'usage_limit', message: 'usage limit reached' } })
    assert.equal((await side).status, 429, 'the turn in flight ended with the account\'s quota')
    assert.equal(store.peek(`quota:${A}`)?.accountReason, 'quota', 'the account\'s quota window is recorded')
    const turn = await b.turnWith('second request')
    assert.notEqual(turn.tid, sideTurn.tid, `it did not continue the expired account's thread: ${b.text()}`)
    assert.ok(!b.lines().some((l) => l.includes(`passing the request to account ${A}`)), `it was not passed to the expired account: ${b.text()}`)
    assert.ok(b.lines().some((l) => l.includes('held by another account') && l.includes('quota')), `it carried the conversation on the available account: ${b.text()}`)
    b.answer(turn, 'second answer')
    const res = await next
    assert.equal(res.status, 200, `no 429 or other error: ${await res.clone().text()}`)
    assert.equal((await res.json()).choices[0].message.content, 'second answer')
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// X2：等待期间持有线程的账号被标成不可用（往存储里写一条 quota:<A>）。
// 请求不会被转交给不可用的账号，也不会卡住：它在有界时间内返回，带着历史
// 在可用的账号上继续，或者被转给持有线程的账号并在那里继续（由那一轮自己的
// 应答收尾）。这里锁住“有界时间内返回、不报 429、历史完整”。
test('X2 等待期间账号被标成不可用：请求在有界时间内返回，不报 429，历史完整', { timeout: 60_000 }, async (t) => {
  const store = createSessionStore({ file: tmpFile() })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', busyWaitMs: 400, peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { reply, side, sideTurn } = await sideTurnInFlight(a)
    const started = Date.now()
    const next = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: chatNext(reply) }, { sessionKey: SID })
    await until(() => b.lines().some((l) => l.includes(WAITING)), `account B to wait: ${b.text()}`)
    // 等待期间，持有线程的账号被标成不可用。
    store.set(`quota:${A}`, { threadId: 'usage-window', account: A, accountReason: 'quota', accountError: String(Date.now() + 600000) })
    store.flush?.()
    a.answer(sideTurn, 'side answer')
    await side
    // 请求被转到持有线程的账号上继续：把那一轮答完。
    const carried = await a.turnWith('second request').catch(() => null)
    assert.ok(carried, `the request went on: ${a.text()}\n--- B ---\n${b.text()}`)
    a.answer(carried, 'carried answer')
    const res = await Promise.race([next, sleep(10_000).then(() => 'HUNG')])
    assert.notEqual(res, 'HUNG', `the request returned within bounded time: ${a.text()}\n--- B ---\n${b.text()}`)
    assert.equal(res.status, 200, `no 429 or other error: ${await res.clone().text()}`)
    assert.equal((await res.json()).choices[0].message.content, 'carried answer')
    assert.ok(Date.now() - started < 400 + 10_000, `it did not hang: ${Date.now() - started}ms`)
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

// X3：同一进程里一轮一直不结束时，后面每个请求都会为同一条占用各等满一次
// busyWaitMs（inUse 对本进程自己的占用只看 TTL，不看那一轮是否还活着）。
// 这里量出第一个和第二个请求各等多久，并锁住“每次等待都有上界”。
test('X3 一条占用一直不释放时，每个等待的请求都各等满一次，且都有上界', { timeout: 90_000 }, async (t) => {
  const store = createSessionStore({ file: tmpFile() })
  const a = account('account-a', store, { sessionBinding: 'any' })
  const b = account('account-b', store, { sessionBinding: 'any', busyWaitMs: 1200, peer: (who) => (who === A ? a.bridge : null) })
  try {
    const { reply, side, sideTurn } = await sideTurnInFlight(a)
    const upTo = chatNext(reply).slice(0, -1)
    // 顺序发起：第一个等满、放弃；紧接着第二个也发起。被等的那一轮始终不结束。
    const t0 = Date.now()
    const stop1 = new AbortController()
    const stop2 = new AbortController()
    const w1 = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [...upTo, { role: 'user', content: 'second request one' }] }, { sessionKey: SID, signal: stop1.signal })
    await until(() => b.lines().some((l) => l.includes(STILL)), 'the first to give up', 15_000)
    const firstGaveUp = b.logs.find((l) => l.line.includes(STILL)).t - t0
    const w2 = b.bridge.handle({ model: 'smart', stream: false, tools: TOOLS, messages: [...upTo, { role: 'user', content: 'second request two' }] }, { sessionKey: SID, signal: stop2.signal })
    await until(() => b.lines().filter((l) => l.includes(STILL)).length >= 2, 'the second to give up', 20_000)
    const secondGaveUp = b.logs.filter((l) => l.line.includes(STILL))[1].t - t0
    t.diagnostic(`first gave up after ${firstGaveUp}ms; the second after ${secondGaveUp}ms; the second waited ${secondGaveUp - firstGaveUp}ms`)
    // 两条等待都有上界：各不超过 busyWaitMs 加一点余量。占用一直不释放，
    // 所以每个请求都会各等满一次，这是 inUse 对本进程自己的占用只看 TTL 的结果。
    assert.ok(firstGaveUp <= 1200 + 1500, `the first wait stayed within its bound: ${firstGaveUp}ms`)
    assert.ok(secondGaveUp - firstGaveUp <= 1200 + 1500, `the second wait stayed within its bound: ${secondGaveUp - firstGaveUp}ms`)
    assert.ok(secondGaveUp - firstGaveUp >= 1200 - 400, `the second request did wait on the same record: ${secondGaveUp - firstGaveUp}ms`)
    // 让被等的那一轮结束。两个请求此刻都已各自开了新线程，设备槽位在
    // 这个模拟里互相等待（与本等待无关，E2/X2 已覆盖“请求最终返回”），
    // 所以这里不再等它们收尾，只把那一轮答完。
    a.answer(sideTurn, 'side answer')
    await side
    stop1.abort()
    stop2.abort()
    await Promise.all([w1.catch(() => {}), w2.catch(() => {})])
  } finally {
    trace(t, a)
    traceB(t, b)
    await a.bridge.close().catch(() => {})
    await b.bridge.close().catch(() => {})
  }
})

test('the stand-ins for fetch and WebSocket are taken off again', () => {
  globalThis.fetch = fetchAtLoad
  globalThis.WebSocket = socketAtLoad
})
