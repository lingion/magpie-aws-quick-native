// magpie asks the loader again for every request. Each backend keeps a
// connection to the account open, so one account must keep one backend.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AwsQuickAuthPlugin } from '../lib/provider.mjs'
import { createSessionStore as createOAuthStore } from '../lib/oauth.mjs'

function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => {
    const n = Buffer.from(name)
    const v = Buffer.from(value)
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7, v.length >> 8, v.length & 255]), v])
  }
  const headers = header(':event-type', 'rawOutputEvent')
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}

const sockets = []
class FakeSocket {
  constructor() {
    this.readyState = 1
    sockets.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
    if (evt.type === 'user_message') {
      const thread_id = evt.payload.thread_id
      setImmediate(() => {
        this.emit({ type: 'text_delta', thread_id, payload: { delta: 'ok' } })
        this.emit({ type: 'message_complete', thread_id, payload: {} })
      })
    }
  }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
}

test('seven requests of one account, each after its own loader call, share one connection', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-reuse-test-'))
  createOAuthStore({ dir }).set('reuse-account', {
    jwt: 'test-jwt', ws_host: 'ws.example', tenant_url: 'https://tenant.example',
    usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
  const real = { fetch: globalThis.fetch, ws: globalThis.WebSocket }
  globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({}), text: async () => '{}' })
  globalThis.WebSocket = FakeSocket
  const ask = async (hooks, i) => {
    const made = await hooks.auth.loader(async () => ({ type: 'api', key: 'reuse-account', metadata: { mode: 'oauth' } }))
    const res = await made.fetch('https://quick.aws.com/magpie-aws-quick/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'smart', stream: false, messages: [{ role: 'user', content: `question ${i}` }] }),
    })
    assert.equal(res.status, 200)
  }
  try {
    const options = { sessionDir: dir, log: () => {} }
    const hooks = await AwsQuickAuthPlugin({}, options)
    for (let i = 0; i < 6; i++) await ask(hooks, i)
    // a host may also build the plugin again in the same process
    await ask(await AwsQuickAuthPlugin({}, options), 6)
    assert.equal(sockets.filter((s) => s.readyState !== 3).length, 1)
    assert.equal(sockets.length, 1)
  } finally {
    Object.assign(globalThis, { fetch: real.fetch, WebSocket: real.ws })
    rmSync(dir, { recursive: true, force: true })
  }
})
