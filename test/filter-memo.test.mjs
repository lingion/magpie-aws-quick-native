// The gateway retries a failed call on every aws-quick account, whatever status
// the plugin answers (400 included). When Quick's content filter stops a
// conversation it stops it on every account, so each retry used to spend
// ~20 s really running the model only to be stopped again: 16 tries, almost
// 9 minutes, no byte to the client. Once one account has been stopped by the
// filter, the same conversation must fail at once on every other account.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conversationKey, createFilterMemo } from '../lib/filter-memo.mjs'
import { wrapFetch } from '../index.mjs'

const URL_ = 'http://quick.local/v1/chat/completions'
const msgs = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'bl root' },
]
const body = (extra = {}) => ({ model: 'smart', stream: false, messages: msgs, ...extra })
const post = (b) => [URL_, { method: 'POST', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } }]

const filterRes = () => new Response(JSON.stringify({
  error: { type: 'invalid_request_error', code: 'content_filter', message: "Amazon Quick content filter stopped this reply" },
}), { status: 400, headers: { 'content-type': 'application/json' } })
const otherRes = () => new Response(JSON.stringify({
  error: { type: 'invalid_request_error', code: 400, message: 'bad request' },
}), { status: 400, headers: { 'content-type': 'application/json' } })
const okRes = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })

function harness({ bridgeRes = null, upstreamRes = okRes, memo } = {}) {
  const calls = { bridge: 0, upstream: 0 }
  const bridge = { handle: async () => { calls.bridge++; return typeof bridgeRes === 'function' ? bridgeRes() : bridgeRes } }
  const upstream = async () => { calls.upstream++; return upstreamRes() }
  const logs = []
  const fetch = wrapFetch(upstream, bridge, { filterMemo: memo, log: (s) => logs.push(s) })
  return { fetch, calls, logs }
}

test('conversationKey: same messages give the same key, other fields are ignored', () => {
  assert.equal(conversationKey(body()), conversationKey(body({ stream: true, model: 'advanced', temperature: 1 })))
  assert.notEqual(conversationKey(body()), conversationKey({ messages: [...msgs, { role: 'user', content: 'again' }] }))
  assert.equal(conversationKey({}), null)
  assert.equal(conversationKey({ messages: [] }), null)
})

test('memo forgets a conversation after the TTL and keeps at most max entries', () => {
  let t = 0
  const memo = createFilterMemo({ ttlMs: 1000, max: 2, now: () => t })
  memo.remember('a')
  assert.equal(memo.seen('a'), true)
  t = 1001
  assert.equal(memo.seen('a'), false)
  memo.remember('a'); memo.remember('b'); memo.remember('c')
  assert.equal(memo.seen('a'), false, 'oldest entry evicted')
  assert.equal(memo.seen('b'), true)
  assert.equal(memo.seen('c'), true)
  assert.equal(memo.seen(null), false)
})

test('native filter stop on one account: the same conversation fails at once on the next account', async () => {
  const memo = createFilterMemo()
  const a = harness({ bridgeRes: filterRes, memo })
  const r1 = await a.fetch(...post(body()))
  assert.equal(r1.status, 400)
  assert.equal((await r1.json()).error.code, 'content_filter', 'caller can still read the original body')

  const b = harness({ bridgeRes: okRes, memo }) // another account's fetch, same process
  const r2 = await b.fetch(...post(body({ stream: true })))
  assert.equal(r2.status, 400)
  const j = await r2.json()
  assert.equal(j.error.code, 'content_filter')
  assert.equal(j.error.type, 'invalid_request_error')
  assert.match(j.error.message, /content filter/)
  assert.match(j.error.message, /其他账号|another account/)
  assert.deepEqual(b.calls, { bridge: 0, upstream: 0 }, 'model is not run again')
  assert.ok(b.logs.some((s) => /content filter/.test(s)))
})

test('text-path filter stop (bridge declined, upstream 400 content_filter) is remembered too', async () => {
  const memo = createFilterMemo()
  const a = harness({ bridgeRes: null, upstreamRes: filterRes, memo })
  assert.equal((await a.fetch(...post(body()))).status, 400)
  const b = harness({ bridgeRes: null, upstreamRes: okRes, memo })
  const r = await b.fetch(...post(body()))
  assert.equal(r.status, 400)
  assert.deepEqual(b.calls, { bridge: 0, upstream: 0 })
})

test('other 400s are not remembered, and a different conversation is not affected', async () => {
  const memo = createFilterMemo()
  const a = harness({ bridgeRes: null, upstreamRes: otherRes, memo })
  assert.equal((await a.fetch(...post(body()))).status, 400)
  const b = harness({ bridgeRes: null, upstreamRes: okRes, memo })
  assert.equal((await b.fetch(...post(body()))).status, 200)

  const c = harness({ bridgeRes: filterRes, memo })
  await c.fetch(...post(body()))
  const d = harness({ bridgeRes: okRes, memo })
  const r = await d.fetch(...post({ messages: [...msgs, { role: 'user', content: 'rephrased' }] }))
  assert.equal(r.status, 200)
  assert.equal(d.calls.bridge, 1)
})

test('non chat-completions requests pass straight through', async () => {
  const memo = createFilterMemo()
  memo.remember(conversationKey(body()))
  const a = harness({ memo })
  const r = await a.fetch('http://quick.local/v1/models', { method: 'GET' })
  assert.equal(r.status, 200)
  assert.equal(a.calls.upstream, 1)
})
