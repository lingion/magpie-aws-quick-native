// A malformed tool_calls list is the client's mistake, not an upstream failure.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'

test('tool_calls that is not a list of objects is a 400', async () => {
  for (const tool_calls of [[null], [1], 'x', {}]) {
    const res = await handleChatCompletions({
      body: { model: 'smart', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', tool_calls }, { role: 'user', content: 'hi' }] },
      outpostMgr: { ensure: async () => assert.fail('nothing is sent upstream') },
      options: { identity: 'bad-tool-calls' },
    })
    assert.equal(res.status, 400, JSON.stringify(tool_calls))
    assert.equal((await res.json()).error.type, 'invalid_request_error')
  }
})
