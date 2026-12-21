// Session binding: when a conversation whose thread lives on another account
// may be carried over here, and when it stays where it is.
//
// Carrying means writing the whole history into a new thread of this account,
// and a conversation rewritten that way is what a model may read as somebody
// else's record. New API's channel affinity (prefer/strict/off) and
// CLIProxyAPI's SessionAffinityRebindOn (any/quota/never) answer the same
// trade: move the conversation only when the account that holds it cannot
// serve the request, and keep it there when the failure was transient.
//
// Locks:
//   - the default (`quota`) carries only when the holding account is out of
//     its allowance, signed out, or does not serve the model;
//   - a transient failure, and a record with no reason at all, answer 429
//     naming the account instead of rewriting the history;
//   - `never` refuses every carry, `any` carries on any failure;
//   - the reason is read from the record the holding account wrote when it
//     stopped serving (accountReason), or from the words of its last error.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createNativeBridge, normalizeSessionBinding, bindingAllowsCarry,
  reasonOfMessage, accountReasonOf,
} from '../lib/native.mjs'
import { createSessionStore, sessionRecord, sessionKeyScope } from '../lib/sessions.mjs'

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
    // The server answers session_connect with session_established; the
    // transport waits for that ack before it sends any user_message.
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established', payload: {} }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}
FakeSocket.open = []

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })

// One bridge on one account, reading the shared session store.
function harness(identity, store, sessionBinding) {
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
    sessions: store,
    identity,
    sessionBinding,
    log: (l) => { logs.push(l) },
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  return { bridge, logs, restore, sockets: () => mine }
}

