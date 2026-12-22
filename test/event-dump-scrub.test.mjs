// The event dump (AWS_QUICK_EVENT_DUMP) writes whole tool frames so a live
// failure can be read back, and those frames carry what the client's Bash and
// Read touched: tokens, keys, credentials. Nothing secret may reach the file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { scrub, dumpValue } from '../lib/native.mjs'

const secrets = {
  'an OpenAI-shaped key': 'sk-proj-abcdefghijklmnopqrstuvwxyz012345',
  'an AWS key id': 'AKIAIOSFODNN7EXAMPLE',
  'a GitHub token': 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  'a bearer header': 'Bearer abcdefghijklmnopqrstuvwxyz.0123456789',
  'a JSON web token': 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl',
}

for (const [what, value] of Object.entries(secrets)) {
  test(`${what} is not written to the dump`, () => {
    const out = dumpValue({ tool_arguments: { command: `curl -H 'x: ${value}' https://example.test` } })
    assert.ok(!out.includes(value), `the value survived: ${out}`)
    assert.ok(out.includes('<redacted>'))
  })
}

test('a named credential field is cut', () => {
  const out = scrub(JSON.stringify({ api_key: 'abcd1234efgh5678', password: 'hunter2hunter2' }))
  assert.ok(!out.includes('abcd1234efgh5678'))
  assert.ok(!out.includes('hunter2hunter2'))
})

test('ordinary tool output is kept, only capped', () => {
  const text = 'a'.repeat(5000)
  assert.equal(dumpValue({ result: text }).length, 2000)
  assert.equal(dumpValue({ ok: 'README-OK' }), '{"ok":"README-OK"}')
})
