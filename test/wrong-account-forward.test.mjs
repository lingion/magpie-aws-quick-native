// A request the gateway sent to an account that does not hold its thread.
//
// Every sub-agent of one client session carries the same session id, and the
// gateway picks an account by that id alone. Two sub-agents whose threads live
// on two accounts therefore pull each other's requests to the wrong one. The
// holding account was healthy the whole time, yet every account asked answered
// 429 "held by account …", until the client gave up with "exceeded retry
// limit" (live 2026-12-23 23:06 and 23:30, 28 s of refusals).
//
// Locks:
//   - the request runs on the account that holds the thread, as one more turn
//     of that thread, whichever account the gateway asked;
//   - a holder that cannot serve (allowance, connection limit) or is not
//     loaded in this process leaves the conversation to the asked account;
//   - `never` still keeps the conversation where it is;
//   - a failing holder is not asked again by every account of the chain.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore, sessionRecord, sessionKeyScope, accountFingerprint } from '../lib/sessions.mjs'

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

// Several accounts in one process, as the host runs them: every bridge has its
// own store instance on the one shared file, and finds the others by account.
function installation(accounts, { sessionBinding = 'quota', textPath = {}, now } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'aqz-wrong-')), 'threads.json')
  const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket }
  const all = []
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = class extends FakeSocket { constructor(url) { super(url); all.push(this) } }
  const peers = new Map()
  const out = { file, peers, store: createSessionStore({ file }) }
  for (const name of accounts) {
    const logs = []
    let down = null
    const bridge = createNativeBridge({
      backend: { session: async () => {
        if (down) throw down
        return { tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: `${name}.example`, actor_arn: '' }
      } },
      sessions: createSessionStore({ file }),
      identity: name,
      sessionBinding,
      textPath: textPath[name],
      peer: (account) => peers.get(account),
      log: (l) => { logs.push(l) },
      ...(now ? { now } : {}),
    })
    peers.set(accountFingerprint(name), bridge)
    out[name] = { bridge, logs, sockets: () => all.filter((s) => s.url.includes(`${name}.example`)), fail: (e) => { down = e } }
  }
  out.end = async () => {
    await Promise.allSettled([...accounts].map((n) => out[n].bridge.close()))
    Object.assign(globalThis, real)
  }
  return out
}

const ask = (messages, extra = {}) => ({ model: 'smart', stream: false, tools: [tool('Read')], messages, ...extra })
const say = ({ ws, tid }, text) => {
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}

// One whole turn of a sub-agent on `at`: its first request, answered.
async function firstTurn(at, key, question, answer) {
  const req = at.bridge.handle(ask([{ role: 'user', content: question }]), { sessionKey: key })
  const turn = await answerTurns(at, { untilText: question })
  say(turn, answer)
  const res = await req
  assert.equal(res.status, 200)
  const reply = (await res.json()).choices[0].message
  await new Promise((r) => setTimeout(r, 600))
  return { tid: turn.tid, history: (next) => [{ role: 'user', content: question }, reply, { role: 'user', content: next }] }
}

test('a sub-agent sent to the wrong account goes on in its own thread, with no 429', { timeout: 60_000 }, async () => {
  const w = installation(['account-a', 'account-b'])
  try {
    const one = await firstTurn(w['account-a'], 's#agent1', 'audit the parser', 'parser read')
    const two = await firstTurn(w['account-b'], 's#agent2', 'audit the printer', 'printer read')
    const before = w['account-b'].sockets().flatMap((s) => s.userMessages()).length
    // The gateway moved the session to B with agent2: agent1 arrives there.
    const req = w['account-b'].bridge.handle(ask(one.history('now fix the parser')), { sessionKey: 's#agent1' })
    const turn = await answerTurns(w['account-a'], { untilText: 'now fix the parser' })
    assert.equal(turn.tid, one.tid, 'the same thread goes on')
    assert.ok(!turn.text.includes('parser read'), 'its history is not written again')
    say(turn, 'parser fixed')
    const res = await req
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'parser fixed')
    assert.equal(w['account-b'].sockets().flatMap((s) => s.userMessages()).length, before, 'nothing was sent on the account that was asked')
    // And the other way round, at the same time as nothing else.
    const back = w['account-a'].bridge.handle(ask(two.history('now fix the printer')), { sessionKey: 's#agent2' })
    const t2 = await answerTurns(w['account-b'], { untilText: 'now fix the printer' })
    assert.equal(t2.tid, two.tid)
    say(t2, 'printer fixed')
    assert.equal((await back).status, 200)
  } finally { await w.end() }
})