// Answer every turn as it arrives, across all sockets, in order: a thread's
// priming turn, the turns a carry writes and the request turn land in order,
// and the bridge waits on each one before it sends the next. The turn that
// carries `untilText` is the request and is left unanswered here.
async function answerTurns(s, { untilText, maxTurns = 12 } = {}) {
  const answered = new Set()
  // Turns that were already on the wire when this call started belong to an
  // earlier request: answering one again sent a second reply onto a thread
  // the bridge was waiting on for this request, and that reply ended the
  // request turn before the event the caller meant to send (an error frame).
  const baseline = new Map(s.sockets().map((ws) => [ws, ws.userMessages().length]))
  const end = Date.now() + 30_000
  while (Date.now() < end) {
    for (const ws of s.sockets()) {
      const from = baseline.get(ws) ?? 0
      for (const m of ws.userMessages().slice(from)) {
        if (answered.has(m)) continue
        // The turn is marked answered before the check: it is pushed the
        // moment the bridge sends it, and the bridge may not have parked its
        // reader yet. Marked first, the turn the caller gets back is never
        // answered here, so the caller's own event (an error frame) is the
        // first thing that turn sees.
        answered.add(m)
        if (untilText && String(m.text || '').includes(untilText)) {
          await new Promise((r) => setTimeout(r, 10))
          return { ws, tid: m.thread_id, text: m.text }
        }
        ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
        ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
    }
    await tick()
  }
  throw new Error('the request turn never arrived')
}

// A record as the holding account leaves it: its thread, its account, the
// reply it wrote, and why it stopped serving the conversation.
function recordOn(store, key, { account = 'account-a', threadId = '11111111-2222-3333-4444-555555555555', replyText = 'first answer', accountReason, accountError } = {}) {
  store.set(`sess:${sessionKeyScope()}:${key}`, sessionRecord({
    threadId, account, replyKey: '', replyText, callIds: [], accountReason, accountError,
  }))
}

const history = (reply) => [
  { role: 'user', content: 'first request' },
  { role: 'assistant', content: reply },
  { role: 'user', content: 'second request' },
]

test('the policy names are the three New API and CLIProxyAPI use', () => {
  assert.equal(normalizeSessionBinding(undefined), 'quota')
  assert.equal(normalizeSessionBinding(''), 'quota')
  assert.equal(normalizeSessionBinding('quota'), 'quota')
  assert.equal(normalizeSessionBinding('never'), 'never')
  assert.equal(normalizeSessionBinding('strict'), 'never')
  assert.equal(normalizeSessionBinding('off'), 'never')
  assert.equal(normalizeSessionBinding('any'), 'any')
  assert.equal(normalizeSessionBinding('always'), 'any')
  assert.equal(normalizeSessionBinding('nonsense'), 'quota')
})

test('quota carries on a spent or unusable account, never on a transient failure', () => {
  for (const r of ['quota', 'auth', 'model']) assert.equal(bindingAllowsCarry('quota', r), true, r)
  for (const r of ['fail', '', undefined]) assert.equal(bindingAllowsCarry('quota', r), false, String(r))
  for (const r of ['quota', 'auth', 'model', 'fail', '']) assert.equal(bindingAllowsCarry('never', r), false, r)
  for (const r of ['quota', 'auth', 'model', 'fail', '']) assert.equal(bindingAllowsCarry('any', r), true, r)
})

test('the reason is read from the record, then from the words of its last error', () => {
  assert.equal(accountReasonOf({ accountReason: 'quota' }), 'quota')
  assert.equal(accountReasonOf({ accountReason: 'AUTH' }), 'auth')
  assert.equal(accountReasonOf({ accountError: 'Amazon Quick usage limit reached; this account resets in 3h 20m (session window).' }), 'quota')
  assert.equal(accountReasonOf({ accountError: 'signed out; sign in again' }), 'auth')
  assert.equal(accountReasonOf({ accountError: 'model is not supported on this plan' }), 'model')
  assert.equal(accountReasonOf({ accountError: 'socket closed 1006' }), 'fail')
  assert.equal(accountReasonOf({}), '')
  assert.equal(accountReasonOf(null), '')
  // The sentence magpie shows in place of a resting account's own error.
  assert.equal(reasonOfMessage('amps.46bananas (session window: not asked again before 2026-12-21T11:24:00+08:00)'), 'quota')
  assert.equal(reasonOfMessage(''), 'fail')
})

for (const [reason, status, carried] of [
  ['quota', 200, true],
  ['auth', 200, true],
  ['model', 200, true],
  ['fail', 429, false],
  ['', 429, false],
]) {
  test(`under quota a session left for "${reason || 'nothing recorded'}" is ${carried ? 'carried' : 'held'}`, { timeout: 60_000 }, async () => {
    const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-bind-')), 'threads.json') })
    recordOn(store, 'sess-bind', { accountReason: reason || undefined })
    const b = harness('account-b', store, 'quota')
    try {
      // handle() waits on the first item, and the first item waits on a turn
      // being answered here: the request runs while the turns are answered.
      const req = b.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: history('first answer') }, { sessionKey: 'sess-bind' })
      if (!carried) {
        const res = await req
        assert.equal(res.status, 429, 'the request is held, not carried')
        const said = await res.json()
        assert.match(said.error.message, /held by account account-a/)
        assert.ok(b.logs.some((l) => l.includes('keeps it there')), 'the log says why the session stayed')
        assert.ok(!b.sockets().length, 'no device was registered for a held conversation')
        return
      }
      const { ws, tid } = await answerTurns(b, { untilText: 'second request' })
      ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'second answer' } })
      ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
      const out = await (await req).json()
      assert.equal(out.choices[0].message.content, 'second answer')
      assert.ok(b.logs.some((l) => l.includes('is held by another account') && l.includes(`for ${reason}`)), `the carry names the reason: ${b.logs.filter((l) => l.includes('held by')).join(' | ')}`)
      assert.ok(!b.logs.some((l) => l.includes('replaying into a new thread')), 'the history was written as turns, not as one pasted record')
    } finally {
      await b.bridge.close().catch(() => {})
      b.restore()
    }
  })
}

test('never holds a session even when its account is out of allowance', { timeout: 60_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-bind-never-')), 'threads.json') })
  recordOn(store, 'sess-never', { accountReason: 'quota' })
  const b = harness('account-b', store, 'never')
  try {
    const res = await b.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: history('first answer') }, { sessionKey: 'sess-never' })
    assert.equal(res.status, 429)
    assert.match((await res.json()).error.message, /session binding "never"/)
  } finally {
    await b.bridge.close().catch(() => {})
    b.restore()
  }
})

