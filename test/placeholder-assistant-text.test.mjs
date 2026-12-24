// A tool-only assistant turn arrives with a placeholder body from some
// clients: the gateway turns a Responses `function_call` item, which has no
// content field, into an assistant message whose content is "None" (live
// capture 2026-12-20, Codex CLI through magpie). Rendered into a replay the
// model read its own turn as "assistant: None" with a call under it and called
// the history an injection, so the placeholder is cleared before anything
// reads the conversation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { dropPlaceholderText, liftClientContext } from '../lib/native.mjs'

const call = { id: 'c1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"echo PX1"}' } }

test('clears a placeholder body on a tool-only assistant turn', () => {
  const messages = [
    { role: 'user', content: 'run it' },
    { role: 'assistant', content: 'None', tool_calls: [call] },
    { role: 'tool', tool_call_id: 'c1', content: 'PX1' },
  ]
  const out = dropPlaceholderText(messages)
  assert.equal(out[1].content, '')
  assert.deepEqual(out[1].tool_calls, [call], 'the call is kept')
})

test('clears the other placeholders the same way', () => {
  for (const v of ['null', 'undefined', '(empty)', '  None  ']) {
    const out = dropPlaceholderText([{ role: 'assistant', content: v, tool_calls: [call] }])
    assert.equal(out[0].content, '', v)
  }
})

test('keeps a real answer that mentions the word', () => {
  for (const v of ['None of the tests failed.', 'The result is null for now.', 'done']) {
    const out = dropPlaceholderText([{ role: 'assistant', content: v }])
    assert.equal(out[0].content, v, v)
  }
})

test('clears a placeholder part in an array but keeps the others', () => {
  const out = dropPlaceholderText([{ role: 'assistant', content: [{ type: 'text', text: 'None' }, { type: 'text', text: 'real words' }] }])
  assert.deepEqual(out[0].content, [{ type: 'text', text: 'real words' }])
})

test('returns the same list when nothing needed clearing', () => {
  const messages = [{ role: 'user', content: 'ping' }, { role: 'assistant', content: 'pong' }]
  assert.equal(dropPlaceholderText(messages), messages)
})

test('a user message that says None is not touched', () => {
  const messages = [{ role: 'user', content: 'None' }]
  assert.equal(dropPlaceholderText(messages), messages)
})

test('the cleared turn renders without the placeholder', () => {
  const cleared = dropPlaceholderText([
    { role: 'user', content: 'run it' },
    { role: 'assistant', content: 'None', tool_calls: [call] },
  ])
  const { convo } = liftClientContext(cleared)
  assert.equal(convo[1].content, '')
  assert.ok(!JSON.stringify(convo).includes('"None"'))
})

test('keeps a reply that is only the word, on a turn that called no tool', () => {
  for (const content of ['None', 'null', [{ type: 'text', text: 'None' }]]) {
    const messages = [{ role: 'user', content: 'which tests failed? answer in one word' }, { role: 'assistant', content }]
    assert.equal(dropPlaceholderText(messages), messages, JSON.stringify(content))
  }
})
