// A tool list that grows in the middle of a thread, with no new user message.
//
// The client's own tool search (Codex's tool_search) hands a deferred tool to
// the model under the client's own name (`mcp__t3_code__t3_submit_output`).
// The request that follows carries the result of the call the previous turn
// made and the grown tool list, but no new question, so the bridge re-registers
// the device and answers the call with one tool_result frame. The model then
// held the client's name and the routing rule "device prefix plus registered
// name", put the prefix on the client's name, and Quick answered "Unknown tool"
// for every try: the call never reached the client (live 2026-12-27, Codex in
// T3 Code).
//
// What that frame must carry next to the result: one line per tool that is new
// on this device, `client name: <device prefix><registered name>`, and that
// name must be the one this registration really sent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    if (evt.type === 'stop_generation') setImmediate(() => this.emit({ type: 'message_complete', thread_id: evt.payload.thread_id, payload: {} }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
  results() { return this.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const SUBMIT = 'mcp__t3_code__t3_submit_output'
const EXTRA = 'mcp__t3_code__t3_later_output'
const added = (n) => Array.from({ length: n }, (_, i) => tool(`mcp__lab__probe_${i}`))
// The sentence changedNote gives when nothing new was added, word for word as
// 0.2.10 (3afdba5) had it.
const OLD_NOTE = (deviceName) => `The tool list of this session's device "${deviceName}" was updated and the device is connected. Before the next device tool call, call load_skill with skill_name "quickway" again, then use the names it lists that start with ${prefixOf(deviceName)}.`

// One bridge on a fake Quick socket, recording the registrations the backend
// received. `onCall` sees every backend call before it is answered; the
// bridge takes its fetch once, so a test that needs to act at one call hooks
// in here rather than replacing globalThis.fetch afterwards.
function harness(dir, { onCall } = {}) {
  FakeSocket.open = []
  const calls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => {
    const call = { url, body: JSON.parse(init.body) }
    calls.push(call)
    onCall?.(call, calls)
    return { status: 200 }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(dir ? { file: join(dir, 'threads.json') } : undefined),
    identity: `discovered-${Math.random()}`,
    log: (l) => logs.push(l),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const puts = () => calls.filter((c) => c.body.eventType === 'putOutpost').map((c) => c.body.eventBody.putOutpost)
  const registrations = () => calls.filter((c) => c.body.eventType === 'putOutpost').length
  // The registration as the backend received it: device name and tool names.
  const registration = (i = -1) => { const p = puts().at(i); return { name: p.name, tools: p.capabilities[0].tools.map((t) => t.name) } }
  return { bridge, logs, calls, puts, registrations, registration, restore }
}

// The device prefix as the registration names the device, not as the test
// would compute it.
const prefixOf = (deviceName) => `QuickWay_${/^QuickWay ([A-Z0-9]{1,8})$/.exec(deviceName)[1]}_`

// The callable name the note gives a client tool: the prefix the registration
// came back with, and the wire name the same registration sent.
const callableOf = (reg, client) => {
  const line = reg.tools.find((t) => t.endsWith(client.replace(/[^A-Za-z0-9_]/g, '_').slice(-18)))
  assert.ok(line, `the registration sent a wire name for ${client}: ${reg.tools.join(', ')}`)
  return `${prefixOf(reg.name)}${line}`
}

const options = { sessionKey: 'grow-1' }
const ask = [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'read the file' }]
const request = (bridge, tools, messages, opts = options) => bridge.handle({ model: 'smart', stream: false, tools, messages }, opts)

// One conversation whose first turn ends with a call to the first tool of
// `tools`. Returns the reply, the thread, and the history a client resends.
async function firstCall(s, tools) {
  const pending = request(s.bridge, tools, ask)
  const ws = await until(() => FakeSocket.open[0], 'the socket')
  const reg = await until(() => s.puts()[0] && s.registration(0), 'the registration')
  await until(() => ws.userMessages().length >= 1, 'the priming turn')
  const tid = ws.userMessages()[0].thread_id
  ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await until(() => ws.userMessages().length >= 2, 'the request turn')
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c1', tool_name: reg.tools[0], arguments: {} } })
  const reply = (await (await pending).json()).choices[0].message
  assert.equal(reply.tool_calls?.[0]?.function?.name, tools[0].function.name, 'the first turn asked for the client tool')
  const messages = [...ask, reply, { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: 'file content' }]
  return { ws, tid, reply, reg, messages }
}

// The next request of the conversation: the result of the call and the new
// tool list, with no new user message. Waits for the next tool_result frame
// (`n` counts them from 1) and ends the turn with `answer`. `history` replaces
// the history of the first call when given.
async function continueWith(s, { ws, tid, messages }, tools, answer = 'done', n = 1, history = messages) {
  const pending = request(s.bridge, tools, history)
  const result = await until(() => ws.results()[n - 1], `tool_result ${n}`, 30_000)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: answer } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await pending).json()).choices[0].message
  return { result, text: result.result.content[0].text, reply }
}

