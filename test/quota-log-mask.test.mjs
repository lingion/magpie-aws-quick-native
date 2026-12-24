// Quota log lines do not spell out the account address.
import test from 'node:test'
import assert from 'node:assert/strict'
import { quotaCooldownLeft, seedQuotaWindowForTest } from '../lib/handler.mjs'

test('the revival log line masks the account address', async () => {
  const realFetch = globalThis.fetch
  const bucket = { used: 1, limit: 100 }
  const event = { eventResponse: { invokeAgentResponse: { status: 200, body: { session: bucket, monthly: bucket } } } }
  globalThis.fetch = async () => new Response(JSON.stringify(event), { status: 200, headers: { 'content-type': 'application/json' } })
  const lines = []
  try {
    const identity = 'somebody@example.com'
    seedQuotaWindowForTest(identity, { until: Date.now() + 60 * 60_000, probedAt: 0 })
    await quotaCooldownLeft(identity, async () => ({ tenant_url: 'https://tenant.example', id_token: 't' }), (l) => lines.push(l))
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(lines.length, 1)
  assert.match(lines[0], /s\*\*\*@example\.com/)
  assert.doesNotMatch(lines[0], /somebody/)
})
