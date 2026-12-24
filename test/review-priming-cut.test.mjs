// A review thread is only kept when every part of the policy was stored in it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { FakeSocket, installFakes, fakeOutpost, until } from './helpers/fake-quick-socket.mjs'

const policy = 'You are a security monitor for autonomous AI coding agents.\nRespond <block>yes</block> or <block>no</block>.\n'
  + 'RULE: never allow rm -rf.\n'.repeat(5000)
const body = { model: 'smart', messages: [{ role: 'system', content: policy }, { role: 'user', content: '<transcript>\nrm -rf /\n</transcript>' }] }
const isPart = (m) => m.text.startsWith('<<<SECURITY')

// Runs one review; `end` answers each priming part.
async function review(identity, end) {
  let done = false
  let n = FakeSocket.all.flatMap((s) => s.userMessages()).length
  const sent = []
  const pending = handleChatCompletions({ body, outpostMgr: { ensure: async () => fakeOutpost() }, options: { identity } })
  pending.then(() => { done = true })
  await until(() => {
    const all = FakeSocket.all.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
    if (all.length > n) {
      const { ws, m } = all[n++]
      sent.push(m)
      if (isPart(m)) end(ws, m, sent.length)
      else ws.say(m.thread_id, '<block>no</block>')
    }
    return done
  }, 'the review to finish')
  return { res: await pending, sent }
}

const stored = (ws, m) => ws.say(m.thread_id, 'stored')

for (const type of ['stream_ended', 'turn_aborted']) {
  for (const cutPart of [1, 2]) {
    test(`priming part ${cutPart} ended by ${type} fails the review and the thread is not used again`, { timeout: 4_000 }, async () => {
      const restore = installFakes()
      try {
        const identity = `cut-${type}-${cutPart}`
        const first = await review(identity, (ws, m, i) => (i === cutPart
          ? ws.emit({ type, thread_id: m.thread_id, payload: {} })
          : stored(ws, m)))
        assert.equal(first.res.status, 502)
        assert.equal(first.sent.filter((m) => !isPart(m)).length, 0, 'no transcript is reviewed against part of the policy')

        const second = await review(identity, stored)
        assert.equal(second.res.status, 200)
        const parts = second.sent.filter(isPart)
        assert.equal((parts.map((m) => m.text).join('').match(/never allow rm -rf/g) ?? []).length, 5000)
        assert.notEqual(second.sent.at(-1).thread_id, first.sent[0].thread_id)
      } finally { restore() }
    })
  }
}
