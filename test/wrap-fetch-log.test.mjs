// What the plugin's wrapper writes to the host log.
//
// The magpie gateway shows the user only the FINAL error of a failed chain, and
// when every account left is resting it shows a resting account's stored
// refusal in its place (seen 2026-12-17 18:15: a content-filter chain ended in
// the 429 text of the one account that was out of quota). To tell what really
// happened the chain has to be readable from the log, but
//   - the memo's own line ("conversation already stopped by the content filter
//     on another account") was written through opts.log, which hosts do not
//     pass (they hand options over as plain JSON), so it never appeared in
//     app.log: 0 lines in two days of use;
//   - nothing named the account behind an error answer.
//
// Locks: the wrapper logs to stderr when no logger is given; every answer with
// a status of 400 or more names the account by a short hash (never the key
// itself); successes and client aborts (499) are not logged.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFilterMemo } from '../lib/filter-memo.mjs'
import { wrapFetch } from '../index.mjs'

const URL_ = 'http://quick.local/v1/chat/completions'
const body = (extra = {}) => ({ model: 'smart', stream: false, messages: [{ role: 'user', content: 'bl root' }], ...extra })
const post = (b) => [URL_, { method: 'POST', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } }]
const json = (status, error) => () => new Response(JSON.stringify(error ? { error } : { ok: true }), { status, headers: { 'content-type': 'application/json' } })
const KEY = 'someone@example.com'

function harness(res, opts = {}) {
  const logs = []
  const bridge = { handle: async () => res() }
  const fetch = wrapFetch(async () => json(200)(), bridge, { filterMemo: createFilterMemo(), identityKey: KEY, log: (s) => logs.push(s), ...opts })
  return { fetch, logs }
}

test('an error answer names the account by a short hash, never by its key', async () => {
  const h = harness(json(429, { type: 'rate_limit_error', message: 'x' }))
  assert.equal((await h.fetch(...post(body()))).status, 429)
  assert.equal(h.logs.length, 1)
  assert.match(h.logs[0], /^\[native\] account [0-9a-f]{6} answered 429$/)
  assert.ok(!h.logs.join('\n').includes(KEY), 'the account key is not written to the log')
})

test('the same account always gets the same label, another account another one', async () => {
  const label = async (key) => {
    const h = harness(json(502, { message: 'x' }), { identityKey: key })
    await h.fetch(...post(body()))
    return h.logs[0].match(/account ([0-9a-f]{6})/)[1]
  }
  assert.equal(await label('a@example.com'), await label('a@example.com'))
  assert.notEqual(await label('a@example.com'), await label('b@example.com'))
})

test('successes and client aborts are not logged', async () => {
  for (const status of [200, 499]) {
    const h = harness(json(status))
    assert.equal((await h.fetch(...post(body()))).status, status)
    assert.deepEqual(h.logs, [], String(status))
  }
})

test('a conversation answered from the memo logs why and which account answered', async () => {
  const memo = createFilterMemo()
  const first = harness(json(400, { type: 'invalid_request_error', code: 'content_filter', message: 'stopped' }), { filterMemo: memo })
  await first.fetch(...post(body()))
  const second = harness(json(200), { filterMemo: memo })
  const r = await second.fetch(...post(body({ stream: true })))
  assert.equal(r.status, 400)
  assert.equal(second.logs.length, 2)
  assert.match(second.logs[0], /already stopped by the content filter on another account/)
  assert.match(second.logs[1], /^\[native\] account [0-9a-f]{6} answered 400$/)
})

test('without a logger the lines go to stderr, where the host picks them up', async () => {
  const seen = []
  const real = console.error
  console.error = (...a) => seen.push(a.join(' '))
  try {
    const h = harness(json(429, { type: 'rate_limit_error', message: 'x' }), { log: undefined })
    await h.fetch(...post(body()))
  } finally { console.error = real }
  assert.equal(seen.length, 1)
  assert.match(seen[0], /\[native\] account [0-9a-f]{6} answered 429/)
})