test('a streamed answer and its tool call reach the client through the asked account', { timeout: 60_000 }, async () => {
  const w = installation(['account-a', 'account-b'])
  try {
    const one = await firstTurn(w['account-a'], 's#agent1', 'audit the parser', 'parser read')
    const req = w['account-b'].bridge.handle(ask(one.history('stream it'), { stream: true }), { sessionKey: 's#agent1' })
    const turn = await answerTurns(w['account-a'], { untilText: 'stream it' })
    say(turn, 'streamed words')
    const res = await req
    assert.match(res.headers.get('content-type'), /event-stream/)
    const text = await res.text()
    assert.match(text, /streamed words/)
    assert.match(text, /\[DONE\]/)
  } finally { await w.end() }
})

test('a client that cancels is answered 499 and nothing is carried', { timeout: 60_000 }, async () => {
  const w = installation(['account-a', 'account-b'])
  try {
    const one = await firstTurn(w['account-a'], 's#agent1', 'audit the parser', 'parser read')
    const gone = new AbortController()
    const req = w['account-b'].bridge.handle(ask(one.history('never mind')), { sessionKey: 's#agent1', signal: gone.signal })
    await answerTurns(w['account-a'], { untilText: 'never mind' })
    gone.abort()
    assert.equal((await req).status, 499)
    assert.equal(w['account-b'].sockets().length, 0)
    assert.equal(w.store.peek(`sess:${sessionKeyScope()}:s#agent1`)?.account, accountFingerprint('account-a'), 'the record still names its account')
  } finally { await w.end() }
})

test('a holder that is out of its allowance leaves the conversation to the asked account', { timeout: 60_000 }, async () => {
  const w = installation(['account-a', 'account-b'])
  try {
    const one = await firstTurn(w['account-a'], 's#agent1', 'audit the parser', 'parser read')
    const req = w['account-b'].bridge.handle(ask(one.history('go on')), { sessionKey: 's#agent1' })
    const turn = await answerTurns(w['account-a'], { untilText: 'go on' })
    turn.ws.emit({ type: 'error', thread_id: turn.tid, payload: { error_type: 'usage_limit', message: 'usage limit reached' } })
    const here = await answerTurns(w['account-b'], { untilText: 'go on' })
    say(here, 'carried')
    const res = await req
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'carried')
  } finally { await w.end() }
})

// The holder's own answer is scripted from here on: what is under test is what
// the asked account makes of it.
const held = async (w, key) => {
  const k = `sess:${sessionKeyScope()}:${key}`
  w.store.set(k, sessionRecord({
    threadId: '11111111-2222-3333-4444-555555555555', account: 'account-x', replyKey: '', replyText: 'first answer', callIds: [],
  }))
  // Written a moment later; the asked account reads it from the file.
  await until(() => createSessionStore({ file: w.file }).has(k), 'the record on disk')
}
const past = (next) => [{ role: 'user', content: 'first request' }, { role: 'assistant', content: 'first answer' }, { role: 'user', content: next }]
const answering = (res) => { const peer = { asked: 0, serveHeld: async () => { peer.asked++; return res() } }; return peer }
const status = (code, message = 'x') => () => ({ res: new Response(JSON.stringify({ error: { message } }), { status: code }) })

