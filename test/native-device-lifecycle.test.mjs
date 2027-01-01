// The life of a virtual device around the turns that run on it: priming that
// fails, a settle deadline, a cancelled request, a registration whose reply is
// lost, the usage window and the idle timer. All against a fake Quick socket
// and a fake outpost manager.
process.env.NATIVE_TEST_SEAM = '1'

import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what, ms = 4000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await sleep(2)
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

const TOOLS = [{ type: 'function', function: { name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: {} } } }]
const body = (messages) => ({ model: 'smart', stream: false, tools: TOOLS, messages })
const user = (content) => ({ role: 'user', content })

function harness(extra = {}) {
  const sockets = []
  const http = []
  const logs = []
  const net = { answer: async () => ({ status: 200 }) }
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (_url, init) => { const e = JSON.parse(init.body); http.push(e); return net.answer(e) }
  globalThis.WebSocket = class {
    constructor() { this.readyState = 1; this.frames = []; sockets.push(this); setImmediate(() => this.onopen?.()) }
    send(data) {
      const e = JSON.parse(Buffer.from(JSON.parse(Buffer.from(data).toString('utf8')).payload.payload, 'base64').toString('utf8'))
      this.frames.push(e)
      if (e.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
    emit(evt) { this.onmessage?.({ data: frame(evt) }) }
    of(type) { return this.frames.filter((f) => f.type === type).map((f) => f.payload) }
    users() { return this.of('user_message') }
    ev(type, payload = {}) { this.emit({ type, thread_id: this.users()[0].thread_id, payload }) }
  }
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    ...extra,
  })
  const of = (type) => http.filter((e) => e.eventType === type).map((e) => e.eventBody[type])
  // A fake timer keeps the loop alive: the bridge's own timers are unref'd.
  const keep = setInterval(() => {}, 1000)
  const socket = (i) => until(() => sockets[i], `socket ${i}`)
  const primeOk = async (ws) => {
    await until(() => ws.users().length >= 1, 'the priming turn')
    ws.ev('thinking_delta', { delta: 'calling load_skill' })
    ws.ev('message_complete')
    await until(() => ws.users().length >= 2, 'the request turn')
  }
  const answer = (ws, text) => { ws.ev('text_delta', { delta: text }); ws.ev('message_complete') }
  const done = async () => {
    await bridge.close().catch(() => {})
    clearInterval(keep)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
  return { bridge, sockets, logs, net, of, socket, primeOk, answer, done }
}

const text = async (res) => (await res.json()).choices?.[0]?.message?.content

test('after a failed priming turn the request waits for the stopped turn to end', async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(body([user('hello there')]))
    const ws = await h.socket(0)
    await until(() => ws.users().length, 'the priming turn')
    ws.ev('error', { message: 'transient priming failure' })
    await until(() => ws.of('stop_generation').length, 'the stop')
    await sleep(60)
    assert.equal(ws.users().length, 1, 'the request is not sent over a turn that is still ending')
    ws.ev('turn_aborted')
    await until(() => ws.users().length >= 2, 'the request turn')
    h.answer(ws, 'the answer')
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal(await text(res), 'the answer')
  } finally {
    await h.done()
  }
})

test('a late terminal of the failed priming turn does not end the request turn', { timeout: 15_000 }, async () => {
  const h = harness()
  try {
    const pending = h.bridge.handle(body([user('hello there')]))
    const ws = await h.socket(0)
    await until(() => ws.users().length, 'the priming turn')
    ws.ev('error', { message: 'transient priming failure' })
    // The server says nothing about the stop until the request is already out.
    await until(() => ws.users().length >= 2, 'the request turn', 4500)
    ws.ev('turn_aborted')
    h.answer(ws, 'the answer')
    const res = await pending
    assert.equal(res.status, 200)
    assert.equal(await text(res), 'the answer')
  } finally {
    await h.done()
  }
})

test('at the settle deadline the next question waits for the stopped turn to end', async () => {
  const h = harness({ busyWaitMs: 100 })
  try {
    const first = h.bridge.handle(body([user('first')]), { sessionKey: 'settle' })
    const ws = await h.socket(0)
    await h.primeOk(ws)
    const wire = h.of('putOutpost')[0].capabilities[0].tools[0].name
    ws.ev('tool_call', { tool_call_id: 'c1', tool_name: wire, arguments: {} })
    const reply = (await (await first).json()).choices[0].message
    const second = h.bridge.handle(body([user('first'), reply, { role: 'tool', tool_call_id: 'c1', content: 'R' }, user('next question')]), { sessionKey: 'settle' })
    await until(() => ws.of('stop_generation').length, 'the stop at the deadline')
    await sleep(60)
    const asked = () => ws.users().some((u) => u.text.includes('next question'))
    assert.ok(!asked(), 'the question is not sent over a turn that is still ending')
    ws.ev('turn_aborted')
    await until(asked, 'the question')
    h.answer(ws, 'second answer')
    assert.equal(await text(await second), 'second answer')
  } finally {
    await h.done()
  }
})

