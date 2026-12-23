// A Codex sub-agent must work on its own task, not on that of the agent that
// started it.
//
// Live 2026-12-23: three sub-agents were started as forks of one conversation.
// Each request held the parent's whole history, its spawn calls included. One
// waited for the other two, one reported on them, one did the parent's job.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const exec = { type: 'function', function: { name: 'exec_command', description: 'run', parameters: { type: 'object', properties: {} } } }
const reminder = (t) => ({ role: 'user', content: `<system-reminder>\n${t}\n</system-reminder>` })
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const mail = (type, to, from, text) => ({ role: 'user', content: `Message Type: ${type}\nTask name: ${to}\nSender: ${from}\nPayload:\n${text}` })
const NOTICE = 'You are now a newly spawned child agent. The preceding conversation is inherited parent context.'
const PARENT_ASK = '把整个应用和安卓版对齐'
const fork = (name, task, later = []) => [
  { role: 'system', content: 'You are Codex, a coding agent.' },
  { role: 'user', content: '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nuse tabs\n</INSTRUCTIONS>' },
  { role: 'user', content: PARENT_ASK },
  { role: 'assistant', content: '先看差异', tool_calls: [call('c1', 'exec_command', { cmd: 'git diff' })] },
  { role: 'tool', tool_call_id: 'c1', content: 'diff output' },
  { role: 'assistant', content: '', tool_calls: [call('s0', 'collaboration__spawn_agent', { task_name: 'bad_name', message: 'x' })] },
  { role: 'tool', tool_call_id: 's0', content: 'agent_name must use only lowercase letters' },
  { role: 'assistant', content: '', tool_calls: [call('s1', 'collaboration__spawn_agent', { task_name: 'parsers', message: '做解析器' }), call('s2', 'collaboration__spawn_agent', { task_name: 'widget', message: '做小组件' })] },
  { role: 'tool', tool_call_id: 's1', content: '{"task_name":"/root/parsers"}' },
  { role: 'tool', tool_call_id: 's2', content: '{"task_name":"/root/widget"}' },
  reminder(NOTICE),
  reminder('<multi_agent_role>worker</multi_agent_role>'),
  mail('NEW_TASK', `/root/${name}`, '/root', task),
  ...later,
]
const steps = [
  { role: 'assistant', content: '开始', tool_calls: [call('w1', 'exec_command', { cmd: 'ls' })] },
  { role: 'tool', tool_call_id: 'w1', content: 'Widget.swift' },
]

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

function sseEvents(text) {
  return text.split('\n\n').map((b) => b.trim()).filter((b) => b.startsWith('data: ') && b !== 'data: [DONE]').map((b) => JSON.parse(b.slice(6)))
}

function nativeHarness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const priming = async (i = 0) => {
    const ws = await until(() => FakeSocket.open[i], `socket ${i}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    return { ws, tid: ws.userMessages()[0].thread_id }
  }
  const loadSkill = async (ws, tid) => {
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
  }
  return { bridge, logs, restore, priming, loadSkill }
}

let seq = 0
function textHarness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const logs = []
  const outpost = {
    direct: true,
    outpostId: async () => '',
    session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }),
  }
  const sessions = createSessionStore()
  const identity = `empty-turn-${++seq}`
  const ask = (body, options = {}, effortHeader) => handleChatCompletions({
    body: { model: 'smart', ...body },
    outpostMgr: { ensure: async () => outpost },
    sessions,
    options: { identity, log: (l) => logs.push(l), ...options },
    effortHeader,
  })
  return {
    ask,
    logs,
    socket: () => until(() => FakeSocket.open[0], 'the Quick socket'),
    restore() { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket },
  }
}
async function turnAt(ws, n) {
  await until(() => ws.userMessages().length >= n, `user message #${n}`)
  return ws.userMessages()[n - 1].thread_id
}


const reply = (ws, tid, text) => {
  if (text) ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}
const content = async (res) => (await res.json()).choices[0].message.content

const TASK = `只做小组件：${'逐个核对两边的文件，缺的行为补上。'.repeat(16)}`

/** What the model gets to read as the conversation, without the instructions. */
function checkFork(text) {
  assert.ok(text.includes(TASK))
  assert.ok(!text.includes(PARENT_ASK), 'the job of the parent is not its own')
  assert.ok(!/git diff|diff output/.test(text), 'nor are the steps of the parent')
  assert.ok(!/spawn_agent|\/root\/parsers/.test(text), 'nor the other sub-agents')
  assert.ok(!/Message Type: NEW_TASK/.test(text))
}

test('native: a forked sub-agent opens with its own task and nothing of the parent', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages: fork('widget', TASK) })
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    checkFork(ws.userMessages()[1].payload?.text ?? ws.userMessages()[1].text)
    reply(ws, tid, '好的')
    assert.equal((await pending).status, 200)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('native: the next request of a sub-agent stays on its thread', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  const ask = (later) => h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages: fork('widget', TASK, later) }, { sessionKey: 's#widget' })
  try {
    const first = ask([])
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    reply(ws, tid, '做完了')
    assert.equal((await first).status, 200)
    const second = ask([{ role: 'assistant', content: '做完了' }, mail('MESSAGE', '/root/widget', '/root', '再补测试')])
    await until(() => ws.userMessages().length >= 3, 'the follow-up')
    const p = ws.userMessages()[2]
    assert.equal(p.thread_id, tid)
    const text = p.payload?.text ?? p.text
    assert.match(text, /Message from \/root:\n再补测试/)
    assert.ok(!text.includes(PARENT_ASK))
    reply(ws, tid, '好的')
    assert.equal((await second).status, 200)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('text path: a forked sub-agent opens with its own task too', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, tools: [exec], messages: fork('widget', TASK) })
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    checkFork(ws.userMessages()[0].text)
    reply(ws, tid, '好的')
    assert.equal((await pending).status, 200)
  } finally { h.restore() }
})