for (const code of [401, 429]) {
  test(`a holder that answers ${code} leaves the conversation to the asked account`, { timeout: 60_000 }, async () => {
    const w = installation(['account-b'])
    await held(w, 'k')
    w.peers.set('account-x', answering(status(code)))
    try {
      const req = w['account-b'].bridge.handle(ask(past('go on')), { sessionKey: 'k' })
      say(await answerTurns(w['account-b'], { untilText: 'go on' }), 'carried')
      assert.equal((await req).status, 200)
      assert.equal(w.peers.get('account-x').asked, 1)
    } finally { await w.end() }
  })
}

test('a holder this process does not run leaves the conversation to the asked account', { timeout: 60_000 }, async () => {
  const w = installation(['account-b'])
  await held(w, 'k')
  try {
    const req = w['account-b'].bridge.handle(ask(past('go on')), { sessionKey: 'k' })
    say(await answerTurns(w['account-b'], { untilText: 'go on' }), 'carried')
    assert.equal((await req).status, 200)
  } finally { await w.end() }
})

test('under never the holder still gets the request, and its refusal is not passed off as the asked account’s', { timeout: 60_000 }, async () => {
  const w = installation(['account-b'], { sessionBinding: 'never' })
  await held(w, 'k')
  try {
    const gone = await w['account-b'].bridge.handle(ask(past('go on')), { sessionKey: 'k' })
    assert.equal(gone.status, 429)
    assert.match((await gone.json()).error.message, /session binding "never"/)
    // The gateway reads "resets in" and Retry-After as facts about the account
    // it asked, and would rest a healthy one for the holder's window.
    for (const code of [401, 429]) {
      const x = answering(() => ({ res: new Response(JSON.stringify({ error: { message: 'this account resets in 3h' } }), { status: code, headers: { 'retry-after': '10800' } }) }))
      w.peers.set('account-x', x)
      const refused = await w['account-b'].bridge.handle(ask(past('go on')), { sessionKey: 'k' })
      assert.equal(x.asked, 1)
      assert.equal(refused.status, 429)
      assert.notEqual(refused.headers.get('retry-after'), '10800')
      assert.match((await refused.json()).error.message, /session binding "never"/)
    }
    assert.equal(w['account-b'].sockets().length, 0)
  } finally { await w.end() }
})

test('a failing holder is asked once for the whole chain, then again later', { timeout: 60_000 }, async () => {
  let t = Date.now()
  const w = installation(['account-b', 'account-c'], { now: () => t })
  await held(w, 'chain')
  const x = answering(status(502, 'upstream broke'))
  w.peers.set('account-x', x)
  try {
    const send = (n) => w[n].bridge.handle(ask(past('go on')), { sessionKey: 'chain' })
    assert.equal((await send('account-b')).status, 502)
    assert.equal((await send('account-c')).status, 429)
    assert.equal((await send('account-b')).status, 429)
    assert.equal(x.asked, 1)
    t += 60_000
    assert.equal((await send('account-c')).status, 502)
    assert.equal(x.asked, 2)
  } finally { await w.end() }
})

test('a conversation that moved again meanwhile is never passed round in a circle', { timeout: 60_000 }, async () => {
  const w = installation(['account-b'])
  await held(w, 'k')
  const x = answering(() => ({ moved: true }))
  w.peers.set('account-x', x)
  try {
    assert.equal((await w['account-b'].bridge.handle(ask(past('go on')), { sessionKey: 'k' })).status, 429)
    assert.ok(x.asked <= 2)
  } finally { await w.end() }
})

test('a holder whose setup fails answers through its own text path, not the asked account’s', { timeout: 60_000 }, async () => {
  const seen = []
  const w = installation(['account-a', 'account-b'], { textPath: { 'account-a': async (args) => { seen.push(args); return new Response('{"ok":1}', { status: 200 }) } } })
  try {
    const one = await firstTurn(w['account-a'], 's#agent1', 'audit the parser', 'parser read')
    await w['account-a'].bridge.close()
    w['account-a'].fail(new Error('network down'))
    const res = await w['account-b'].bridge.handle(ask(one.history('go on')), { sessionKey: 's#agent1' })
    assert.equal(res?.status, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].sessionKey, 's#agent1')
    assert.equal(w['account-b'].sockets().length, 0)
  } finally { await w.end() }
})

