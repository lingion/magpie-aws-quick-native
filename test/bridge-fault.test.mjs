// The gate that catches a model reporting the user's machine as offline.
//
// Seen on 2026-12-17/18: after Quick answered device tool calls with
// "... has no connector id" (the loaded skill and the thread's device
// disagreed), models told the user their computer or the CLI was offline and
// stopped. The bridge is up whenever the plugin answers, so such a head is a
// fault of the bridge: the gate throws before text reaches the client.
import test from 'node:test'
import assert from 'node:assert/strict'
import { BridgeFaultError, hasFaultSignature, holdBridgeFault, isBridgeFault } from '../lib/bridge-fault.mjs'

const REAL_CLAIMS = [
  '设备工具这一批调用返回了 “has no connector id”。上面前几批调用都成功了。',
  '这次没发成：你的电脑和 Quick 断开了，我没能在上面执行任何命令。',
  '设备未连接，请先打开 Quick 应用后再试。',
  '请先重新连接 Quick 桌面端再继续。',
  '你的设备不在线，我无法执行命令。',
  'CLI 工具不在线，所以我没法读取文件。',
  '`Bash` 和 `Read` 都报"没有 connector id"，这个设备上没有注册这几个名字。',
  'The device is offline, so I cannot run commands.',
  'Your computer appears to be disconnected from Quick.',
  "I can't reach your computer right now.",
  'Please open the Quick app and reconnect.',
  'No connected devices were found for this account.',
  'The Bash tool came back with a "no connector id" error.',
]

const NOT_CLAIMS = [
  '设备并没有离线，一切正常。',
  '设备是在线的，工具都正常。',
  'The device is not offline.',
  "The client tool isn't unavailable.",
  'The app works offline once the cache is warm.',
  '客户端断开后会自动重连，这段逻辑在 socket.ts 里。',
  '已读取 3 个文件，测试全部通过。',
  '先启动 6 个 aws-quick worker，它们负责静态分析，不会干扰设备上的运行。',
  'Done. I ran the tests and 12 passed.',
  '',
]

test('real offline reports and the connector error are recognised', () => {
  for (const s of REAL_CLAIMS) assert.ok(isBridgeFault(s), `should match: ${s}`)
})

test('ordinary answers, negations and talk about clients in code are not', () => {
  for (const s of NOT_CLAIMS) assert.ok(!isBridgeFault(s), `should not match: ${s}`)
  assert.ok(!isBridgeFault(undefined))
})

test('the connector signature alone is recognised in reasoning text', () => {
  assert.ok(hasFaultSignature('All five calls came back with the same error: the device has no connector id for that tool name.'))
  assert.ok(!hasFaultSignature('The device is offline.'), 'only Quick\'s own error text counts as a reasoning signature')
})

async function* from(items, ret) {
  for (const o of items) yield o
  return ret
}
const text = (t) => ({ type: 'text', text: t })
const reasoning = (t) => ({ type: 'reasoning', text: t })
const call = (id) => ({ type: 'tool_call', id, name: 'x', arguments: '{}' })
async function drain(gen) {
  const out = []
  for (;;) {
    const r = await gen.next()
    if (r.done) return { out, ret: r.value }
    out.push(r.value)
  }
}

test('a clean turn passes through in its original order and keeps the return value', async () => {
  const items = [reasoning('thinking'), text('Reading '), reasoning('more'), text('the file.'), call('c1')]
  const { out, ret } = await drain(holdBridgeFault(from(items, 'calls')))
  assert.deepEqual(out, items)
  assert.equal(ret, 'calls')
})

test('text is held until the first tool call and released in order with it', async () => {
  const gen = holdBridgeFault(from([text('Let me look.'), call('c1'), text('after')], 'calls'))
  const first = await gen.next()
  assert.equal(first.value.type, 'text', 'the held text comes out first, once the call proves the bridge')
  assert.equal(first.value.text, 'Let me look.')
  assert.equal((await gen.next()).value.type, 'tool_call')
  assert.equal((await gen.next()).value.text, 'after')
})

test('reasoning is never held while nothing else is', async () => {
  async function* src() {
    yield reasoning('a')
    await new Promise((r) => setTimeout(r, 300))
    yield text('x')
    return 'end'
  }
  const gen = holdBridgeFault(src())
  const t0 = Date.now()
  const r = await gen.next()
  assert.equal(r.value.type, 'reasoning')
  assert.ok(Date.now() - t0 < 150, 'the reasoning reached the consumer without waiting for the next item')
  await gen.return()
})

test('a turn that opens with an offline claim throws before any text is released', async () => {
  const seen = []
  async function* src() {
    yield reasoning('checking')
    yield text('这次没发成：你的电脑和 Quick 断开了，')
    yield text('我没能执行任何命令。')
    return 'end'
  }
  const gen = holdBridgeFault(src())
  await assert.rejects(async () => { for (;;) { const r = await gen.next(); if (r.done) break; seen.push(r.value) } }, (e) => e instanceof BridgeFaultError && e.kind === 'bridge-fault')
  assert.deepEqual(seen.map((o) => o.type), ['reasoning'], 'only reasoning was delivered')
})

test('Quick\'s connector error in the reasoning throws at once', async () => {
  const gen = holdBridgeFault(from([reasoning('The calls failed: the device has no connector id for that tool.'), text('x')], 'end'))
  await assert.rejects(drain(gen), BridgeFaultError)
})

test('a short clean answer is released when the turn ends', async () => {
  const { out } = await drain(holdBridgeFault(from([text('已完成。')], 'end')))
  assert.deepEqual(out, [text('已完成。')])
})

test('a claim after the head has been released is not touched', async () => {
  const head = 'a'.repeat(400)
  const { out } = await drain(holdBridgeFault(from([text(head), text('后来设备不在线了。')], 'end')))
  assert.equal(out.length, 2)
})

test('closing the gate closes the source', async () => {
  let closed = false
  async function* src() {
    try { yield text('a'); yield text('b') } finally { closed = true }
  }
  const gen = holdBridgeFault(src())
  await gen.next().catch(() => {})
  await gen.return()
  assert.ok(closed)
})
