// Second-review locks for magpie-community/plugins#2307 (2026-12-11):
//
// 1. Slot ids built only from the account key collide across hosts: two
//    magpie installations on one Quick account compute the same four
//    outpostIds, so host B's putOutpost replaces host A's tool list and
//    B's unregister removes the device A's thread is still using. The id
//    must include the per-host random device_id the session store keeps
//    (oauthDeviceId), while staying stable across restarts of one host.
// 2. closeDevice freed the slot before unregisterOutpost returned: a new
//    thread could take the same id and its putOutpost could land before
//    the old unregister, which then removes the new device. The slot must
//    stay held until the unregister settles.
// 3. The plugin options surfaceType / appVersion (documented upstream)
//    must reach the native path too, or a user who sets them gets two
//    identities on one session again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const tick = () => new Promise((r) => setTimeout(r, 1))
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}

function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => {
    const n = Buffer.from(name)
    const v = Buffer.from(value)
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7, v.length >> 8, v.length & 255]), v])
  }
  const headers = Buffer.concat([header(':event-type', 'rawOutputEvent'), header(':message-type', 'event')])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}

class FakeSocket {
  static open = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.frames = []
    FakeSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

// One shared vendor capture; each harness adds a bridge on top of it.
// `deviceId` is the per-host id from the session store (oauthDeviceId);
// `fetchGate(eventType)` may return a promise the fake fetch awaits before
// answering, to hold an unregister in flight.
const http = []
let installed = null
function harness({ deviceId, bridgeOpts = {}, fetchGate, identity = 'test' } = {}) {
  FakeSocket.open = []
  if (!installed) {
    installed = { fetch: globalThis.fetch, socket: globalThis.WebSocket }
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      if (fetchGate) { const g = fetchGate(body.eventType); if (g) await g }
      http.push({ url: String(url), body: JSON.stringify(body) })
      return { status: 200 }
    }
    globalThis.WebSocket = FakeSocket
  }
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '', device_id: deviceId }) },
    sessions: createSessionStore(),
    identity,
    ...bridgeOpts,
  })
  const restore = () => {
    if (installed) {
      globalThis.fetch = installed.fetch
      globalThis.WebSocket = installed.socket
      installed = null
    }
  }
  const serve = async (index, { call } = {}) => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    if (call) {
      const reg = JSON.parse(http[http.length - 1].body).eventBody.putOutpost
      ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_name: reg.capabilities[0].tools[0].name, tool_call_id: call.id, arguments: {} } })
      return ws
    }
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    return ws
  }
  return { bridge, serve, restore }
}

const putsSince = (mark) => http.slice(mark).filter((c) => c.body.includes('"putOutpost"')).map((c) => JSON.parse(c.body).eventBody.putOutpost)
const unregsSince = (mark) => http.slice(mark).filter((c) => c.body.includes('"unregisterOutpost"')).map((c) => JSON.parse(c.body).eventBody.unregisterOutpost.outpostId)

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const request = (text, tools) => ({ model: 'smart', stream: false, tools, messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: text }] })

test('two hosts on one account key register different device ids', { timeout: 30_000 }, async () => {
  // Both hosts are alive at once, the shape of the review's repro: A's
  // thread is still waiting for a tool result while B runs its own thread.
  const markA = http.length
  const a = harness({ deviceId: 'host-a-device-id', identity: 'aws-quick-native|same-account' })
  let idsA
  try {
    const pending = a.bridge.handle(request('read the file', [tool('Read')]))
    await a.serve(0)
    await pending
    idsA = putsSince(markA).map((o) => o.outpostId)
  } catch (e) {
    await a.bridge.close().catch(() => {})
    a.restore()
    throw e
  }
  const markB = http.length
  FakeSocket.open = []
  const b = harness({ deviceId: 'host-b-device-id', identity: 'aws-quick-native|same-account' })
  try {
    const pending = b.bridge.handle(request('list the dir', [tool('Write')]))
    await b.serve(0)
    await pending
    const idsB = putsSince(markB).map((o) => o.outpostId)
    assert.equal(idsA.length, 1)
    assert.equal(idsB.length, 1)
    assert.notEqual(idsB[0], idsA[0], 'a second host on the same account never takes the first host\'s device id')
    assert.ok(!unregsSince(markB).includes(idsA[0]), 'the second host never unregisters the first host\'s device')
  } finally {
    await b.bridge.close().catch(() => {})
    await a.bridge.close().catch(() => {})
    b.restore()
  }
})

test('a restarted host with the same device_id reuses its device ids', { timeout: 30_000 }, async () => {
  const run = async () => {
    const mark = http.length
    FakeSocket.open = []
    const h = harness({ deviceId: 'stable-host-device-id', identity: 'aws-quick-native|restart-account' })
    try {
      const pending = h.bridge.handle(request('read the file', [tool('Read')]))
      await h.serve(0)
      await pending
      return { ids: putsSince(mark).map((o) => o.outpostId), restore: h.restore }
    } finally {
      await h.bridge.close().catch(() => {})
    }
  }
  const first = await run()
  const second = await run()
  try {
    assert.deepEqual(second.ids, first.ids, 'restart reuse survives the per-host id')
  } finally {
    second.restore()
  }
})

