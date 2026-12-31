// The record of used-up accounts (lib/quota-board.mjs) on its own: what sets
// and ends a window, and how long a request can be made to wait for it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createQuotaBoard } from '../lib/quota-board.mjs'

const MIN = 60_000
const out = (minutes = 300) => ({ session: { exhausted: true, resumeInMinutes: minutes }, monthly: null })
const fine = { session: { exhausted: false }, monthly: null }
const settle = () => new Promise((r) => setTimeout(r, 20))

/** `usage(key)` answers a lookup; `at` is the clock. */
function board(keys, usage, extra = {}) {
  const w = { at: 1_000 * MIN, asked: [], now: 0, most: 0 }
  const b = createQuotaBoard({
    accounts: () => keys,
    sessionOf: (key) => key,
    now: () => w.at,
    probe: async (key) => {
      w.asked.push(key)
      w.now++; w.most = Math.max(w.most, w.now)
      try { return await usage(key) } finally { w.now-- }
    },
    ...extra,
  })
  return Object.assign(w, { of: (key) => b.account(key) })
}

test('one refused account looks up only itself, the second one all others', async () => {
  const w = board(['a', 'b', 'c', 'd'], () => out())
  await w.of('a').mark()
  await settle()
  assert.deepEqual(w.asked, ['a'])
  await w.of('b').mark()
  await settle()
  assert.deepEqual([...w.asked].sort(), ['a', 'b', 'c', 'd'])
  assert.ok(await w.of('d').left())
})

test('the same account refused twice does not have the others looked up', async () => {
  const w = board(['a', 'b'], () => out())
  await w.of('a').mark()
  w.at += MIN
  await w.of('a').mark()
  await settle()
  assert.ok(!w.asked.includes('b'))
})

test('many accounts are looked up side by side, but not all at once', async () => {
  const keys = Array.from({ length: 60 }, (_, i) => `k${i}`)
  const w = board(keys, async () => { await new Promise((r) => setTimeout(r, 5)); return out() })
  await w.of('k0').mark()
  await w.of('k1').mark()
  for (const k of keys) assert.ok(await w.of(k).left(), k)
  assert.equal(w.asked.length, 60)
  assert.ok(w.most > 4 && w.most <= 14, String(w.most))
})

test('an account is back when its buckets have capacity, although its window still ran', async () => {
  let spent = true
  const w = board(['a', 'b'], () => (spent ? out() : fine))
  await w.of('a').mark()
  assert.ok(await w.of('a').left())
  spent = false
  w.at += 31 * MIN
  assert.equal(await w.of('a').left(), null)
})

test('a window ends on its own at the reset', async () => {
  const w = board(['a'], () => out(20))
  await w.of('a').mark()
  w.at += 21 * MIN
  assert.equal(await w.of('a').left(), null)
  assert.equal(w.asked.length, 1)
})

test('a lookup that fails neither ends a window nor starts one', async () => {
  let usage = out()
  const w = board(['a', 'b', 'c'], (key) => (key === 'c' ? { error: 'no' } : usage))
  await w.of('a').mark()
  await w.of('b').mark()
  await settle()
  assert.equal(await w.of('c').left(), null)
  usage = { error: 'no' }
  w.at += 31 * MIN
  assert.ok(await w.of('a').left())
})

test('lookups that never answer cost one wait, not one for every account', { timeout: 15_000 }, async () => {
  let hang = false
  const keys = ['a', 'b', 'c', 'd']
  const w = board(keys, () => (hang ? new Promise(() => {}) : out()))
  await w.of('a').mark()
  await w.of('b').mark()
  await settle()
  hang = true
  w.at += 31 * MIN
  const from = Date.now()
  for (const k of keys) assert.ok(await w.of(k).left(), k)
  assert.ok(Date.now() - from < 6_000, String(Date.now() - from))
})

test('a client that leaves is not held by a lookup', { timeout: 15_000 }, async () => {
  let hang = false
  const w = board(['a'], () => (hang ? new Promise(() => {}) : out()))
  await w.of('a').mark()
  hang = true
  w.at += 31 * MIN
  const gone = new AbortController()
  const from = Date.now()
  setTimeout(() => gone.abort(), 20)
  await w.of('a').left(gone.signal)
  assert.ok(Date.now() - from < 2_000)
})
