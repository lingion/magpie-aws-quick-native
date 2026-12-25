// One life of the plugin host, for test/ask-memo-restart.test.mjs: it loads the
// plugin on a store folder, sends one request, and prints what happened.
//   node ask-restart-child.mjs <store folder> <request body as JSON>
import { AwsQuickNativePlugin } from '../../index.mjs'
import { createSessionStore } from '../../lib/oauth.mjs'
import { harness } from './quick-harness.mjs'

const [dir, bodyJson] = process.argv.slice(2)
const body = JSON.parse(bodyJson)
const key = 'acct-ask-restart'
const reply = process.env.ASK_CHILD_REPLY || 'ok'
const h = harness('unused', undefined)
const turns = []
const Base = globalThis.WebSocket
globalThis.WebSocket = class extends Base {
  send(data) {
    const before = this.userMessages().length
    super.send(data)
    const m = this.userMessages()[before]
    if (!m) return
    turns.push({ thread: m.thread_id, text: String(m.text ?? '') })
    setTimeout(() => {
      const done = (type, payload) => this.emit({ type, thread_id: m.thread_id, payload })
      done('thinking_delta', { delta: 'calling load_skill for quickway' })
      // The priming turns of a new thread get a plain answer.
      done('text_delta', { delta: turns.at(-1).text.includes(body.messages.at(-1).content) ? reply : 'ok' })
      done('message_complete', {})
    }, 5)
  }
}
const store = createSessionStore({ dir })
if (!store.get(key)) {
  store.set(key, {
    jwt: 'j', ws_host: 'ws.example', tenant_url: 'https://t.example', actor_arn: '', provider: 'social',
    usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
}
const logs = []
const hooks = await AwsQuickNativePlugin({}, { sessionDir: dir, identityKey: key, log: (l) => logs.push(String(l)) })
const loaded = await hooks.auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
// No session header: the thread is found by the history alone, as for a client
// that sends no session id.
const res = await loaded.fetch('https://q.example/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const out = await res.json().catch(() => null)
// Let the stores write before the process ends.
await new Promise((r) => setTimeout(r, 50))
process.stdout.write(`${JSON.stringify({ status: res.status, message: out?.choices?.[0]?.message ?? null, turns, logs })}\n`)
for (const s of h.sockets()) if (s.readyState === 1) s.close()
h.restore()
process.exit(0)