test('a request cancelled while queued for setup registers and primes nothing', async () => {
  const h = harness()
  try {
    const a = h.bridge.handle(body([user('A')]), { sessionKey: 'a' })
    const wa = await h.socket(0)
    await until(() => wa.users().length, 'priming of the first request')
    const cancel = new AbortController()
    const b = h.bridge.handle(body([user('B')]), { sessionKey: 'b', signal: cancel.signal })
    await sleep(20)
    cancel.abort()
    await h.primeOk(wa)
    h.answer(wa, 'x')
    await a
    assert.equal((await b).status, 499)
    assert.equal(h.of('putOutpost').length, 1, 'only the first request registered a device')
    assert.equal(h.sockets.length, 1, 'the cancelled request opened no socket')
  } finally {
    await h.done()
  }
})

for (const [how, lose] of [
  ['the reply is lost', () => { throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }) }],
  ['a gateway answers 504', () => ({ status: 504 })],
]) {
  test(`a registration applied upstream when ${how} is unregistered again`, async () => {
    // No registration is ever confirmed here: the request gives up early.
    const h = harness({ deviceWaitMs: 1000 })
    const account = new Set()
    h.net.answer = async (e) => {
      if (e.eventType === 'putOutpost') { account.add(e.eventBody.putOutpost.outpostId); return lose() }
      if (e.eventType === 'unregisterOutpost') account.delete(e.eventBody.unregisterOutpost.outpostId)
      return { status: 200 }
    }
    try {
      await h.bridge.handle(body([user('A')]))
      assert.ok(h.of('putOutpost').length >= 1)
      await until(() => account.size === 0, 'no device left on the account')
    } finally {
      await h.done()
    }
  })
}

test('a usage limit reported while a probe clears the window still answers the request', async () => {
  let t = 1_000_000
  let release
  let probes = 0
  const h = harness({ now: () => t, quotaProbe: async () => (++probes === 1 ? { error: 'x' } : new Promise((r) => { release = r })) })
  try {
    const b = h.bridge.handle(body([user('B')]), { sessionKey: 'b' })
    b.catch(() => {})
    const wb = await h.socket(0)
    await h.primeOk(wb)
    const a = h.bridge.handle(body([user('A')]), { sessionKey: 'a' })
    const wa = await h.socket(1)
    await h.primeOk(wa)
    wa.ev('error', { error_type: 'usage_limit' })
    await a
    t += 4 * 60_000
    const c = h.bridge.handle(body([user('C')]))
    c.catch(() => {})
    await until(() => release, 'the second probe')
    wb.ev('error', { error_type: 'usage_limit' })
    await sleep(50)
    release({ session: { percent: 1, used: 1, limit: 100 }, monthly: { percent: 1, used: 1, limit: 100 } })
    assert.equal((await b).status, 429)
  } finally {
    await h.done()
  }
})

test('an abandoned tool call is looked at again when it expires, not a full idle period later', async () => {
  const h = harness()
  const realTimeout = globalThis.setTimeout
  try {
    const first = h.bridge.handle(body([user('read it')]))
    const ws = await h.socket(0)
    await h.primeOk(ws)
    const wire = h.of('putOutpost')[0].capabilities[0].tools[0].name
    ws.ev('tool_call', { tool_call_id: 'c1', tool_name: wire, arguments: {} })
    await first
    const [d] = [...h.bridge._internals.devices.values()]
    for (const v of d.pending.values()) v.at -= 15 * 60_000
    const delays = []
    globalThis.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return realTimeout(fn, ms, ...rest) }
    await h.bridge._internals.idleClose(d)
    globalThis.setTimeout = realTimeout
    assert.equal(h.bridge.deviceCount, 1, 'the call is not expired yet')
    // Twenty minutes is the limit and fifteen have passed.
    const next = Math.max(...delays)
    assert.ok(next > 4 * 60_000 && next <= 6 * 60_000, `looked at again after ${next} ms`)
  } finally {
    globalThis.setTimeout = realTimeout
    await h.done()
  }
})

test('a call made while the old turn settles is answered as not executed', async () => {
  const h = harness()
  try {
    const first = h.bridge.handle(body([user('first')]), { sessionKey: 'unrun' })
    const ws = await h.socket(0)
    await h.primeOk(ws)
    const wire = h.of('putOutpost')[0].capabilities[0].tools[0].name
    ws.ev('tool_call', { tool_call_id: 'c1', tool_name: wire, arguments: {} })
    const reply = (await (await first).json()).choices[0].message
    const second = h.bridge.handle(body([user('first'), reply, { role: 'tool', tool_call_id: 'c1', content: 'R' }, user('next question')]), { sessionKey: 'unrun' })
    await until(() => ws.of('tool_result').length, 'the result')
    ws.ev('tool_call', { tool_call_id: 'late', tool_name: wire, arguments: {} })
    const told = await until(() => ws.of('tool_result').find((r) => r.tool_call_id === 'late'), 'the answer to the late call')
    assert.match(JSON.stringify(told), /not executed/i)
    assert.match(JSON.stringify(told), /"is_?[Ee]rror":true|"status":"error"/)
    ws.ev('message_complete')
    await until(() => ws.users().some((u) => u.text.includes('next question')), 'the question')
    h.answer(ws, 'second answer')
    assert.equal(await text(await second), 'second answer')
  } finally {
    await h.done()
  }
})

