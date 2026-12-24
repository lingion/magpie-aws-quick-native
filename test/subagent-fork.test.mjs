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
// The gateway sends neighbouring user messages as one, a blank line between them
// (mergeTurns and buildChat): this is the shape real requests arrive in.
const TIME = '<current_time_reminder>It is 2026-12-23 16:58:45 UTC.</current_time_reminder>'
const partsOf = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c)
const asSent = (list) => list.reduce((out, m) => {
  const prev = out.at(-1)
  if (m.role !== 'user' || prev?.role !== 'user') return [...out, m]
  const content = typeof prev.content === 'string' && typeof m.content === 'string'
    ? `${prev.content}\n\n${m.content}`
    : [...partsOf(prev.content), ...partsOf(m.content).map((p, i) => (i === 0 && p.type === 'text' ? { ...p, text: `\n\n${p.text}` } : p))]
  return [...out.slice(0, -1), { role: 'user', content }]
}, [])
const sentFork = (name, task, later = []) => asSent([...fork(name, task), reminder(TIME), ...later])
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
  const identity = `subagent-fork-${++seq}`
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

const userText = (list) => list.filter((m) => m.role === 'user').map((m) => partsOf(m.content).map((p) => p.text ?? '').join('')).join('\n')

test('native: a fork whose notice and task arrive as one message opens with its own task', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  const ask = (later) => h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages: sentFork('widget', TASK, later) }, { sessionKey: 's#joined' })
  try {
    const first = ask([])
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    checkFork(ws.userMessages()[1].payload?.text ?? ws.userMessages()[1].text)
    reply(ws, tid, '做完了')
    assert.equal((await first).status, 200)
    const second = ask([{ role: 'assistant', content: '做完了' }, mail('MESSAGE', '/root/widget', '/root', '再补测试'), reminder(TIME)])
    await until(() => ws.userMessages().length >= 3, 'the follow-up')
    const p = ws.userMessages()[2]
    assert.equal(p.thread_id, tid)
    const text = p.payload?.text ?? p.text
    assert.match(text, /Message from \/root:\n再补测试/)
    assert.ok(!text.includes(PARENT_ASK) && !text.includes(TASK))
    reply(ws, tid, '好的')
    assert.equal((await second).status, 200)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('text path: a fork that arrives as one message opens with its own task too', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, tools: [exec], messages: sentFork('widget', TASK) })
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    checkFork(ws.userMessages()[0].text)
    reply(ws, tid, '好的')
    assert.equal((await pending).status, 200)
  } finally { h.restore() }
})

test('a joined fork ends with the bare task, and opens the same way on every later request', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const first = adoptSubagent(sentFork('widget', TASK))
  assert.equal(first.at(-1).content, TASK)
  checkFork(userText(first))
  const later = adoptSubagent(sentFork('widget', TASK, steps))
  assert.deepEqual(later.slice(0, first.length), first)
  assert.deepEqual(later.slice(first.length), steps)
  // A task the agent later sent to itself does not become the opening.
  const own = [...steps, { role: 'assistant', content: '交给自己' }, mail('NEW_TASK', '/root/widget', '/root/widget', '继续')]
  const again = adoptSubagent(sentFork('widget', TASK, own))
  assert.deepEqual(again.slice(0, first.length), first)
  assert.equal(again.at(-1).content, '继续')
})

test('a joined fork of a fork takes its own task; a short one brings notes', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const own = `画图标：${'一个一个来。'.repeat(60)}`
  const nested = adoptSubagent(asSent([...fork('widget', TASK), reminder(TIME), ...steps, reminder(NOTICE), mail('NEW_TASK', '/root/widget/icons', '/root/widget', own), reminder(TIME)]))
  assert.equal(nested.at(-1).content, own)
  assert.ok(!userText(nested).includes(TASK))
  const short = adoptSubagent(sentFork('widget', '做第二项')).at(-1).content
  assert.ok(short.startsWith('做第二项\n\nNotes from the main chat'))
  assert.ok(short.includes(PARENT_ASK))
})

test('a joined fork with a picture keeps it with the task', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
  const list = fork('widget', TASK)
  list.push({ role: 'user', content: [{ type: 'text', text: list.pop().content }, image] })
  const out = adoptSubagent(asSent([...list, reminder(TIME)]))
  assert.deepEqual(out.at(-1).content, [{ type: 'text', text: TASK }, image])
  assert.ok(!userText(out).includes(PARENT_ASK))
})

test('a report joined with reminders or with a second report is said in plain words', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const root = [{ role: 'user', content: PARENT_ASK }, { role: 'assistant', content: '等结果' }]
  const out = adoptSubagent(asSent([...root, reminder(TIME), mail('FINAL_ANSWER', '/root', '/root/a', '甲做完'), mail('FINAL_ANSWER', '/root', '/root/b', '乙做完'), reminder(TIME)]))
  assert.equal(out.length, 3, 'one message stays one')
  assert.equal(out[2].content, [reminder(TIME).content, 'Result of the sub-agent /root/a:\n甲做完', reminder(TIME).content, 'Result of the sub-agent /root/b:\n乙做完'].join('\n\n'))
  assert.deepEqual(out.slice(0, 2), root)
})

