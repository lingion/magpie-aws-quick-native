// Quota log lines do not spell out the account address.
import test from 'node:test'
import assert from 'node:assert/strict'
import { quotaCooldownLeft, seedQuotaWindowForTest } from '../lib/handler.mjs'

async function revivalLine(identity) {
  const realFetch = globalThis.fetch
  const bucket = { used: 1, limit: 100 }
  const event = { eventResponse: { invokeAgentResponse: { status: 200, body: { session: bucket, monthly: bucket } } } }
  globalThis.fetch = async () => new Response(JSON.stringify(event), { status: 200, headers: { 'content-type': 'application/json' } })
  const lines = []
  try {
    seedQuotaWindowForTest(identity, { until: Date.now() + 60 * 60_000, probedAt: 0 })
    await quotaCooldownLeft(identity, async () => ({ tenant_url: 'https://tenant.example', id_token: 't' }), (l) => lines.push(l))
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(lines.length, 1)
  return lines[0]
}

test('the revival log line masks the account address', async () => {
  const line = await revivalLine('somebody@example.com')
  assert.match(line, /s\*\*\*@example\.com/)
  assert.doesNotMatch(line, /somebody/)
})

// The handler's identity is the account key followed by what the session says
// about the account (accountIdentity in lib/sessions.mjs).
test('the log line leaves out the session details behind the account key', async () => {
  const line = await revivalLine('oauth-0123|social:111122223333:arn:aws:quicksight:us-east-1:111122223333:user/default/someone@example.com:https://tenant.example')
  assert.match(line, /^\[quota\] oauth-0123:/)
  assert.doesNotMatch(line, /111122223333|someone|tenant/)
})