test('a holder that has answered since its failure is asked again at once', { timeout: 60_000 }, async () => {
  const w = installation(['account-a', 'account-b'], { now: () => 1_800_000_000_000 })
  try {
    const one = await firstTurn(w['account-a'], 's#agent1', 'audit the parser', 'parser read')
    const failing = w['account-b'].bridge.handle(ask(one.history('go on')), { sessionKey: 's#agent1' })
    const bad = await answerTurns(w['account-a'], { untilText: 'go on' })
    bad.ws.emit({ type: 'thinking_delta', thread_id: bad.tid, payload: { delta: 'hm' } })
    bad.ws.emit({ type: 'error', thread_id: bad.tid, payload: { error_type: 'internal', message: 'stream broke' } })
    assert.ok((await failing).status >= 500)
    const send = async (at, text) => {
      const req = w[at].bridge.handle(ask(one.history(text)), { sessionKey: 's#agent1' })
      const early = await Promise.race([req, answerTurns(w['account-a'], { untilText: text })])
      if (early instanceof Response) return early
      say(early, 'recovered')
      return req
    }
    assert.equal((await send('account-a', 'try again')).status, 200)
    await new Promise((r) => setTimeout(r, 600))
    assert.equal((await send('account-b', 'and the next step')).status, 200)
  } finally { await w.end() }
})

test('a model the holder does not serve is carried on in the same request', { timeout: 60_000 }, async () => {
  const w = installation(['account-a', 'account-b'])
  try {
    const one = await firstTurn(w['account-a'], 's#agent1', 'audit the parser', 'parser read')
    const req = w['account-b'].bridge.handle(ask(one.history('go on')), { sessionKey: 's#agent1' })
    const turn = await answerTurns(w['account-a'], { untilText: 'go on' })
    turn.ws.emit({ type: 'thinking_delta', thread_id: turn.tid, payload: { delta: 'hm' } })
    turn.ws.emit({ type: 'error', thread_id: turn.tid, payload: { error_type: 'invalid', message: 'model is not supported on this account' } })
    const here = await Promise.race([req, answerTurns(w['account-b'], { untilText: 'go on' })])
    assert.ok(!(here instanceof Response), `answered ${here.status} instead of carrying on`)
    say(here, 'carried')
    assert.equal((await req).status, 200)
  } finally { await w.end() }
})

test('under any a healthy holder keeps its thread, and any failure of it is carried on', { timeout: 60_000 }, async () => {
  const w = installation(['account-b'], { sessionBinding: 'any' })
  try {
    await held(w, 'k')
    const x = answering(() => ({ res: new Response('{"ok":1}', { status: 200 }) }))
    w.peers.set('account-x', x)
    assert.equal((await w['account-b'].bridge.handle(ask(past('go on')), { sessionKey: 'k' })).status, 200)
    assert.equal(x.asked, 1)
    assert.equal(w['account-b'].sockets().length, 0)
    for (const [key, reply] of [['k5', status(502, 'upstream broke')], ['km', () => ({ moved: true })]]) {
      await held(w, key)
      w.peers.set('account-x', answering(reply))
      const req = w['account-b'].bridge.handle(ask(past(`go on ${key}`)), { sessionKey: key })
      const turn = await Promise.race([req, answerTurns(w['account-b'], { untilText: `go on ${key}` })])
      assert.ok(!(turn instanceof Response), `${key}: answered ${turn.status} instead of carrying on`)
      say(turn, 'carried')
      assert.equal((await req).status, 200)
    }
  } finally { await w.end() }
})