test('a fork notice or a task quoted in a message or a report starts no fork', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const quote = `${reminder(NOTICE).content}\n\n${mail('NEW_TASK', '/root/x', '/root', 'x').content}`
  const asked = [{ role: 'user', content: PARENT_ASK }, { role: 'assistant', content: '嗯' }, { role: 'user', content: `看这段记录：\n\n${quote}` }]
  assert.equal(adoptSubagent(asked), asked)
  const reported = adoptSubagent([...asked.slice(0, 2), mail('FINAL_ANSWER', '/root', '/root/a', `日志如下：\n\n${quote}\n\n以上。`)])
  assert.equal(reported[0].content, PARENT_ASK)
  assert.ok(reported.at(-1).content.includes(quote) && reported.at(-1).content.endsWith('以上。'))
})

test('a fork keeps the setup the gateway joined after the words of the user', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const setup = '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\n规则一\n</INSTRUCTIONS>\n<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>'
  const list = adoptSubagent(asSent([
    { role: 'user', content: '修一下组件' }, { role: 'user', content: setup }, { role: 'assistant', content: '好' },
    reminder('<command_sessions>none</command_sessions>'), reminder('<developer_instructions>说中文</developer_instructions>'), { role: 'assistant', content: '嗯' },
    reminder(NOTICE), mail('NEW_TASK', '/root/widget', '/root', TASK), reminder(TIME),
  ]))
  const all = userText(list)
  assert.match(all, /规则一/)
  assert.match(all, /<cwd>\/repo<\/cwd>/)
  assert.match(all, /说中文/)
  assert.ok(!all.includes('修一下组件'))
})

const agents = (dir) => `# AGENTS.md instructions for ${dir}\n\n<INSTRUCTIONS>\n规则 ${dir}\n</INSTRUCTIONS>`
const ownFork = [reminder(NOTICE), mail('NEW_TASK', '/root/widget', '/root', TASK), reminder(TIME)]

test('rules quoted by the user do not replace the rules of the session', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const quoted = { role: 'user', content: `别的仓库里写着：\n\n${agents('/QUOTED')}\n\n为什么？` }
  for (const head of [agents('/REAL'), `修一下\n\n${agents('/REAL')}`]) {
    const all = userText(adoptSubagent(asSent([{ role: 'user', content: head }, { role: 'assistant', content: '好' }, quoted, { role: 'assistant', content: '嗯' }, ...ownFork])))
    assert.match(all, /规则 \/REAL/)
    assert.ok(!all.includes('QUOTED'))
  }
})

test('a picture the parent got from a tool stays with the parent', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
  const out = adoptSubagent(asSent([{ role: 'user', content: PARENT_ASK }, { role: 'assistant', content: '好' }, { role: 'user', content: [image] }, ...ownFork]))
  assert.ok(!JSON.stringify(out).includes('image_url'))
  assert.equal(out.at(-1).content, TASK)
})

test('words the user adds before the first reply leave the opening as it was', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
  const before = [{ role: 'user', content: PARENT_ASK }, { role: 'assistant', content: '好' }, ...ownFork]
  const first = adoptSubagent(asSent(before))
  for (const added of ['顺便改 Y', [{ type: 'text', text: '看图' }, image]]) {
    for (const tail of [[], [reminder(TIME)]]) {
      const later = adoptSubagent(asSent([...before, { role: 'user', content: added }, ...tail]))
      assert.deepEqual(later.slice(0, first.length), first)
      const rest = JSON.stringify(later.slice(first.length))
      assert.ok(rest.includes(typeof added === 'string' ? added : '看图'))
      assert.equal(rest.includes('image_url'), typeof added !== 'string')
    }
  }
})

test('a fork whose setup arrives in the same message opens with its task', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const out = adoptSubagent(asSent([{ role: 'user', content: agents('/REAL') }, ...ownFork]))
  assert.equal(out.at(-1).content, TASK)
  assert.match(userText(out), /规则 \/REAL/)
  assert.ok(!userText(out).includes('Message Type:'))
})

test('long inputs with unclosed blocks take no noticeable time', async () => {
  const { adoptSubagent } = await import('../lib/subagent.mjs')
  const parent = (text) => asSent([{ role: 'user', content: text }, { role: 'assistant', content: '好' }, ...ownFork])
  const inputs = [
    parent(`日志${'\n'.repeat(60_000)}完`),
    parent('x\n\n# AGENTS.md instructions for /a\n\n'.repeat(12_000)),
    parent('x\n\n<environment_context>\n\n'.repeat(18_000)),
    [{ role: 'user', content: `${ownFork.map((m) => m.content).join('\n\n')}${'\n\n<system-reminder>\nabc'.repeat(18_000)}` }],
  ]
  for (const input of inputs) {
    const began = performance.now()
    adoptSubagent(input)
    const took = performance.now() - began
    assert.ok(took < 500, `${Math.round(took)} ms`)
  }
})
