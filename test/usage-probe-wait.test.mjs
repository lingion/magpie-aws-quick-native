// The usage probe that runs inside a cooldown window must not hold a request.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions, resetQuotaWindows, seedQuotaWindowForTest } from '../lib/handler.mjs'
import { installFakes, fakeOutpost, until } from './helpers/fake-quick-socket.mjs'

test('a hung usage probe has a time limit and is not waited for once the client has gone', { timeout: 4_000 }, async () => {
  const probes = []
  const restore = installFakes((url, init) => { probes.push(init); return new Promise(() => {}) })
  resetQuotaWindows()
  try {
    seedQuotaWindowForTest('hung-probe', { until: Date.now() + 3600e3, probedAt: 0 })
    const client = new AbortController()
    let res
    handleChatCompletions({
      body: { model: 'smart', messages: [{ role: 'user', content: 'x' }] },
      outpostMgr: { ensure: async () => fakeOutpost() },
      options: { identity: 'hung-probe' },
      signal: client.signal,
    }).then((r) => { res = r })
    await until(() => probes.length, 'the probe', 2_000)
    assert.ok(probes[0].signal instanceof AbortSignal, 'the probe is bounded')
    client.abort()
    await until(() => res, 'an answer', 2_000)
  } finally { restore(); resetQuotaWindows() }
})
