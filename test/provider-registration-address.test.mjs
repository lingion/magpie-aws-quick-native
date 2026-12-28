// Static registration never carries an address of its own: a request
// could be sent straight at it with no fetch in the way. The address only
// travels with auth.loader's own fetch (see the note on BASE in lib/provider.mjs).
//
// When magpie's host skips loading this plugin (its directory took too
// long to read), the auth hook is never registered, so there is no
// loader and no fetch; a chat request then falls back to whatever the
// static registration says. If that said our real address, the request
// would leave this computer with no fetch to intercept it, straight to
// Amazon's front page. Nothing here may say that address except the
// loader's own return value.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AwsQuickNativePlugin } from '../index.mjs'
import { _internal } from '../lib/provider.mjs'

const plugin = async (opts = {}) => AwsQuickNativePlugin({ directory: '/tmp', worktree: '/tmp' }, opts)

test('the provider is registered without an address of its own', async () => {
  const hooks = await plugin()
  const cfg = { provider: {} }
  await hooks.config(cfg)
  const entry = cfg.provider[_internal.PROVIDER]
  assert.ok(entry, 'the provider must be registered')
  assert.equal(entry.name, 'AWS Quick')
  assert.equal(entry.npm, '@ai-sdk/openai-compatible')
  assert.ok(!entry.api, 'the registration must not carry a directly-reachable address')
})

test('no listed model carries an address', async () => {
  const hooks = await plugin()
  const provider = hooks.provider
  const models = await provider.models({ models: {} }, { auth: { type: 'api', key: 'aws-quick-local' } })
  const ids = Object.keys(models)
  assert.ok(ids.length > 0, 'at least one model must be listed')
  for (const id of ids) {
    const api = models[id]?.api
    assert.ok(!api?.url, `model ${id} must not carry a directly-reachable address`)
    assert.equal(api?.npm, '@ai-sdk/openai-compatible', `model ${id} must keep its AI SDK package`)
  }
})

test("the loader hands out the address only together with its own fetch", async () => {
  const hooks = await plugin()
  const made = await hooks.auth.loader(async () => ({ type: 'api', key: 'aws-quick-local', metadata: {} }))
  assert.equal(typeof made.baseURL, 'string')
  assert.ok(made.baseURL.length > 0, 'the loader must still hand out the real address')
  assert.equal(typeof made.fetch, 'function', 'the address must come with the fetch that intercepts it')
})
