// Content that is not text or a list of parts is the client's mistake.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'

test('message content that is a plain object is a 400', async () => {
  const bad = { toString: 'x' }
  const cases = [
    [{ role: 'user', content: bad }],
    [{ role: 'system', content: bad }, { role: 'user', content: 'hi' }],
    [{ role: 'user', content: { text: 'my question' } }],
    [{ role: 'user', content: [{ type: 'text', text: bad }] }],
    [{ role: 'user', content: [{ type: 'tool_result', content: bad }] }],
  ]
  for (const messages of cases) {
    const res = await handleChatCompletions({
      body: { model: 'smart', messages },
      outpostMgr: { ensure: async () => assert.fail('nothing is sent upstream') },
      options: { identity: 'bad-content' },
    })
    assert.equal(res.status, 400, JSON.stringify(messages))
    assert.equal((await res.json()).error.type, 'invalid_request_error')
  }
})