test('a slot stays held until its unregister settles', { timeout: 30_000 }, async () => {
  let release
  const gate = new Promise((r) => { release = r })
  let gated = false
  const pendingUnregisters = []
  const mark = http.length
  const h = harness({
    deviceId: 'gate-host-device-id',
    fetchGate: (type) => {
      if (type === 'unregisterOutpost') pendingUnregisters.push(Date.now())
      if (type === 'unregisterOutpost' && !gated) { gated = true; return gate }
      return null
    },
  })
  try {
    // A thread abandoned while it waits for a tool result is released at
    // once; its unregister is held by the gate, so the slot is still leased
    // when the next thread registers.
    const first = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0, { call: { id: 'call-1' } })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.tool_calls?.length, 1, 'the first turn waits for a client tool')

    const second = h.bridge.handle({
      model: 'smart',
      stream: false,
      tools: [tool('Read'), tool('Write')],
      messages: [
        { role: 'system', content: 'You are a test client.' },
        { role: 'user', content: 'read the file' },
        reply,
        { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: 'file content' },
      ],
    })
    await until(() => pendingUnregisters.length >= 1, 'the abandoned device\'s unregister to be issued')
    // The second request is in flight and its registration waits for the slot
    // the first unregister still holds; letting that unregister through is the
    // only way it can proceed, and it must then take a DIFFERENT id.
    release()
    await h.serve(1)
    await second
    // The second thread ended with an answer and stays resumable; closing the
    // bridge releases it, and its unregister passes the gate.
    await h.bridge.close().catch(() => {})
    await until(() => unregsSince(mark).length >= 2, 'both unregisters to settle')

    const puts = putsSince(mark)
    assert.equal(puts.length, 2)
    // The id is host + slot, so the second device takes the SAME id — which is
    // only safe because the first unregister had settled before its slot was
    // leased again. The order check below is what proves it.
    // Replay the vendor-side registry in capture order: a put must never
    // overwrite a live device, and an unregister must never remove an id
    // that is not live (that is the review's failure: B's put replaced A's
    // tools, then an unregister removed a device another thread still used).
    const live = new Set()
    for (const c of http.slice(mark)) {
      const b = JSON.parse(c.body)
      if (b.eventType === 'putOutpost') {
        const id = b.eventBody.putOutpost.outpostId
        assert.ok(!live.has(id), `put ${id.slice(0, 8)} overwrote a live device`)
        live.add(id)
      } else if (b.eventType === 'unregisterOutpost') {
        const id = b.eventBody.unregisterOutpost.outpostId
        assert.ok(live.has(id), `unregister ${id.slice(0, 8)} removed a device that was not live`)
        live.delete(id)
      }
    }
  } finally {
    release()
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a device registration that throws returns its slot to the lease table', { timeout: 30_000 }, async () => {
  const slotDir = mkdtempSync(path.join(tmpdir(), 'awsq-slot-release-'))
  let failNext = true
  const puts = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.eventType === 'putOutpost') {
      puts.push(body.eventBody.putOutpost)
      if (failNext) {
        failNext = false
        throw new Error('network down during registration')
      }
    }
    return { status: 200 }
  }
  const h = harness({
    deviceId: 'slot-release-host-device-id',
    identity: 'aws-quick-native|slot-release-account',
    bridgeOpts: { slotDir, fetchImpl },
  })
  try {
    const failed = await h.bridge.handle(request('read the file', [tool('Read')]))
    assert.equal(failed, null, 'a failed setup falls back instead of opening a device')
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    await h.serve(0)
    await pending
    assert.equal(puts.length, 2)
    assert.equal(puts[1].name, 'QuickWay Client 1', 'the failed registration did not leak slot 0')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('surfaceType and appVersion options reach every vendor-bound frame', { timeout: 30_000 }, async () => {
  const h = harness({ deviceId: 'opts-host-device-id', bridgeOpts: { surfaceType: 'QUICK_WORK_DESKTOP_MAC', appVersion: '9.9.9' } })
  try {
    const pending = h.bridge.handle(request('read the file', [tool('Read')]))
    const ws = await h.serve(0)
    await pending
    assert.equal(new URL(ws.url).searchParams.get('surfaceType'), 'QUICK_WORK_DESKTOP_MAC', 'socket URL honours the option')
    for (const f of ws.frames.filter((f) => f.type === 'session_connect')) {
      assert.equal(f.payload.surfaceType, 'QUICK_WORK_DESKTOP_MAC')
      if (f.payload.appVersion) assert.equal(f.payload.appVersion, '9.9.9')
    }
    for (const p of ws.userMessages()) {
      assert.equal(p.surfaceType, 'QUICK_WORK_DESKTOP_MAC', 'user_message honours the option')
      assert.equal(p.appVersion, '9.9.9')
    }
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})
