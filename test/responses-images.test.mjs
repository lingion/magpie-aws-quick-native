// The Codex shim of the test server hands pictures on instead of dropping them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { toOpenAI } from '../lib/responses.mjs'

const png = `data:image/png;base64,${'A'.repeat(40)}`
const picture = { type: 'image_url', image_url: { url: png } }

test('a picture in a user message is kept, with or without text', () => {
  const { oa } = toOpenAI({ input: [
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'message', role: 'assistant', content: 'ok' },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: png }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'and this' }, { type: 'input_image', image_url: png }] },
  ] })
  assert.deepEqual(oa.messages[2].content, [picture])
  assert.deepEqual(oa.messages[3].content, [{ type: 'text', text: 'and this' }, picture])
})

test('a picture returned by a tool is a picture, not base64 text', () => {
  const { oa } = toOpenAI({ input: [{ type: 'function_call_output', call_id: 'c', output: [{ type: 'input_image', image_url: png }] }] })
  assert.deepEqual(oa.messages[0].content, [picture])
})

test('content without pictures stays a plain string', () => {
  const { oa } = toOpenAI({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] })
  assert.equal(oa.messages[0].content, 'hi')
})