test('any carries a session left after a transient failure', { timeout: 60_000 }, async () => {
  const store = createSessionStore({ file: join(mkdtempSync(join(tmpdir(), 'aqz-bind-any-')), 'threads.json') })
  recordOn(store, 'sess-any', { accountReason: 'fail' })
  const b = harness('account-b', store, 'any')
  try {
    // Not awaited before the turns are answered: handle() waits on the first
    // item, and the first item waits on a turn answered here.
    const res = b.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: history('first answer') }, { sessionKey: 'sess-any' })
    const { ws, tid } = await answerTurns(b, { untilText: 'second request' })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'carried answer' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await (await res).json()).choices[0].message.content, 'carried answer')
  } finally {
    await b.bridge.close().catch(() => {})
    b.restore()
  }
})

// The account that stops serving the conversation writes the reason on its
// own record, so the account the gateway asks next reads it without being
// told anything. A quota stop is the case that matters: that is when a
// conversation moves and is allowed to move.
test('the account that hits its limit records why, and the next account carries on', { timeout: 90_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-bind-mark-')), 'threads.json')
  const store = createSessionStore({ file })
  const a = harness('account-a', store, 'quota')
  let reply
  try {
    const req = a.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'user', content: 'first request' }] }, { sessionKey: 'sess-mark' })
    const { ws, tid } = await answerTurns(a, { untilText: 'first request' })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'first answer' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    reply = (await (await req).json()).choices[0].message
    await new Promise((r) => setTimeout(r, 600))
    // The record this account wrote for the session: read from the store
    // (which is what every bridge on this host reads) as well as from disk.
    const onDisk = () => {
      try {
        const db = JSON.parse(readFileSync(file, 'utf8'))
        return Object.values(db.entries || {}).find((e) => e.account === 'account-a')
      } catch { return null }
    }
    const onStore = () => store.peek(`sess:${sessionKeyScope()}:sess-mark`)
    const before = await until(() => onStore() || onDisk(), 'the first account’s record')
    assert.equal(before.accountReason, undefined, 'a healthy account records no reason')

    // The same account's next turn hits the usage limit. answerTurns leaves
    // the request turn unanswered and the request itself unawaited, so the
    // error frame is the first event that turn sees: the same order a live
    // exhausted account produces (the limit replaces the turn's output).
    const second = a.bridge.handle({
      model: 'smart', stream: false, tools: [tool('Read')],
      messages: [{ role: 'user', content: 'first request' }, reply, { role: 'user', content: 'second request' }],
    }, { sessionKey: 'sess-mark' })
    // The turn text is cut to the frame's budget, so the marker that names it
    // here is the question itself, not the history behind it.
    const turn = await answerTurns(a, { untilText: 'second request' })
    turn.ws.emit({ type: 'error', thread_id: turn.tid, payload: { error_type: 'usage_limit', message: 'usage limit reached' } })
    const held = await second
    // The turn failed on the limit, so the client is told 429, not an empty
    // 200 it would neither show nor retry.
    assert.equal(held.status, 429, 'an exhausted account answers 429')
    // The record must carry the reason: that is what the next account reads.
    const marked = await until(() => { const e = onStore() || onDisk(); return e && e.accountReason ? e : null }, 'the reason on the record')
    assert.equal(marked.accountReason, 'quota', 'the reason the session left is on its record')
    assert.match(String(marked.accountError), /usage limit/)
  } finally {
    await a.bridge.close().catch(() => {})
    a.restore()
  }
  // The gateway asks account B with the same conversation: the record says
  // the session left for its allowance, so under the default it is carried.
  const b = harness('account-b', store, 'quota')
  try {
    // Not awaited before the turns are answered (see the case above).
    const res = b.bridge.handle({
      model: 'smart', stream: false, tools: [tool('Read')],
      messages: [{ role: 'user', content: 'first request' }, reply, { role: 'user', content: 'third request' }],
    }, { sessionKey: 'sess-mark' })
    const { ws, tid } = await answerTurns(b, { untilText: 'third request' })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'third answer' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await (await res).json()).choices[0].message.content, 'third answer')
    assert.ok(b.logs.some((l) => l.includes('held by another account') && l.includes('for quota')), 'the carry names the quota stop')
  } finally {
    await b.bridge.close().catch(() => {})
    b.restore()
  }
})