test('工具表中途多了一个工具：结果帧里给出它在这台设备上的可调用名，模型照这个名字调也能交回客户端', { timeout: 60_000 }, async () => {
  const s = harness()
  try {
    const first = await firstCall(s, [tool('Read')])
    const grown = [tool('Read'), tool(SUBMIT)]
    const pending = request(s.bridge, grown, first.messages)
    const result = await until(() => first.ws.results()[0], 'the tool_result for the call', 30_000)
    const text = result.result.content[0].text
    const reg = s.registration()
    const callable = callableOf(reg, SUBMIT)
    assert.ok(text.includes(`${SUBMIT}: ${callable}`), `the result names it by its callable name:\n${text}`)
    assert.match(text, /call load_skill/, 'the skill is still asked for again')
    // The list follows its introduction with nothing in between.
    const lines = text.split('\n')
    const at = lines.findIndex((l) => l.startsWith(`- ${SUBMIT}: `))
    assert.match(lines[at - 1], /call each new tool by the name after the colon/, `the line before the list introduces it:\n${text}`)
    assert.ok(lines[at - 1].indexOf('load_skill') < 0 || lines.slice(at - 2, at).some((l) => /load_skill/.test(l)), 'the load_skill sentence comes before the introduction')
    assert.ok(text.indexOf('load_skill') < text.indexOf('after the colon'), 'the order is: load_skill sentence, then the introduction, then the list')
    // The model calls it by that name: the client gets the client's own name.
    first.ws.emit({ type: 'tool_call', thread_id: first.tid, payload: { tool_call_id: 'c2', tool_name: callable, arguments: { json: '{}' } } })
    const reply = (await (await pending).json()).choices[0].message
    assert.equal(reply.tool_calls?.[0]?.function?.name, SUBMIT, `the client is asked for its own tool:\n${JSON.stringify(reply)}`)
  } finally {
    await s.bridge.close().catch(() => {})
    s.restore()
  }
})

test('工具表没变：结果帧里没有这段说明', { timeout: 60_000 }, async () => {
  const s = harness()
  try {
    const first = await firstCall(s, [tool('Read')])
    const { text } = await continueWith(s, first, [tool('Read')])
    assert.doesNotMatch(text, /tool search/i)
    assert.doesNotMatch(text, /load_skill/)
    assert.equal(s.puts().length, 1, 'the device was not registered again')
  } finally {
    await s.bridge.close().catch(() => {})
    s.restore()
  }
})

test('只少了工具：说明照旧，但没有名字列表', { timeout: 60_000 }, async () => {
  const s = harness()
  try {
    const first = await firstCall(s, [tool('Read'), tool('Write')])
    const { text } = await continueWith(s, first, [tool('Read')])
    assert.match(text, /call load_skill/, 'the change is still told')
    assert.doesNotMatch(text, /tool search/i, 'nothing new was added, so no name list')
    const reg = s.registration()
    assert.ok(text.includes(OLD_NOTE(reg.name)), `with nothing new the note is the sentence of 0.2.10 word for word:\n${text}`)
  } finally {
    await s.bridge.close().catch(() => {})
    s.restore()
  }
})

test('重登记之后、结果送出之前客户端中止：重发的请求仍把新工具的可调用名告诉模型', { timeout: 60_000 }, async () => {
  const abort = new AbortController()
  // The client gives up while the second putOutpost is on the wire: the
  // registration answers 200 and the device is re-registered, then the
  // request stops before the result of the call goes out.
  const s = harness(undefined, { onCall: (call) => { if (call.body.eventType === 'putOutpost' && s.registrations() === 2) abort.abort() } })
  try {
    const first = await firstCall(s, [tool('Read')])
    const grown = [tool('Read'), tool(SUBMIT)]
    const res = await request(s.bridge, grown, first.messages, { ...options, signal: abort.signal })
    assert.equal(res.status, 499, 'the client gave up')
    assert.equal(s.registrations(), 2, 'the device was re-registered with the new tool')
    assert.ok(s.registration().tools.some((t) => t.endsWith('t3_submit_output')), 'the new tool is in that registration')
    assert.equal(first.ws.results().length, 0, 'the result was never sent')
    // The client resends the same request.
    const { text } = await continueWith(s, first, grown)
    const reg = s.registration()
    assert.ok(text.includes(`${SUBMIT}: ${callableOf(reg, SUBMIT)}`), `the resent request tells the name:\n${text}`)
  } finally {
    await s.bridge.close().catch(() => {})
    s.restore()
  }
})

