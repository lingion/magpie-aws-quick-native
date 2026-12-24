// A usage limit on the text path is an error: not retried on the same account,
// and never handed to the client as a reply.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions, resetQuotaWindows } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { FakeSocket, installFakes, fakeOutpost, userMessage } from './helpers/fake-quick-socket.mjs'

const QUOTA = "You've reached your usage limit. Check your profile for details."

const setup = (identity, fn) => async () => {
  resetQuotaWindows()
  const restore = installFakes()
  const outpost = fakeOutpost()
  const sessions = createSessionStore()
  const ask = (messages) => handleChatCompletions({
    body: { model: 'smart', messages }, outpostMgr: { ensure: async () => outpost }, sessions, options: { identity, log() {} },
  })
  try { await fn(ask) } finally { restore(); resetQuotaWindows() }
}

test('a usage limit on a continued thread is not followed by a second full-transcript turn', { timeout: 4_000 }, setup('limit-reused', async (ask) => {
  const first = ask([{ role: 'user', content: 'hello' }])
  const one = await userMessage(1)
  one.ws.say(one.m.thread_id, 'hi there')
  assert.equal((await first).status, 200)

  let settled
  const second = ask([{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi there' }, { role: 'user', content: 'next' }])
    .then((r) => { settled = r })
  const two = await userMessage(2)
  assert.equal(two.m.thread_id, one.m.thread_id, 'the thread was continued')
  two.ws.say(two.m.thread_id, QUOTA)
  while (!settled && two.ws.userMessages().length < 3) await new Promise((r) => setTimeout(r, 1))
  assert.equal(two.ws.userMessages().length, 2, 'nothing more was sent to the exhausted account')
  await second
  assert.equal(settled.status, 429)
}))
