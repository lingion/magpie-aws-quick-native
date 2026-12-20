// A thread waiting for a tool result is not generating.
//
// `busy` stays set on a device whose turn ended with a tool call: the thread
// must not take a new question while its call waits for a result. The reuse
// check read that as "still generating" and waited BUSY_WAIT_MS (90 s) on it.
// Agents of one client session share its session id (subagents, background
// hooks, an Agent tool's children), so every one of them that resumed a thread
// left waiting by a sibling sat out the whole wait and then failed as an empty
// 502 (live 2026-12-20: four agents, two 502s). Only a turn that is reading the
// socket generates; anything else continues on its own thread at once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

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
  constructor() {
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
  close() { this.readyState = 3 }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  of(type) { return this.frames.filter((f) => f.type === type).map((f) => f.payload) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('a request on a thread left waiting for its tool result continues at once, without the busy wait', { timeout: 40_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  const calls = []
  globalThis.fetch = async (url, init) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    // Long enough that any wait on it is unmistakable in the elapsed time.
    busyWaitMs: 20_000,
  })
  try {
    const tools = [tool('Read')]
    const sys = { role: 'system', content: 'You are a test client.' }
    // Agent 1: a turn that ends with a call, left waiting for its result.
    const first = bridge.handle({ model: 'smart', stream: false, tools, messages: [sys, { role: 'user', content: 'read a.txt' }] }, { sessionKey: 'one-client-session' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = await until(() => ws.of('user_message')[0], 'the priming turn').then((m) => m.thread_id)
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const ask = await until(() => ws.of('user_message').find((m) => String(m.text).includes('read a.txt')), 'the request turn')
    const wires = await until(() => {
      const reg = calls.find((c) => c.body?.eventType === 'putOutpost')?.body?.eventBody?.putOutpost
      return reg && reg.capabilities[0].tools.find((t) => /Read/.test(t.name))?.name
    }, 'the registered tool name')
    ws.emit({ type: 'tool_call', thread_id: ask.thread_id, payload: { tool_name: wires, tool_call_id: 'call_1', arguments: { file_path: 'a.txt' } } })
    await (await first).json()
    // Agent 1 is now waiting on call_1. Agent 2 of the same client session
    // (every subagent of one client shares its session id) arrives with a
    // history the thread has not seen — Claude Code re-emits its environment
    // and reminders on resume, so the session id, not the content, is what
    // finds the thread. The thread is left waiting on call_1, not generating,
    // so agent 2 must go out at once instead of sitting out the busy wait.
    const started = Date.now()
    const second = bridge.handle({
      model: 'smart',
      stream: false,
      tools,
      messages: [
        sys,
        { role: 'user', content: 'read a.txt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.txt"}' } }] },
        { role: 'user', content: 'summarize b.txt' },
      ],
    }, { sessionKey: 'one-client-session' })
    const secondAsk = await until(() => ws.of('user_message').find((m) => String(m.text).includes('summarize b.txt')), 'agent 2 request turn', 10_000).catch((e) => {
      console.log('ALL USER MESSAGES:', JSON.stringify(ws.of('user_message').map((m) => String(m.text).slice(0, 60))))
      console.log('FRAME TYPES:', JSON.stringify([...new Set(ws.frames.map((f) => f.type))]))
      throw e
    })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 8_000, `agent 2 waited ${elapsed} ms on a thread that was not generating`)
    ws.emit({ type: 'text_delta', thread_id: secondAsk.thread_id, payload: { delta: 'B-READ' } })
    ws.emit({ type: 'message_complete', thread_id: secondAsk.thread_id, payload: {} })
    const res = await second
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'B-READ')
    assert.ok(logs.some((l) => /continuing it|with a follow-up message|with the new question/.test(l)), 'the thread was continued, not waited on')
    assert.ok(!logs.some((l) => /is busy; waiting for its turn to settle/.test(l)), 'the thread waiting for a result was not waited on')
  } catch (e) {
    console.log('LOGS:\n' + logs.join('\n'))
    throw e
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