test('名字告诉过模型之后，下一次重登记只列又新加的那个', { timeout: 60_000 }, async () => {
  const s = harness()
  try {
    const first = await firstCall(s, [tool('Read')])
    const grown = [tool('Read'), tool(SUBMIT)]
    const second = await continueWith(s, first, grown)
    const secondReg = s.registration()
    const callable = callableOf(secondReg, SUBMIT)
    assert.ok(second.text.includes(`${SUBMIT}: ${callable}`), 'the first new tool was told')
    // A turn on that list, where the model calls the tool told above by its
    // callable name. The client answers that call and comes back with one
    // more tool; the tool told before is not told a second time.
    const history = [...first.messages, second.reply, { role: 'user', content: 'submit it' }]
    const next = request(s.bridge, grown, history)
    await until(() => first.ws.userMessages().length >= 3, 'the follow-up turn')
    first.ws.emit({ type: 'tool_call', thread_id: first.tid, payload: { tool_call_id: 'c2', tool_name: callable, arguments: { json: '{}' } } })
    const call = (await (await next).json()).choices[0].message.tool_calls?.[0]
    assert.equal(call?.function?.name, SUBMIT, 'the call by the name told goes to the client as its own tool')
    const fourth = [...history, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: '{}' }]
    const third = await continueWith(s, first, [tool('Read'), tool(SUBMIT), tool(EXTRA)], 'done', 2, fourth)
    const reg = s.registration()
    assert.ok(third.text.includes(`${EXTRA}: ${callableOf(reg, EXTRA)}`), `the next new tool is told:\n${third.text}`)
    assert.ok(!third.text.includes(`${SUBMIT}:`), `the tool told before is not repeated:\n${third.text}`)
  } finally {
    await s.bridge.close().catch(() => {})
    s.restore()
  }
})

test('一次加了三十个工具：只列二十个，并写明还有十个', { timeout: 60_000 }, async () => {
  const s = harness()
  try {
    const first = await firstCall(s, [tool('Read')])
    const many = added(30)
    const { text } = await continueWith(s, first, [tool('Read'), ...many])
    const reg = s.registration()
    const lines = text.split('\n').filter((l) => /^- mcp__lab__probe_\d+: /.test(l))
    assert.equal(lines.length, 20, `twenty lines, not ${lines.length}:\n${text}`)
    for (const line of lines) {
      const client = line.slice(2, line.indexOf(': '))
      assert.equal(line, `- ${client}: ${callableOf(reg, client)}`)
    }
    assert.match(text, /\(10 more, see the list in load_skill\)/)
  } finally {
    await s.bridge.close().catch(() => {})
    s.restore()
  }
})

test('中止之后设备又被换掉：旧设备上还没告诉模型的名字，换设备送结果时仍然列出', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quick-discovered-'))
  const abort = new AbortController()
  let s
  try {
    s = harness(dir, { onCall: (call) => { if (call.body.eventType === 'putOutpost' && s.registrations() === 2) abort.abort() } })
    const first = await firstCall(s, [tool('Read')])
    const grown = [tool('Read'), tool(SUBMIT)]
    // The device is re-registered with the new tool, the client gives up
    // before the result goes out, and then the device is gone as well.
    const res = await request(s.bridge, grown, first.messages, { ...options, signal: abort.signal })
    assert.equal(res.status, 499, 'the client gave up')
    assert.equal(first.ws.results().length, 0, 'the result was never sent')
    await s.bridge.close()
    // The thread is rebound: what the old device never told travels with it.
    const pending = request(s.bridge, grown, first.messages)
    const ws = await until(() => FakeSocket.open[1], 'the new socket')
    const told = await until(() => ws.userMessages()[0], 'the result as a message')
    assert.ok(told.text.includes(`${SUBMIT}: ${callableOf(s.registration(), SUBMIT)}`), `the message names it:\n${told.text}`)
    ws.emit({ type: 'text_delta', thread_id: told.thread_id, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: told.thread_id, payload: {} })
    assert.ok(await pending, 'the rebound request was served')
  } finally {
    if (s) { await s.bridge.close().catch(() => {}); s.restore() }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('设备被换掉后经 deliverAfterRebind 送结果，同时多了一个工具：那条消息里同样有这个可调用名', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quick-discovered-'))
  let s
  try {
    s = harness(dir)
    const first = await firstCall(s, [tool('Read')])
    await s.bridge.close()
    // The thread outlives its device: the next request rebinds it, and the
    // grown tool list goes with it.
    const pending = request(s.bridge, [tool('Read'), tool(SUBMIT)], first.messages)
    const ws = await until(() => FakeSocket.open[1], 'the new socket')
    const told = await until(() => ws.userMessages()[0], 'the result as a message')
    const reg = s.registration()
    assert.ok(told.text.includes(`${SUBMIT}: ${callableOf(reg, SUBMIT)}`), `the message names it:\n${told.text}`)
    assert.match(told.text, /call load_skill/)
    ws.emit({ type: 'text_delta', thread_id: told.thread_id, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: told.thread_id, payload: {} })
    assert.ok(await pending, 'the rebound request was served')
  } finally {
    if (s) { await s.bridge.close().catch(() => {}); s.restore() }
    rmSync(dir, { recursive: true, force: true })
  }
})