test('a thread whose turn Quick ended on a call is rebound for that reason, and the log says so', async () => {
  const h = harness()
  try {
    const first = h.bridge.handle(body([user('read it')]), { sessionKey: 'ended' })
    const ws = await h.socket(0)
    await h.primeOk(ws)
    const wire = h.of('putOutpost')[0].capabilities[0].tools[0].name
    ws.ev('tool_call', { tool_call_id: 'c1', tool_name: wire, arguments: {} })
    ws.ev('message_complete')
    const reply = (await (await first).json()).choices[0].message
    await until(() => h.of('unregisterOutpost').length, 'the device to close')
    const second = h.bridge.handle(body([user('read it'), reply, { role: 'tool', tool_call_id: 'c1', content: 'R' }]), { sessionKey: 'ended' })
    const next = await h.socket(1)
    await until(() => next.of('stop_generation').length, 'the stop')
    next.emit({ type: 'turn_aborted', thread_id: ws.users()[0].thread_id, payload: {} })
    await until(() => next.users().length, 'the message with the result')
    next.emit({ type: 'text_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'it says R' } })
    next.emit({ type: 'message_complete', thread_id: ws.users()[0].thread_id, payload: {} })
    assert.equal(await text(await second), 'it says R')
    const rebinding = h.logs.find((l) => l.includes('rebinding thread'))
    assert.match(rebinding ?? '', /turn already ended/)
    assert.ok(!h.logs.some((l) => l.includes('closed device for finished thread')), 'a thread that goes on is not called finished')
  } finally {
    await h.done()
  }
})

test('a clipped system prompt is logged by size, not by its words', async () => {
  const h = harness()
  try {
    const system = { role: 'system', content: 'Follow the house rule. '.repeat(20_000) }
    const pending = h.bridge.handle(body([system, user('hi')]))
    const ws = await h.socket(0)
    await h.primeOk(ws)
    h.answer(ws, 'x')
    await pending
    assert.ok(h.logs.some((l) => l.includes('[native][frame]') && /bytes=\d+/.test(l)), 'the clip is still reported')
    assert.ok(!h.logs.some((l) => l.includes('head=') || l.includes('QuickWay tool routing')), 'none of the prompt is in the log')
  } finally {
    await h.done()
  }
})

test('the compaction notice is logged once per conversation, not on every request', async () => {
  const h = harness()
  try {
    const notes = user('This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.\n\nSummary:\nWe were fixing the login page.')
    const messages = [notes, { role: 'assistant', content: 'understood' }, user('go on')]
    const first = h.bridge.handle(body(messages), { sessionKey: 'compacted' })
    const ws = await h.socket(0)
    await h.primeOk(ws)
    h.answer(ws, 'first answer')
    await first
    const second = h.bridge.handle(body([...messages, { role: 'assistant', content: 'first answer' }, user('and then')]), { sessionKey: 'compacted' })
    await until(() => ws.users().length >= 3, 'the follow-up')
    h.answer(ws, 'second answer')
    await second
    assert.equal(h.logs.filter((l) => l.includes('compacted this conversation')).length, 1)
  } finally {
    await h.done()
  }
})

test('after a registration and its removal both failed, the next setup does not wait for the old id', async () => {
  const h = harness({ deviceWaitMs: 300 })
  try {
    h.net.answer = async () => ({ status: 500 })
    await h.bridge.handle(body([user('hi')]), { sessionKey: 'outage' })
    await until(() => h.logs.some((l) => l.includes('unregister failed')), 'the removal to fail')
    h.net.answer = async () => ({ status: 200 })
    const from = Date.now()
    const tried = h.of('putOutpost')
    const pending = h.bridge.handle(body([user('hi')]), { sessionKey: 'outage' })
    await until(() => h.of('putOutpost').length > tried.length, 'the next registration')
    assert.ok(Date.now() - from < 2_000, 'no wait for a device that was never used')
    const next = h.of('putOutpost').at(-1)
    assert.ok(tried.every((o) => o.outpostId !== next.outpostId))
    assert.ok(tried.every((o) => o.name === next.name), 'under the one name of the conversation')
    const ws = await h.socket(0)
    await h.primeOk(ws)
    h.answer(ws, 'ok')
    assert.equal(await text(await pending), 'ok')
  } finally {
    await h.done()
  }
})
