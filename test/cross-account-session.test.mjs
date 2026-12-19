// A session that the gateway moves to another account keeps its context.
//
// magpie routes a conversation to the account that answered it while that
// account can answer, and to another one when it rests, runs out of its
// allowance or fails (affinity.json, live: 344 of 677 aws-quick sessions
// changed account mid-conversation). Amazon Quick keeps a thread on the tenant
// of the account that opened it: the same thread id on a second account is
// empty (verified live 2026-12-19, two accounts of two tenants, the model
// answered "none"). A plugin cannot pin a request to an account — the gateway
// decides — so the session has to continue where it lands.
//
// Locks: a session id whose thread lives on another account does not replay
// the transcript as one pasted block; the conversation is carried on as a
// thread of this account, with every earlier message written as a turn of its
// own (seedHistory), and the entry then names this account.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  static all() { return FakeSocket.open.flatMap((s) => s.userMessages()) }
}

function harness(identity, file) {
  // Each account gets its own sockets: both bridges run in one process here,
  // and a shared list would hand the second account the first one's socket.
  const mine = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = class extends FakeSocket {
    constructor(url) { super(url); mine.push(this) }
  }
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    // The plugin host keeps one store per account, all on one file (see the
    // sessionKeyScope keys): the second account reads what the first wrote.
    sessions: createSessionStore({ file }),
    identity,
    log: (l) => logs.push(l),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  // The priming turn loads the skill; the request turn (or, on a new thread
  // carrying a session from another account, the written history turns) then
  // arrive. Answer every turn that is not the last one so the bridge moves on,
  // and return the thread id plus the last request's text.
  const answerTurns = async (ws, { untilText, maxTurns = 12 } = {}) => {
    for (let i = 0; i < maxTurns; i++) {
      await until(() => ws.userMessages().length > i, `turn ${i + 1}`, 30_000)
      const m = ws.userMessages()[i]
      if (untilText && String(m.text || '').includes(untilText)) return { tid: m.thread_id, text: m.text }
      // Not the turn we are waiting for: answer it and let the bridge continue.
      ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
      ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
      ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    }
    throw new Error('the request turn never arrived')
  }
  return { bridge, logs, restore, answerTurns, sockets: () => mine }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

test('a session moved to another account carries on as a thread of its own, not as one pasted record', { timeout: 60_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-xacct-')), 'threads.json')
  const a = harness('account-a', file)
  let b
  try {
    // 1. Account A opens the session's thread.
    const first = a.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: 'sess-1' })
    const wsA = await until(() => a.sockets()[0], 'socket')
    const { tid } = await a.answerTurns(wsA, { untilText: 'first request' })
    wsA.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'first answer' } })
    wsA.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.content, 'first answer')
    await a.bridge.close().catch(() => {})
    // The store writes behind the turn (200 ms); the second account reads the
    // same file, so the entry has to be on disk before it looks.
    await until(() => {
      try { return Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries || {}).length > 0 } catch { return false }
    }, 'the first account’s thread on disk')

    // 2. The gateway moves the session to account B (A rests, or is out of
    //    its allowance). B has no such thread: its tenant never saw it.
    b = harness('account-b', file)
    const history = [
      { role: 'user', content: 'first request' },
      reply,
      { role: 'user', content: 'second request' },
    ]
    const second = b.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: history }, { sessionKey: 'sess-1' })
    const wsB = await until(() => b.sockets()[0], 'socket on the second account')
    // The history is written turn by turn first; the request is the turn that
    // carries the newest user message.
    const { tid: tidB } = await b.answerTurns(wsB, { untilText: 'second request' })
    wsB.emit({ type: 'text_delta', thread_id: tidB, payload: { delta: 'second answer' } })
    wsB.emit({ type: 'message_complete', thread_id: tidB, payload: {} })
    const out = (await (await second).json()).choices[0].message
    assert.equal(out.content, 'second answer')

    // The conversation was written as turns of the new thread, one message at
    // a time, never as a single "user:"/"assistant:" record: the model has to
    // read it as what it did, not as somebody else's transcript.
    assert.ok(!b.logs.some((l) => l.includes('replaying into a new thread')), 'the transcript was not replayed as one block')
    // The bridge recognised that the thread belongs to another account. This
    // line is what tells the two paths apart: without it the request would
    // have been treated as a session with no thread at all, and the history
    // written blind.
    assert.ok(b.logs.some((l) => l.includes('is held by another account')), 'the cross-account thread was recognised')
    const seeded = b.logs.find((l) => l.includes('seeded'))
    assert.ok(seeded, 'the history was written into the new thread')
    const turns = wsB.userMessages()
    assert.ok(turns.some((t) => String(t.text || '').includes('first request')), 'the earlier user turn is a turn of its own')
    assert.equal(turns[turns.length - 1].text.trim().startsWith('second request'), true, 'the request turn carries the newest message')

    // 3. The entry names this account now: the next turn here continues it
    //    instead of writing the history again.
    const third = b.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [...history, out, { role: 'user', content: 'third request' }] }, { sessionKey: 'sess-1' })
    // The third turn reopens the thread's device, which may be a new socket.
    const wsB2 = await until(() => b.sockets().find((s) => s.userMessages().some((t) => String(t.text || '').includes('third request'))), 'the third turn')
    const lastB = wsB2.userMessages().filter((t) => String(t.text || '').includes('third request')).pop()
    wsB2.emit({ type: 'text_delta', thread_id: lastB.thread_id, payload: { delta: 'third answer' } })
    wsB2.emit({ type: 'message_complete', thread_id: lastB.thread_id, payload: {} })
    await third
    assert.equal(b.logs.filter((l) => l.includes('seeded')).length, 1, 'the history was written once, not on every turn')
    assert.equal(lastB.thread_id, tidB, 'the third turn continues the thread the second account wrote')
  } finally {
    await a.bridge.close().catch(() => {})
    await b?.bridge.close().catch(() => {})
    a.restore()
    b?.restore()
  }
})
