// A bridge made by a test run must not keep a roster at all: a card written
// into the shared directory is a file left behind in the directory a running
// plugin host reads, and the per-process test root was never cleaned up.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { defaultSlotDir } from '../lib/device-lease.mjs'
import { hostRosterDir, isTestRun } from '../lib/host-roster.mjs'

const tick = () => new Promise((r) => setTimeout(r, 1))
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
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
    this.outpostId = new URL(url).searchParams.get('outpostId')
    this.readyState = 1
    this.frames = []
    FakeSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established', payload: {} }))
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  users() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

const realFetch = globalThis.fetch
const realSocket = globalThis.WebSocket
test.beforeEach(() => {
  FakeSocket.open = []
  globalThis.WebSocket = FakeSocket
  globalThis.fetch = async () => ({ status: 200 })
})
test.after(() => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket })

const TOOLS = [{ type: 'function', function: { name: 'Read', description: 'Read', parameters: { type: 'object', properties: {} } } }]
const body = (messages) => ({ model: 'smart', stream: false, tools: TOOLS, messages })
const testRoot = () => path.join(tmpdir(), 'magpie-aws-quick-native-test', String(process.pid))

test('走真实桥的路径：不传 slotDir 也不传 hostRoster 时，不写卡片也不建测试目录', { timeout: 30_000 }, async () => {
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 't', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test-run-roster',
    deviceId: 'this-machine',
    log: () => {},
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  const pending = bridge.handle(body([{ role: 'user', content: 'hello' }]), { sessionKey: 'sess-test-run-roster' })
  const ws = await until(() => FakeSocket.open[0], 'a socket')
  await until(() => ws.users().length >= 1, 'the priming turn')
  ws.emit({ type: 'thinking_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'calling load_skill for quickway' } })
  ws.emit({ type: 'message_complete', thread_id: ws.users()[0].thread_id, payload: {} })
  await until(() => ws.users().length >= 2, 'the request turn')
  ws.emit({ type: 'text_delta', thread_id: ws.users()[0].thread_id, payload: { delta: 'hi' } })
  ws.emit({ type: 'message_complete', thread_id: ws.users()[0].thread_id, payload: {} })
  assert.equal((await (await pending).json()).choices[0].message.content, 'hi')
  await tick()

  const card = path.join(hostRosterDir(defaultSlotDir()), `${process.pid}.json`)
  assert.equal(existsSync(card), false, 'no card of this process in the shared roster directory')
  assert.equal(existsSync(testRoot()), false, 'no per-process test root directory is made')
  await bridge.close()
})

// The pure predicate: whether this process is a test run, from the values it
// is given. The shapes below are the ones seen on this machine.
test('判据：Node 测试进程是测试运行', () => {
  assert.equal(isTestRun({ env: { NODE_TEST_CONTEXT: 'child-v8' }, argv: ['/usr/bin/node', 'test/foo.test.mjs'] }), true)
})

test('判据：Bun 测试进程是测试运行（实测形状：Bun.main 指向测试文件，argv[1] 是第一个测试文件）', () => {
  assert.equal(isTestRun({
    env: { NODE_ENV: 'test' },
    argv: ['/Users/lingion_k/.bun/bin/bun', '/repo/test/zz-probe.test.mjs'],
    bunMain: '/repo/test/host-roster.test.mjs',
  }), true)
  // Without Bun.main the entry from argv still says it is a test file.
  assert.equal(isTestRun({
    env: { NODE_ENV: 'test' },
    argv: ['/Users/lingion_k/.bun/bin/bun', '/repo/test/host-roster.test.mjs'],
  }), true)
})

test('判据：正式宿主不是测试运行', () => {
  assert.equal(isTestRun({
    env: {},
    argv: ['/usr/bin/node', '/Users/lingion_k/.cache/magpie/plugin-host/host-894a2c9eaf21.js'],
    bunMain: null,
  }), false)
})

test('判据：正式宿主带着 NODE_ENV=test 仍不是测试运行', () => {
  assert.equal(isTestRun({
    env: { NODE_ENV: 'test' },
    argv: ['/usr/bin/node', '/Users/lingion_k/.cache/magpie/plugin-host/host-894a2c9eaf21.js'],
    bunMain: null,
  }), false)
})
