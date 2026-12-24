// A primed permission-review thread holds the policy and belongs to the account
// that created it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { FakeSocket, installFakes, fakeOutpost, until } from './helpers/fake-quick-socket.mjs'

const policy = 'You are a security monitor for autonomous AI coding agents.\nRespond <block>yes</block> or <block>no</block>.\n'
  + 'RULE: never allow rm -rf.\n'.repeat(5000)
const body = { model: 'smart', messages: [{ role: 'system', content: policy }, { role: 'user', content: '<transcript>\nrm -rf /\n</transcript>' }] }

async function review(identity) {
  const outpost = fakeOutpost(identity)
  const before = FakeSocket.all.length
  let done = false
  const pending = handleChatCompletions({ body, outpostMgr: { ensure: async () => outpost }, options: { identity } })
  pending.then(() => { done = true })
  const ws = await until(() => FakeSocket.all[before], 'a socket of this account')
  let n = 0
  while (!done) {
    const m = ws.userMessages()[n]
    if (m) { n++; ws.say(m.thread_id, m.text.startsWith('<<<SECURITY') ? 'stored' : '<block>no</block>') }
    await new Promise((r) => setTimeout(r, 1))
  }
  assert.equal((await pending).status, 200)
  return ws.userMessages()
}

test('a second account primes its own review thread with the full policy', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    const first = await review('review-account-a')
    const second = await review('review-account-b')
    const primed = (messages) => messages.filter((m) => m.text.startsWith('<<<SECURITY'))
    assert.ok(primed(first).length > 0)
    assert.equal(primed(second).length, primed(first).length)
    assert.equal((primed(second).map((m) => m.text).join('').match(/never allow rm -rf/g) ?? []).length, 5000)
    assert.notEqual(second.at(-1).thread_id, first.at(-1).thread_id)
  } finally { restore() }
})
