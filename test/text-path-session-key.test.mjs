// The text-convention path keys a conversation exactly as the bridge does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolveSessionKey } from '../lib/sessions.mjs'

const key = (headers, body = {}) => resolveSessionKey((n) => new Headers(headers).get(n), body)

test('a subagent gets its own key beside its parent', () => {
  const parent = key({ 'x-magpie-session': 's1' })
  const child = key({ 'x-magpie-session': 's1', 'x-claude-code-agent-id': 'a1' })
  assert.equal(parent.key, 's1')
  assert.equal(child.key, 's1#a1')
})

test('the id in the body counts, and comes before a per-request id', () => {
  const body = { metadata: { user_id: JSON.stringify({ session_id: 'body-1', agent_id: 'a2' }) } }
  assert.deepEqual(key({}, body), { key: 'body-1#a2', from: 'metadata.user_id' })
  assert.equal(key({ 'x-client-request-id': 'req-1' }, body).key, 'body-1#a2')
  assert.deepEqual(key({ 'x-client-request-id': 'req-1' }), { key: 'req-1', from: 'x-client-request-id' })
  assert.deepEqual(key({}), { key: '', from: 'none' })
})

test('neither route keeps a header list of its own', () => {
  for (const f of ['../index.mjs', '../lib/provider.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8')
    assert.match(src, /resolveSessionKey\(/, f)
    assert.doesNotMatch(src, /'x-(magpie|client-request|thread|conversation|session)-?(session|id)'/, f)
  }
})
