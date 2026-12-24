// A discovery document that could not be fetched once is asked for again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { refreshSession } from '../lib/oauth.mjs'

const json = (status, body) => new Response(JSON.stringify(body), { status })

test('a failed discovery fetch is not remembered for the life of the process', async () => {
  let up = false
  const posted = []
  const fetchImpl = async (url) => {
    if (String(url).includes('well-known')) return up ? json(200, { token_endpoint: 'https://token.example/token' }) : json(503, {})
    posted.push(String(url))
    return json(200, { accessToken: 'at', expiresIn: 3600 })
  }
  const sess = () => ({ tokens: { refresh_token: 'rt' }, client: { issuer_url: 'https://issuer.example/retry' } })
  await refreshSession(sess(), { fetchImpl })
  up = true
  const real = Date.now
  Date.now = () => real() + 3_600_000
  try { await refreshSession(sess(), { fetchImpl }) } finally { Date.now = real }
  assert.deepEqual(posted, ['https://oidc.us-east-1.amazonaws.com/token', 'https://token.example/token'])
})
