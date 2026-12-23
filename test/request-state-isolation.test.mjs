// What one request leaves behind must be its own: the thread it hands to the
// text path, the session keys it took, and the reason it writes on a record.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore, sessionRecord, sessionKeyScope } from '../lib/sessions.mjs'
import { failureIsAccounts } from '../lib/native.mjs'
import { harness, answerTurns, until, tool } from './helpers/quick-harness.mjs'

const tools = [tool('Read')]
const shared = (sid) => `sess:${sessionKeyScope()}:${sid}`
const user = (content) => ({ role: 'user', content })
const body = (...messages) => ({ model: 'smart', stream: false, tools, messages })

// One answered turn; returns the assistant message the client would resend.
async function firstTurn(h, sid, text) {
  const req = h.bridge.handle(body(user(text)), { sessionKey: sid })
  const { ws, tid } = await answerTurns(h, { untilText: text })
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: `answer to ${text}` } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await req).json()).choices[0].message
  return { reply, tid }
}
const patch = (store, sid, fields) => store.set(shared(sid), { ...store.peek(shared(sid)), ...fields })

test('an older match beside an unplaced record of another account is held, not a crash', { timeout: 40_000 }, async () => {
  const store = createSessionStore()
  const h = harness('account-a', store)
  try {
    const { reply } = await firstTurn(h, 's-1', 'question one')
    store.set(shared('s-1'), sessionRecord({ threadId: '99999999-2222-3333-4444-555555555555', account: 'account-b', deviceId: 'd', nameSig: '', sig: '', sid: 's-1' }))
    const res = await h.bridge.handle(
      body(user('question one'), reply, user('question two'), { role: 'assistant', content: 'answered elsewhere' }, user('question three')),
      { sessionKey: 's-1' })
    assert.equal(res?.status, 429, h.logs.slice(-3).join(' | '))
    assert.match((await res.json()).error.message, /held by account account-b \(no failure recorded\)/)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('two setups failing together each hand over their own thread', { timeout: 60_000 }, async () => {
  const store = createSessionStore()
  let status = 200
  const handed = []
  const h = harness('account-a', store, {
    status: () => status,
    textPath: async ({ sessionKey, options }) => { handed.push([sessionKey, options.replayHint?.threadId]); return new Response('{}') },
  })
  try {
    const one = await firstTurn(h, 's-1', 'alpha question')
    const two = await firstTurn(h, 's-2', 'beta question')
    await h.bridge.close()
    status = 500
    await Promise.all([
      h.bridge.handle(body(user('alpha question'), one.reply, user('alpha next')), { sessionKey: 's-1' }),
      h.bridge.handle(body(user('beta question'), two.reply, user('beta next')), { sessionKey: 's-2' }),
      h.bridge.handle(body(user('a new conversation')), { sessionKey: 's-3' }),
    ])
    assert.deepEqual(handed.sort(), [['s-1', one.tid], ['s-2', two.tid]])
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('a cancelled turn leaves the recorded reason alone', { timeout: 40_000 }, async () => {
  const store = createSessionStore()
  const h = harness('account-a', store)
  try {
    const { reply, tid } = await firstTurn(h, 's-1', 'question one')
    patch(store, 's-1', { accountReason: 'quota', accountError: 'usage limit reached' })
    const ac = new AbortController()
    const req = h.bridge.handle(body(user('question one'), reply, user('question two')), { sessionKey: 's-1', signal: ac.signal })
    await until(() => h.sockets()[0].userMessages().some((m) => m.text.includes('question two')), 'the second turn')
    ac.abort()
    const res = await req
    await res?.text?.().catch(() => {})
    await until(() => store.peek(shared('s-1')), 'the record')
    assert.equal(store.peek(shared('s-1')).accountReason, 'quota')
    assert.equal(store.peek(shared('s-1')).threadId, tid)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('a cancel while the new thread is being opened keeps the earlier record', { timeout: 60_000 }, async () => {
  const store = createSessionStore()
  let texts = 0
  const h = harness('account-b', store, { sessionBinding: 'any', textPath: async () => { texts++; return new Response('{}') } })
  const threadId = '11111111-2222-3333-4444-555555555555'
  store.set(shared('s-1'), sessionRecord({ threadId, account: 'account-a', deviceId: 'd', nameSig: '', sig: '', sid: 's-1', accountReason: 'quota', accountError: 'usage limit reached' }))
  try {
    const ac = new AbortController()
    const req = h.bridge.handle(
      body(user('history one'), { role: 'assistant', content: 'a1' }, user('history two'), { role: 'assistant', content: 'a2' }, user('the request')),
      { sessionKey: 's-1', signal: ac.signal })
    await until(() => h.sockets()[0]?.userMessages().length, 'the priming turn')
    ac.abort()
    const res = await req
    assert.equal(res?.status, 499)
    assert.ok(!h.sockets()[0].userMessages().some((m) => m.text.includes('history one')), 'nothing of the conversation was sent')
    assert.equal(texts, 0, 'nothing is started for a client that left')
    const rec = store.peek(shared('s-1'))
    assert.equal(rec?.threadId, threadId)
    assert.equal(rec?.accountReason, 'quota')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('a plain failure does not replace the allowance reason, and never marks another account', { timeout: 40_000 }, async () => {
  const store = createSessionStore()
  const h = harness('account-a', store)
  try {
    const { reply, tid } = await firstTurn(h, 's-1', 'question one')
    patch(store, 's-1', { accountReason: 'quota', accountError: 'usage limit reached' })
    const req = h.bridge.handle(body(user('question one'), reply, user('question two')), { sessionKey: 's-1' })
    await until(() => h.sockets()[0].userMessages().some((m) => m.text.includes('question two')), 'the second turn')
    // The session moved to another account while this turn ran.
    const other = `sess:${sessionKeyScope()}:s-1`
    h.sockets()[0].emit({ type: 'error', thread_id: tid, payload: { message: 'upstream exploded' } })
    await (await req)?.text?.().catch(() => {})
    assert.equal(store.peek(other).accountReason, 'quota')
    assert.equal(store.peek(other).threadId, tid)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('a refused hand-over leaves the record visible to every other account', { timeout: 40_000 }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'refuse-')), 's.json')
  const a = createSessionStore({ file })
  const threadId = '11111111-2222-3333-4444-555555555555'
  a.set(shared('s-1'), sessionRecord({ threadId, account: 'account-a', deviceId: 'd', nameSig: '', sig: '', sid: 's-1' }))
  a.flush()
  const b = createSessionStore({ file })
  const c = createSessionStore({ file })
  const takes = []
  const h = harness('account-b', { ...b, take: (k) => { takes.push(k); return b.take(k) } })
  try {
    const res = await h.bridge.handle(body(user('q'), { role: 'assistant', content: 'a' }, user('next')), { sessionKey: 's-1' })
    assert.equal(res?.status, 429)
    assert.deepEqual(takes, [], 'refusing takes nothing')
    for (const s of [a, b, c, createSessionStore({ file })]) assert.equal(s.peek(shared('s-1'))?.threadId, threadId)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('which failures are the account\'s', () => {
  const err = (f) => Object.assign(new Error('x'), f)
  assert.equal(failureIsAccounts(err({ kind: 'quota' }), AbortSignal.abort()), true)
  assert.equal(failureIsAccounts(err({ kind: 'auth' })), true)
  assert.equal(failureIsAccounts(err({ kind: 'stream' })), true)
  assert.equal(failureIsAccounts(err({ kind: 'stream' }), AbortSignal.abort()), false)
  assert.equal(failureIsAccounts(err({ kind: 'abort' })), false)
  assert.equal(failureIsAccounts(err({ kind: 'blocked' })), false)
  assert.equal(failureIsAccounts(err({ kind: 'ws', code: 1006 })), false)
  assert.equal(failureIsAccounts(err({ kind: 'ws', code: 1011 })), true)
})

const next = (first, reply, text) => body(user(first), reply, user(text))
const usageLimit = { message: 'usage limit reached', code: 'usage_limit' }

test('another session running out of allowance lets every conversation of the account move', { timeout: 60_000 }, async () => {
  for (const askedAgain of [true, false]) {
    const store = createSessionStore()
    const a = harness('account-a', store)
    try {
      const { reply } = await firstTurn(a, 's-1', 'alpha')
      const other = a.bridge.handle(body(user('beta')), { sessionKey: 's-2' })
      const { ws, tid } = await answerTurns(a, { untilText: 'beta' })
      ws.emit({ type: 'error', thread_id: tid, payload: usageLimit })
      assert.equal((await other).status, 429)
      if (askedAgain) assert.equal((await a.bridge.handle(next('alpha', reply, 'alpha two'), { sessionKey: 's-1' })).status, 429)
      const b = harness('account-b', store)
      try {
        const req = b.bridge.handle(next('alpha', reply, 'alpha two'), { sessionKey: 's-1' })
        const got = await Promise.race([req, answerTurns(b, { untilText: 'alpha two' })])
        assert.ok(got.ws, `account-b serves it (asked again: ${askedAgain}), got ${got.status}`)
        got.ws.emit({ type: 'text_delta', thread_id: got.tid, payload: { delta: 'served' } })
        got.ws.emit({ type: 'message_complete', thread_id: got.tid, payload: {} })
        assert.equal((await req).status, 200)
      } finally { await b.bridge.close().catch(() => {}); b.restore() }
    } finally { await a.bridge.close().catch(() => {}); a.restore() }
  }
})

test('a hand-over that fails gives the records back, one the text path released does not', { timeout: 60_000 }, async () => {
  for (const [name, textPath, kept] of [
    ['throws', async () => { throw new Error('no') }, true],
    ['answers 502', async () => new Response('{}', { status: 502 }), true],
    ['released', async ({ options }) => { options.replayHint.released = true; return new Response('{}', { status: 502 }) }, false],
  ]) {
    const store = createSessionStore(); let status = 200
    const h = harness('account-a', store, { status: () => status, textPath })
    try {
      const { reply, tid } = await firstTurn(h, 's-1', 'alpha')
      await h.bridge.close()
      status = 500
      await h.bridge.handle(next('alpha', reply, 'two'), { sessionKey: 's-1' }).catch(() => {})
      assert.equal(store.peek(shared('s-1'))?.threadId, kept ? tid : undefined, name)
    } finally { await h.bridge.close().catch(() => {}); h.restore() }
  }
})

test('a refused advanced attempt leaves no reason when the smart retry is cancelled', { timeout: 40_000 }, async () => {
  const store = createSessionStore()
  const h = harness('account-a', store)
  try {
    const { reply } = await firstTurn(h, 's-1', 'alpha')
    const ac = new AbortController()
    const req = h.bridge.handle({ ...next('alpha', reply, 'two'), model: 'advanced' }, { sessionKey: 's-1', signal: ac.signal })
    const one = await answerTurns(h, { untilText: 'two' })
    one.ws.emit({ type: 'error', thread_id: one.tid, payload: { message: 'Something went wrong' } })
    await answerTurns(h, { untilText: 'two' })
    ac.abort()
    await (await req)?.text?.().catch(() => {})
    const rec = await until(() => store.peek(shared('s-1')), 'the record')
    assert.ok(!rec.accountReason, String(rec.accountReason))
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('a changed tool set counts as loaded only after its priming turn', { timeout: 40_000 }, async () => {
  const store = createSessionStore()
  const h = harness('account-a', store)
  try {
    const { reply, tid } = await firstTurn(h, 's-1', 'alpha')
    const before = store.peek(shared('s-1')).nameSig
    const again = { ...next('alpha', reply, 'two'), tools: [tool('Read'), tool('Write')] }
    const ac = new AbortController()
    const sent = h.sockets()[0].userMessages().length
    const req = h.bridge.handle(again, { sessionKey: 's-1', signal: ac.signal })
    await until(() => h.sockets()[0].userMessages().length > sent, 'the priming turn')
    ac.abort()
    await (await req)?.text?.().catch(() => {})
    const rec = await until(() => store.peek(shared('s-1')), 'the record')
    assert.equal(rec.threadId, tid)
    assert.equal(rec.nameSig, before)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('an advanced turn that fails after it began is recorded, so another account may take over', { timeout: 60_000 }, async () => {
  const store = createSessionStore()
  const a = harness('account-a', store)
  try {
    const { reply } = await firstTurn(a, 's-1', 'question one')
    const history = [user('question one'), reply, user('question two')]
    const req = a.bridge.handle({ ...body(...history), model: 'advanced' }, { sessionKey: 's-1' })
    // The cut-off is continued once on the same thread; fail that turn too.
    const seen = new Set()
    let res
    req.then((r) => { res = r })
    await until(() => {
      for (const ws of a.sockets()) {
        for (const m of ws.userMessages()) {
          if (seen.has(m) || !/question two|cut off/.test(m.text)) continue
          seen.add(m)
          setTimeout(() => {
            ws.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'Let me look' } })
            ws.emit({ type: 'error', thread_id: m.thread_id, payload: { message: 'Something went wrong' } })
          }, 20)
        }
      }
      return res
    }, 'the failed answer')
    assert.equal(res.status, 502)
    assert.ok(store.peek(shared('s-1')).accountReason, 'the failure is on the record')
  } finally { await a.bridge.close().catch(() => {}); a.restore() }
})

test('a usage window kept from an earlier process ends when the account answers', { timeout: 60_000 }, async () => {
  const store = createSessionStore()
  const first = harness('account-a', store)
  let one
  try {
    one = await firstTurn(first, 's-1', 'question one')
    const req = first.bridge.handle(body(user('other question')), { sessionKey: 's-2' })
    const { ws, tid } = await answerTurns(first, { untilText: 'other question' })
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'usage limit reached', code: 'usage_limit' } })
    assert.equal((await req).status, 429)
  } finally { await first.bridge.close().catch(() => {}); first.restore() }
  const window = store.findEntry((e) => e.threadId === 'usage-window')
  assert.ok(Number(window.entry.accountError) > 0)
  const again = harness('account-a', store)
  try {
    const req = again.bridge.handle(body(user('question one'), one.reply, user('question two')), { sessionKey: 's-1' })
    const { ws, tid } = await answerTurns(again, { untilText: 'question two' })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'fine' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await req).status, 200)
    assert.equal(store.peek(window.key).accountError, '0')
  } finally { await again.bridge.close().catch(() => {}); again.restore() }
})

test('a result turn that fails after a tool change leaves the old tool set on the record', { timeout: 60_000 }, async () => {
  const store = createSessionStore()
  const h = harness('account-a', store)
  try {
    const { tid } = await firstTurn(h, 's-1', 'question one')
    const wire = `quickway__${createHash('sha256').update('Read').digest('hex').slice(0, 16)}_Read`
    const prior = [user('question one'), { role: 'assistant', content: 'answer to question one' }, user('question two')]
    const asked = h.bridge.handle(body(...prior), { sessionKey: 's-1' })
    const { ws } = await answerTurns(h, { untilText: 'question two' })
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c1', tool_name: wire, arguments: {} } })
    const call = (await (await asked).json()).choices[0].message
    assert.equal(call.tool_calls?.length, 1)
    const before = store.peek(shared('s-1')).nameSig
    const results = () => h.sockets().flatMap((s) => s.frames.filter((f) => f.type === 'tool_result'))
    const n = results().length
    const req = h.bridge.handle({
      ...body(...prior, call, { role: 'tool', tool_call_id: call.tool_calls[0].id, content: 'file text' }),
      tools: [tool('Read'), tool('Write')],
    }, { sessionKey: 's-1' })
    await until(() => results().length > n, 'the result frame')
    await new Promise((r) => setTimeout(r, 30))
    h.sockets().at(-1).emit({ type: 'error', thread_id: tid, payload: { message: 'upstream exploded' } })
    await req
    const wrong = store.findEntry((e) => e.threadId === tid && e.nameSig !== before)
    assert.equal(wrong?.entry.nameSig, undefined)
    assert.equal(store.peek(shared('s-1'))?.nameSig, before)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})
