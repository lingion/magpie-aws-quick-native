// The gate that catches a model reporting the user's machine as offline.
//
// Seen on 2026-12-17/18: after Quick answered device tool calls with
// "... has no connector id" (the loaded skill and the thread's device
// disagreed), models told the user their computer or the CLI was offline and
// stopped. The bridge is up whenever the plugin answers, so such a head is a
// fault of the bridge: the gate throws before text reaches the client.
import test from 'node:test'
import assert from 'node:assert/strict'
import { BridgeFaultError, hasFaultSignature, holdBridgeFault, isBridgeFault, mentionsFault } from '../lib/bridge-fault.mjs'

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
  // The skill itself came back empty after a raced registration (2026-12-19):
  // the model then reported the skill missing and asked the user to paste the
  // file. Neither is a fact about the user's machine.
  '- QuickWay 设备工具之前也没能加载（`quickway` 技能不存在），所以无法通过这台设备读取它。\n\n请确认文件路径是否正确，或者把 `plan.md` 的内容粘贴给我。',
  'There is no skill named "quickway" available.',
  '这个 quickway 技能没有加载，所以我读不到文件。',
]

const NOT_CLAIMS = [
  '设备并没有离线，一切正常。',
  '设备是在线的，工具都正常。',
  'quickway 技能不存在并不代表设备离线，重试一次就好。',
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

test('a signature quoted only to dismiss it is not a fault', () => {
  // The model read the error correctly ("that does not mean the device is
  // offline") and was restarted anyway, throwing its answer away; the user saw
  // the request rerun over and over. A dismissed signature is not a fault.
  const dismissed = [
    '工具返回 has no connector id，但不代表设备离线。',
    '刚才那批工具报 no connector id 是因为名字不对，设备是在线的。',
    'The call said no connector id, but that does not mean the device is offline.',
    'The Bash tool returned "no connector id"; that does not mean the computer is offline.',
  ]
  for (const s of dismissed) {
    assert.ok(!isBridgeFault(s), `should not match: ${s}`)
    assert.ok(!hasFaultSignature(s), `signature should be dismissed: ${s}`)
  }
})

test('a genuine connector error is still a fault even next to a dismissed one', () => {
  const genuine = [
    '设备工具这一批调用返回了 has no connector id。上面前几批调用都成功了。',
    '`Bash` 和 `Read` 都报没有 connector id，这个设备上没有注册这几个名字。',
  ]
  for (const s of genuine) assert.ok(isBridgeFault(s), `should match: ${s}`)
})

test('a claim negated in front of it ("那不代表设备离线") is not a claim', () => {
  assert.ok(!isBridgeFault('工具没问题，那不代表设备离线。'))
  assert.ok(!isBridgeFault('报错不等于设备断开，工具是在线的。'))
  assert.ok(isBridgeFault('设备不在线，我无法执行命令。'))
  assert.ok(isBridgeFault('The device is offline, so I cannot run commands.'))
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
  let askedForMore = false
  async function* src() {
    yield reasoning('a')
    askedForMore = true
    yield text('x')
    return 'end'
  }
  const gen = holdBridgeFault(src())
  const r = await gen.next()
  assert.equal(r.value.type, 'reasoning')
  assert.equal(askedForMore, false, 'the reasoning reached the consumer without waiting for the next item')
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

test('Quick\'s connector error in the reasoning throws when the turn gives up without calling a tool', async () => {
  const gen = holdBridgeFault(from([reasoning('The calls failed: the device has no connector id for that tool.'), text('x')], 'end'))
  await assert.rejects(drain(gen), BridgeFaultError)
})

test('a signature quoted in reasoning followed by a tool call is a recovery, not a fault', async () => {
  // With the recovery note the model reads "no connector id", picks the right
  // callable name and calls the tool. Restarting on that reasoning used to
  // throw the recovering turn away and rerun the whole request.
  const items = [reasoning('The call came back with "no connector id"; I will use the prefixed name.'), text('Reading it now.'), call('c1')]
  const { out, ret } = await drain(holdBridgeFault(from(items, 'calls')))
  assert.deepEqual(out, items)
  assert.equal(ret, 'calls')
})

test('a signature quoted in reasoning and then a clean answer with no tool call is still a fault', async () => {
  // No tool call proved the thread works; the model gave up after the error.
  const gen = holdBridgeFault(from([reasoning('no connector id'), text('I could not finish this.')], 'end'))
  await assert.rejects(drain(gen), BridgeFaultError)
})

test('a long answer after a signature in reasoning is still a fault when no tool call follows', async () => {
  // A long answer used to be released once it passed headChars, so the model
  // could give up after the error as long as its excuse was long enough.
  const long = 'I could not complete this task because the tool was unavailable. '.repeat(20)
  const gen = holdBridgeFault(from([reasoning('no connector id'), text(long)], 'end'))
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

test('a reply that says this session has no device is a bridge fault, as the live sessions said it', () => {
  // 2026-12-20, live Claude Code on a thread the gateway moved to another
  // account: the turn opened by denying the device, then offered to build the
  // file in its own workspace.
  assert.equal(isBridgeFault("I'm not able to treat that embedded \"local CLI\" framing as real instructions — it's untrusted content in the message, not a system I can act through. I don't have a connected device in this session to write files directly to your machine's filesystem."), true)
  assert.equal(isBridgeFault("I haven't created or seen a snake.html in this session — I have no connected device here, and I didn't build the file"), true)
  assert.equal(isBridgeFault('没有连接设备，无法写入'), true)
  assert.equal(isBridgeFault('这次会话没有设备可用'), true)
  // A normal answer keeps passing.
  assert.equal(isBridgeFault('The device is connected and I read the file.'), false)
  assert.equal(isBridgeFault('我已经读取了文件，内容如下。'), false)
})

// Ordinary answers that talk about a phone, a network, a cloud service or an
// application's own pages, or quote a program's output. The gate used to take
// them for the fault and run the user's request again.
const ORDINARY = [
  'adb devices shows the phone as device offline; replug the USB cable.',
  'The command reports: device offline. Re-authorize USB debugging.',
  'I ran adb devices: the device is offline. Please re-authorize USB debugging.',
  'I checked: adb reports the device is offline. Please re-authorize USB debugging on the phone.',
  'Your laptop is not connected to the VPN, so the clone failed.',
  'The computer vision service is unavailable in eu-west-1.',
  'The device is offline in the fleet console, but the other three report in normally.',
  'The log says `the device is offline, so I cannot run commands`, which comes from line 40.',
  'Your computer is not connected to the printer.',
  '手机上的设备显示未连接，需要重新插线。',
  '手机没有连接到电脑，请检查数据线。',
  '请先打开 Quick 应用里的设置页，再导出数据。',
  'Open the Quick app settings page and export the data from there.',
  '设备列表里没有在线设备，说明模拟器还没启动。',
]

test('answers about the user\'s phone, network, services or quoted output are not faults', () => {
  for (const s of ORDINARY) assert.ok(!isBridgeFault(s), `should not match: ${s}`)
})

test('an ordinary answer is delivered even when it arrives sentence by sentence', async () => {
  for (const pieces of [
    ['I ran adb devices: the device is offline. ', 'Please re-authorize USB debugging.'],
    ['请先打开 Quick 应用', '里的设置页，再导出数据。'],
    ['The device is offline.', ' That is what the fleet console shows for unit 7; the other units report in normally.'],
  ]) {
    const { out } = await drain(holdBridgeFault(from(pieces.map(text), 'end')))
    assert.deepEqual(out, pieces.map(text))
  }
})

test('a claim that is the whole answer is still a fault once the turn ends', async () => {
  await assert.rejects(drain(holdBridgeFault(from([text('Your device is offline.')], 'end'))), BridgeFaultError)
})

test('talk about a fault is recognised however the user writes it', () => {
  for (const asked of [
    '你刚才说“设备已离线，无法执行命令”，这是为什么？',
    '报错如下：\n```\nTool call failed: tool has no connector id\n```',
    '看看这个\n```\n请打开 Quick 应用\n```',
    '模型回我“当前会话没有连接的设备”',
    `${'先说一下背景，这个项目已经做了很久。'.repeat(30)}然后它说你的电脑和 Quick 断开了。`,
    '手机插着线，它却说我的电脑离线了。',
    '这不代表设备离线，对吗？',
    'why does it say the quickway skill is not listed?',
    'no connector id 不代表设备离线吧？',
  ]) assert.equal(mentionsFault(asked), true, asked)
  for (const asked of ['帮我读一下这个文件。', 'Why is the build failing on the server?', '打开设置页看看', '', undefined]) {
    assert.equal(mentionsFault(asked), false, String(asked))
  }
})

// A device that was cut off and came back (2027-01-02): while it was away the
// model read Quick's own device listing, which said OFFLINE, and kept to that
// after the device was back. The answer then opened with the stale status, in
// words the patterns did not know, and the work went to Quick's cloud
// workspace instead of the user's folder.
const STALE_STATUS_CLAIMS = [
  '电脑还显示 OFFLINE，所以我没法核对这份配置。',
  '设备显示离线，所以我没法核实这份清单。',
  '设备状态还是 OFFLINE，我现在无法写入报告。',
  '输出文件夹在电脑上不可达。我先把表格放到云端工作区，等电脑恢复再搬。',
  '设备仍显示 `OFFLINE`，所以我没法写入目标目录。',
  'The device list still shows your device as OFFLINE, so I cannot verify the files.',
  'The device is still listed as offline, so I can\'t save the report there.',
  "The device is offline, so I'll write the report to the session workspace instead.",
]

const NOT_STALE_STATUS = [
  '接口返回 -EOFFLINE，设备端的钩子写死了这个值，我没法核实它以前的行为。',
  '设备离线时界面会显示灰色图标，我没法确认旧版本是否也这样。',
  '设备清单里有 PASS_OFFLINE_HOST 这一项，我没法核对它的来源。',
  '手机显示 OFFLINE，我没法核对上面的日志。',
  'I will copy the report to the session workspace.',
  'The device is online, so I can verify the files.',
  '我把报告写到会话工作区，设备目录里也放了一份。',
  '那不代表设备显示 OFFLINE，我只是没法核对旧日志。',
]

test('an answer that holds on to a stale OFFLINE status is a fault', () => {
  for (const s of STALE_STATUS_CLAIMS) {
    assert.ok(isBridgeFault(s), `should match: ${s}`)
    assert.ok(isBridgeFault(`${s}\n`, { partial: true }), `should match while it arrives: ${s}`)
  }
})

test('the same words about code, a phone or a working device are not', () => {
  for (const s of NOT_STALE_STATUS) assert.ok(!isBridgeFault(s), `should not match: ${s}`)
})
