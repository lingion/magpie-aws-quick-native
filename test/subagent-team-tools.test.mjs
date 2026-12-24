// A forked sub-agent's notes leave out the parent's dealings with its
// sub-agents, and nothing else.
import test from 'node:test'
import assert from 'node:assert/strict'
import { adoptSubagent } from '../lib/subagent.mjs'

const notes = (name) => {
  const out = adoptSubagent([
    { role: 'user', content: 'tell the team the build is green' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: '{"message":"MARKER"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'RESULT-MARKER' },
    { role: 'developer', content: 'You are now a newly spawned child agent. The preceding conversation is inherited parent context.' },
    { role: 'user', content: 'Message Type: NEW_TASK\nTask name: /root/a\nSender: /root\nPayload:\ndo the second one' },
  ])
  return JSON.stringify(out)
}

test('a messaging tool of some other service is part of the work', () => {
  for (const name of ['mcp__slack__send_message', 'mail__send_message', 'mcp__concord__send_message']) {
    assert.ok(notes(name).includes('RESULT-MARKER'), name)
  }
})

test('the sub-agent tools are still left out', () => {
  for (const name of ['send_message', 'collaboration__send_message', 'collaboration__spawn_agent', 'wait_agent', 'multi_agent_v1__close_agent']) {
    assert.ok(!notes(name).includes('RESULT-MARKER'), name)
  }
})
