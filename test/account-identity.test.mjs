// One account, one identity string.
//
// The text path and the native bridge write and read each other's session
// records, and both scope threads by the account identity. They used to build
// that string differently (the text path from the session's provider, account
// id, actor ARN and tenant; the bridge from magpie's account key alone), so
// the same sign-in hashed to two identities and every record one path wrote
// read as another account's thread on the other path (2026-12-20, review).
import test from 'node:test'
import assert from 'node:assert/strict'
import { accountIdentity, identityOfBackend, accountFingerprint } from '../lib/sessions.mjs'

const session = { provider: 'social', aws_account_id: '123456789012', actor_arn: 'arn:aws:iam::123456789012:user/x', tenant_url: 'https://t.example' }

test('the account identity names the account, whichever path asks', () => {
  assert.equal(accountIdentity('acct-1', session), `acct-1|social:123456789012:arn:aws:iam::123456789012:user/x:https://t.example`)
})

test('a backend that cannot say who it is still gives a stable identity', async () => {
  assert.equal(await identityOfBackend({ session: async () => { throw new Error('expired') } }, 'acct-1'), 'acct-1')
  assert.equal(await identityOfBackend({}, 'acct-1'), 'acct-1')
})

test('the same account always hashes to the same fingerprint', async () => {
  const backend = { session: async () => session }
  const one = accountFingerprint(await identityOfBackend(backend, 'acct-1'))
  const two = accountFingerprint(accountIdentity('acct-1', session))
  assert.equal(one, two)
})