test('under never too, a failing holder is asked once for the whole chain', { timeout: 60_000 }, async () => {
  const w = installation(['account-b', 'account-c'], { sessionBinding: 'never', now: () => 1_800_000_000_000 })
  await held(w, 'chain')
  const x = answering(status(502, 'upstream broke'))
  w.peers.set('account-x', x)
  try {
    const send = (n) => w[n].bridge.handle(ask(past('go on')), { sessionKey: 'chain' })
    assert.equal((await send('account-b')).status, 502)
    assert.equal((await send('account-c')).status, 429)
    assert.equal((await send('account-b')).status, 429)
    assert.equal(x.asked, 1)
  } finally { await w.end() }
})

for (const sessionBinding of ['quota', 'never']) {
  test(`a holder that failed on a thread it had just opened is not asked again by the next account (${sessionBinding})`, { timeout: 60_000 }, async () => {
    const w = installation(['account-a', 'account-b', 'account-c'], { sessionBinding, now: () => 1_800_000_000_000 })
    try {
      const one = await firstTurn(w['account-a'], 's', 'audit the parser', 'parser read')
      // The client's history does not hold the reply the record is about, so
      // the holder writes it into a new thread.
      const other = [{ role: 'user', content: 'audit the parser' }, { role: 'assistant', content: 'a different reply' }, { role: 'user', content: 'go on now' }]
      const failing = w['account-b'].bridge.handle(ask(other), { sessionKey: 's' })
      const turn = await answerTurns(w['account-a'], { untilText: 'go on now' })
      assert.notEqual(turn.tid, one.tid, 'the case needs a new thread')
      turn.ws.emit({ type: 'thinking_delta', thread_id: turn.tid, payload: { delta: 'hm' } })
      turn.ws.emit({ type: 'error', thread_id: turn.tid, payload: { error_type: 'internal', message: 'stream broke' } })
      assert.ok((await failing).status >= 500)
      const next = await Promise.race([
        w['account-c'].bridge.handle(ask(other), { sessionKey: 's' }),
        answerTurns(w['account-a'], { untilText: 'go on now' }).then(() => 'asked again'),
      ])
      assert.equal(next.status, 429, String(next))
    } finally { await w.end() }
  })
}

test('a holder that recovers through its text path is asked again at once', { timeout: 60_000 }, async () => {
  let answer = 502
  let asked = 0
  let store
  const w = installation(['account-a', 'account-b'], {
    now: () => 1_800_000_000_000,
    textPath: { 'account-a': async ({ options }) => {
      asked++
      // The text handler goes on in the thread it was handed.
      if (answer === 200) for (const [k, e] of options.replayHint.records) store.set(k, e)
      if (answer === 200) store.flush()
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'by text' } }] }), { status: answer })
    } },
  })
  store = w.store
  try {
    const one = await firstTurn(w['account-a'], 's', 'audit the parser', 'parser read')
    await w['account-a'].bridge.close()
    w['account-a'].fail(new Error('device setup broke'))
    const send = (n) => w[n].bridge.handle(ask(one.history('go on')), { sessionKey: 's' })
    assert.equal((await send('account-b')).status, 502)
    assert.equal((await send('account-b')).status, 429)
    answer = 200
    assert.equal((await send('account-a')).status, 200)
    const before = asked
    assert.equal((await send('account-b')).status, 200)
    assert.equal(asked, before + 1)
  } finally { await w.end() }
})

test('when the accounts here cannot be read, the conversation stays where it is', { timeout: 60_000 }, async () => {
  const w = installation(['account-b'])
  await held(w, 'unread')
  w.peers.get = () => { throw new Error('EMFILE: too many open files') }
  try {
    const res = await w['account-b'].bridge.handle(ask(past('go on')), { sessionKey: 'unread' })
    assert.equal(res.status, 429)
    assert.equal(w['account-b'].sockets().length, 0, 'nothing is replayed')
  } finally { await w.end() }
})
