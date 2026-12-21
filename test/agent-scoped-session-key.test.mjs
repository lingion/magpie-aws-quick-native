// A client session's subagents must not read its parent's thread.
//
// Claude Code runs the Agent tool's children (and background hooks, workflow
// workers) on the parent's session id: x-claude-code-session-id and
// metadata.user_id both carry the parent's id. Keyed on the session id alone,
// a subagent resumed the parent's thread and was answered with the parent's
// tool output, and the parent was answered with the subagent's (live
// 2026-12-21, Claude Code on a long audit: an `echo MARKER` came back as a
// directory listing, a Read of a Gradle file as a file listing).
//
// Locks: the key carries the agent id, the parent keeps the bare session id,
// and a client that sends no agent id at all is unaffected.
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentKeyOf, scopedSessionKey, sessionKeyFromBody } from '../lib/sessions.mjs'

test('the agent id is part of the key when the client sends one', () => {
  assert.equal(scopedSessionKey('s1', 'a8f4be'), 's1#a8f4be')
  assert.notEqual(scopedSessionKey('s1', 'a8f4be'), scopedSessionKey('s1', ''))
  assert.notEqual(scopedSessionKey('s1', 'a8f4be'), scopedSessionKey('s1', 'b7c9d0'))
})

test('the parent agent keeps the bare session id', () => {
  assert.equal(scopedSessionKey('s1', ''), 's1')
  assert.equal(scopedSessionKey('s1', undefined), 's1')
  assert.equal(scopedSessionKey('', 'a1'), '')
})

test('the agent id is read from the agent header first', () => {
  const headers = new Headers({ 'x-claude-code-session-id': 's1', 'x-claude-code-agent-id': 'a1' })
  assert.equal(agentKeyOf(headers, { metadata: { user_id: JSON.stringify({ session_id: 's1', agent_id: 'a2' }) } }), 'a1')
  assert.equal(agentKeyOf(new Headers(), { metadata: { user_id: JSON.stringify({ session_id: 's1', agent_id: 'a2' }) } }), 'a2')
  assert.equal(agentKeyOf(new Headers(), { metadata: { user_id: JSON.stringify({ session_id: 's1' }) } }), '')
  assert.equal(agentKeyOf(null, {}), '')
})

test('a body-only client still resolves its session id', () => {
  const body = { metadata: { user_id: JSON.stringify({ session_id: 'sess-9', device_id: 'd' }) } }
  assert.equal(sessionKeyFromBody(body), 'sess-9')
  assert.equal(scopedSessionKey(sessionKeyFromBody(body), agentKeyOf(new Headers(), body)), 'sess-9')
})