test('the rewritten conversation is the same on every later request', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const first = adoptSubagent(fork('widget', TASK))
  const later = adoptSubagent(fork('widget', TASK, steps))
  assert.deepEqual(later.slice(0, first.length), first)
  assert.deepEqual(later.slice(first.length), steps)
  assert.equal(adoptSubagent(first), first)
})

test('a long task is kept whole, and a fork of a fork takes the last task', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const long = `开头${'x'.repeat(40_000)}结尾`
  const text = (list) => list.filter((m) => m.role === 'user').map((m) => m.content).join('\n')
  assert.ok(text(adoptSubagent(fork('widget', long))).includes(long))
  const nested = text(adoptSubagent([...fork('widget', TASK, steps), reminder(NOTICE), mail('NEW_TASK', '/root/widget/icons', '/root/widget', long)]))
  assert.ok(nested.includes(long))
  assert.ok(!nested.includes(TASK))
})

test('a task too short to stand by itself brings notes of the work before it', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const text = adoptSubagent(fork('widget', '做第二项')).at(-1).content
  assert.ok(text.startsWith('做第二项\n\nNotes from the main chat'))
  assert.ok(text.includes(PARENT_ASK))
  assert.match(text, /The other work in them is done there, not here/)
  assert.ok(!/spawn_agent|\/root\/parsers/.test(text), 'the starts of sub-agents are left out')
})

test('a sub-agent without inherited history gets its task as the request; other chats are left alone', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const [only] = adoptSubagent([mail('NEW_TASK', '/root/a', '/root', '查日志')])
  assert.equal(only.content, '查日志')
  const [result] = adoptSubagent([mail('FINAL_ANSWER', '/root', '/root/a', '查完了')])
  assert.equal(result.content, 'Result of the sub-agent /root/a:\n查完了')
  const plain = [
    { role: 'user', content: `日志里写着 "${NOTICE}"，还有\nMessage Type: NEW_TASK\nTask name: /root/a\nSender: /root\nPayload:\nx` },
    { role: 'assistant', content: '是的' },
  ]
  assert.equal(adoptSubagent(plain), plain)
  const parent = fork('widget', 'x').slice(0, 10)
  assert.equal(adoptSubagent(parent), parent)
})

test('a fork keeps every setup block of a joined message', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const joined = '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\n规则一\n</INSTRUCTIONS>\n<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>\n修一下组件'
  const list = adoptSubagent([{ role: 'user', content: joined }, { role: 'assistant', content: '好' }, reminder(NOTICE), mail('NEW_TASK', '/root/widget', '/root', TASK)])
  const all = list.map((m) => m.content).join('\n')
  assert.match(all, /规则一/)
  assert.match(all, /<cwd>\/repo<\/cwd>/)
  assert.ok(!all.includes('修一下组件'))
})

test('a fork of a fork whose notice is in the system text opens with its own task', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const own = `画图标：${'一个一个来。'.repeat(60)}`
  const base = [
    { role: 'system', content: `base\n${NOTICE}` }, { role: 'user', content: PARENT_ASK },
    mail('NEW_TASK', '/root/a', '/root', TASK), { role: 'assistant', content: '我是父代理' },
    mail('NEW_TASK', '/root/a/b', '/root/a', own),
  ]
  const first = adoptSubagent(base)
  assert.deepEqual(first.slice(1).map((m) => m.content), [own])
  const later = adoptSubagent([...base, { role: 'assistant', content: '画好了' }, mail('NEW_TASK', '/root/a/b', '/root/a', '再画一个')])
  assert.deepEqual(later.slice(1).map((m) => m.content), [own, '画好了', '再画一个'], 'a later task of the same agent does not move the opening')
})

test('pictures of a message between agents stay with it', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
  const m = mail('NEW_TASK', '/root/a', '/root', TASK)
  const [out] = adoptSubagent([{ role: 'user', content: [{ type: 'text', text: m.content }, image] }])
  assert.deepEqual(out.content, [{ type: 'text', text: TASK }, image])
})
