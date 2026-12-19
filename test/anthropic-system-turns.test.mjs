// A `system`-role message in the middle of a conversation is the client's
// context, not the user's words.
//
// Claude Code sends hook output, the instruction file and lines like "You are
// powered by the model …" as `system` messages between turns. The shim used
// to pass every non-assistant message on as `user`, so the bridge saw those
// as the user's own turns: a session that came from another model and
// continued on aws-quick answered the last such notice instead of the
// question (live 2026-12-19). Locks: they stay `system`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { toOpenAI } from '../lib/anthropic.mjs'

test('a system message between turns stays a system message', () => {
  const oa = toOpenAI({
    model: 'aws-quick/smart',
    system: 'the top-level system prompt',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first request' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
      { role: 'system', content: [{ type: 'text', text: 'PreToolUse:Write hook additional context: Concord: you edited files without a work claim.' }] },
      { role: 'user', content: [{ type: 'text', text: 'second request' }] },
      { role: 'system', content: [{ type: 'text', text: 'You are powered by the model aws-quick/smart.' }] },
    ],
  })

  assert.deepEqual(oa.messages.map((m) => m.role), ['system', 'user', 'assistant', 'system', 'user', 'system'])
  const systemTexts = oa.messages.filter((m) => m.role === 'system').map((m) => m.content)
  assert.ok(systemTexts.some((t) => t.includes('you edited files without a work claim')), 'the hook notice is system context')
  assert.ok(systemTexts.some((t) => t.includes('You are powered by the model')), 'the model line is system context')
  assert.deepEqual(oa.messages.filter((m) => m.role === 'user').map((m) => m.content), ['first request', 'second request'])
})

test('a system message with no text is dropped, not turned into an empty user turn', () => {
  const oa = toOpenAI({
    model: 'aws-quick/smart',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'system', content: [] },
    ],
  })
  assert.deepEqual(oa.messages.map((m) => m.role), ['user'])
})
