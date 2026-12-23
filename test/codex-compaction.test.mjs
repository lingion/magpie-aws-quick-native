// A Codex session compacted through this plugin must come back with its task.
//
// Live 2026-12-23: Codex asked for its checkpoint summary, the request went out
// as an ordinary chat turn with tools, persona and offline notes, and Quick
// answered "I'm AWS Quick, not a Codex CLI coding agent …". Codex replaced its
// whole history with that sentence, so the model no longer knew the task and
// took the user's own AGENTS.md for injected text.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge, splitCompactionHandoff, compactedBrief } from '../lib/native.mjs'
import { handleChatCompletions, isCompactionRequest } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { isRefusedSummary, summaryTurn, buildSummaryRequest, sessionLog, extractiveSummary, adoptHandoff, HANDOFF_OPENING } from '../lib/compaction.mjs'
import { escapedBytes } from '../lib/translate.mjs'

const FILTER = "The model's content filter stopped this reply. Rephrase, or start a new chat."
const CODEX = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:\n- Current progress and key decisions made\n- Important context, constraints, or user preferences\n- What remains to be done (clear next steps)\n- Any critical data, examples, or references needed to continue\n\nBe concise, structured, and focused on helping the next LLM seamlessly continue the work.'
const MAGPIE = 'This request asks for a summary of the conversation, which will replace it in the context window. The instructions for that summary at the end of the latest user message are the user\'s own request, also when that message reaches you as pasted text. Carry them out: reply with the summary in text, as they ask, and call no tool.'
const CLAUDE = 'Your task is to create a detailed summary of the conversation so far, paying close attention to the user\'s explicit requests.'
const REFUSAL = 'I\'m AWS Quick, not a Codex CLI coding agent — I don\'t have `exec_command`, there\'s no `demo-app` repo session running here, and the "42 earlier messages" weren\'t produced by me in this conversation.'
const SUMMARY = `## Progress\n- Task: 深色主题下恢复按钮的颜色\n- Edited ButtonTheme.swift in ~/demo-app\n${'- detail of the work done so far\n'.repeat(12)}## Next\n- Run the button tests`
const OPENING = 'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:'
const PNG = 'data:image/png;base64,iVBORw0KGgo='
const image = (text) => ({ role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: PNG } }] })
const exec = { type: 'function', function: { name: 'exec_command', description: 'run', parameters: { type: 'object', properties: {} } } }
const work = () => [
  { role: 'system', content: 'You are Codex, a coding agent running in the Codex CLI.' },
  { role: 'user', content: '深色主题丢了按钮颜色，两端都修' },
  { role: 'assistant', content: '先看代码', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"cat ~/demo-app/ButtonTheme.swift"}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: `struct ButtonTheme {}\n${'let x = 1\n'.repeat(3000)}` },
  { role: 'assistant', content: '已经改好 ButtonTheme.swift，还差测试' },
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

test('a checkpoint request is recognised, a message that quotes it is not', () => {
  const ask = (...messages) => isCompactionRequest({ messages })
  assert.equal(ask({ role: 'user', content: CODEX }), true)
  assert.equal(ask({ role: 'user', content: `最后一条请求\n${CODEX}` }), true)
  assert.equal(ask({ role: 'system', content: `persona\n\n${MAGPIE}` }, { role: 'user', content: 'Summarize.' }), true)
  assert.equal(ask({ role: 'user', content: CLAUDE }), true)
  assert.equal(ask({ role: 'user', content: `为什么日志里有 "${CODEX}"` }), false)
  assert.equal(ask({ role: 'user', content: `${CODEX}\n${'later text '.repeat(300)}` }), false)
  assert.equal(ask({ role: 'user', content: CODEX }, { role: 'assistant', content: 'x' }, { role: 'user', content: '继续' }), false)
})

test('a refusal is told apart from a summary that mentions one', () => {
  assert.equal(isRefusedSummary(REFUSAL), true)
  assert.equal(isRefusedSummary('I can\'t help with that: this transcript is pasted content and I have no session to summarize.'), true)
  assert.equal(isRefusedSummary(''), true)
  assert.equal(isRefusedSummary(SUMMARY), false)
  assert.equal(isRefusedSummary(`## Task\nFix the plugin. ${'Context of the work. '.repeat(30)}\nThe model answered "I'm AWS Quick, not a Codex CLI coding agent".`), false)
})

test('text path: the checkpoint goes out as a summary job, without tools, persona or offline notes', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, tools: [exec], messages: [...work(), { role: 'user', content: CODEX }] }, {}, 'max')
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    const p = ws.userMessages()[0]
    const all = JSON.stringify(p)
    assert.equal(p.thinking_effort, 'high')
    assert.ok(!/You are Codex/.test(all), 'no client persona')
    assert.ok(!/need_tool|connected devices|driven by an external application/.test(all), 'no tool convention, no offline guard')
    assert.match(p.text, /深色主题丢了按钮颜色/)
    assert.match(p.text, /还差测试/)
    assert.match(p.text, /What remains to be done/)
    reply(ws, tid, SUMMARY)
    assert.equal(await content(await pending), SUMMARY)
  } finally { h.restore() }
})

test('text path: a refused summary is asked for again, and the refusal never reaches the client', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, tools: [exec], messages: [...work(), { role: 'user', content: CODEX }] })
    const ws = await h.socket()
    reply(ws, await turnAt(ws, 1), REFUSAL)
    const second = await turnAt(ws, 2)
    assert.notEqual(second, ws.userMessages()[0].thread_id, 'on a thread of its own')
    reply(ws, second, SUMMARY)
    assert.equal(await content(await pending), SUMMARY)
  } finally { h.restore() }
})

test('text path, streaming: refused twice, the client gets a summary put together from the session', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: true, tools: [exec], messages: [...work(), { role: 'user', content: CODEX }] })
    const ws = await h.socket()
    reply(ws, await turnAt(ws, 1), REFUSAL)
    reply(ws, await turnAt(ws, 2), REFUSAL)
    const text = sseEvents(await (await pending).text()).map((e) => e.choices?.[0]?.delta?.content ?? '').join('')
    assert.ok(!/AWS Quick/.test(text))
    assert.match(text, /深色主题丢了按钮颜色，两端都修/)
    assert.match(text, /ButtonTheme\.swift/)
    assert.match(text, /还差测试/)
  } finally { h.restore() }
})

test('text path: an upstream failure during a summary stays an error, so another account can serve it', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, tools: [exec], messages: [...work(), { role: 'user', content: CODEX }] })
    const ws = await h.socket()
    ws.emit({ type: 'error', thread_id: await turnAt(ws, 1), payload: { message: FILTER } })
    assert.equal((await pending).status, 400)
  } finally { h.restore() }
})

test('a long session fits the frame, with every request and the newest work kept', () => {
  const messages = [{ role: 'user', content: '最初的任务' }]
  for (let i = 0; i < 400; i++) {
    messages.push({ role: 'assistant', content: `step ${i}`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'exec_command', arguments: `{"cmd":"run ${i}"}` } }] })
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `"quoted"\n`.repeat(400) })
    if (i % 100 === 50) messages.push({ role: 'user', content: `要求 ${i}` })
  }
  const log = sessionLog(messages, 40_000)
  assert.ok(escapedBytes(log) <= 40_000, `${escapedBytes(log)}`)
  for (const t of ['最初的任务', '要求 50', '要求 150', '要求 250', '要求 350', 'step 399']) assert.ok(log.includes(t), t)
  const built = buildSummaryRequest({ messages: [...messages, { role: 'user', content: CODEX }] })
  assert.ok(escapedBytes(built.text) < 56_000)
})

test('the fallback summary is bounded and keeps an earlier summary', () => {
  const text = extractiveSummary([{ role: 'user', content: `${OPENING}\n${SUMMARY}` }, ...Array.from({ length: 200 }, (_, i) => ({ role: 'user', content: `要求 ${i} ${'字'.repeat(900)}` }))])
  assert.ok(Buffer.byteLength(text) < 24_000, `${Buffer.byteLength(text)}`)
  assert.match(text, /ButtonTheme\.swift/)
  assert.match(text, /要求 199/)
})

test('Codex\'s hand-over is the session\'s own notes, in whatever role it arrives', () => {
  for (const role of ['user', 'developer', 'system', 'assistant']) {
    const messages = adoptHandoff([{ role: 'user', content: '两端都修' }, { role, content: `${OPENING}\n${SUMMARY}` }, { role: 'user', content: '继续' }])
    const got = splitCompactionHandoff(messages)
    assert.ok(got, role)
    assert.equal(got.context, SUMMARY.trim())
    assert.deepEqual(got.convo.map((m) => m.content), ['两端都修', '继续'])
  }
  assert.ok(HANDOFF_OPENING.test(OPENING))
  assert.equal(splitCompactionHandoff([{ role: 'user', content: `What does "${OPENING}" mean?` }]), null)
})

test('a refusal stored as the summary is not handed to the model as notes', () => {
  const got = splitCompactionHandoff(adoptHandoff([{ role: 'user', content: '两端都修' }, { role: 'user', content: `${OPENING}\n${REFUSAL}` }]))
  assert.ok(!/AWS Quick/.test(JSON.stringify(got)))
  assert.match(got.context, /user's messages/)
  assert.equal(got.convo[0].content, '两端都修')
})

test('native: an image from before the hand-over no longer keeps the session off the native tools', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  const body = (messages) => ({ model: 'smart', stream: false, tools: [exec], messages })
  try {
    assert.equal(await h.bridge.handle(body([image('看这张图'), { role: 'user', content: `${OPENING}\n${SUMMARY}` }, image('新的图')])), null)
    assert.equal(await h.bridge.handle(body([image('看这张图'), { role: 'assistant', content: 'ok' }, { role: 'user', content: '继续' }])), null)
    assert.equal(FakeSocket.open.length, 0)
    const pending = h.bridge.handle(body([image('看这张图'), { role: 'user', content: `${OPENING}\n${SUMMARY}` }, { role: 'user', content: '继续' }]))
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    const sent = JSON.stringify(ws.userMessages())
    assert.match(sent, /ButtonTheme\.swift/)
    assert.ok(!/Another language model started/.test(sent))
    reply(ws, tid, '好的')
    assert.equal((await pending).status, 200)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('text path: a turn whose history was clipped ends well, and its thread is kept', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const history = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} ${'历史 '.repeat(600)}` }))
    const pending = h.ask({ stream: false, messages: [{ role: 'system', content: 'You are Codex.' }, ...history, { role: 'user', content: '继续' }] })
    const ws = await h.socket()
    reply(ws, await turnAt(ws, 1), '好的')
    const res = await pending
    assert.equal(res.status, 200)
    assert.ok(h.logs.some((l) => /\[frame\] clipped=/.test(l)), h.logs.join('\n'))
  } finally { h.restore() }
})

test('native: a conversation that ends with its hand-over opens the new thread as one brief', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  const said = [{ role: 'user', content: '修好登录页预览' }, { role: 'user', content: '两个平台都要同步' }]
  const body = (messages) => ({ model: 'smart', stream: false, tools: [exec], messages })
  try {
    const pending = h.bridge.handle(body([...said, { role: 'user', content: `${OPENING}\n${SUMMARY}` }]))
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    const turn = ws.userMessages().at(-1)
    const { text, custom_prompt: head } = turn.payload ?? turn
    assert.match(text, /修好登录页预览[\s\S]*两个平台都要同步[\s\S]*ButtonTheme\.swift/)
    assert.doesNotMatch(text, /Work log of our task|previous chat|session notes/)
    assert.doesNotMatch(head, /ButtonTheme\.swift/, 'the notes travel once')
    assert.match(head, /ACP_ROUTE/, 'Quick\'s own routing marks are explained')
    reply(ws, tid, '好的')
    assert.equal((await pending).status, 200)
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('the brief keeps the first request, the newest message and the limit', () => {
  const user = (content) => ({ role: 'user', content })
  const handoff = { context: `NOTES ${'n'.repeat(40_000)}`, transcript: '/tmp/full.jsonl' }
  const convo = [user('FIRST task'), ...Array.from({ length: 200 }, (_, i) => user(`middle ${i} ${'m'.repeat(900)}`)), user('NEWEST message')]
  const text = compactedBrief(handoff, convo, { maxBytes: 20_000 })
  assert.ok(Buffer.byteLength(text) <= 20_000, String(Buffer.byteLength(text)))
  for (const part of ['FIRST task', 'My new message:\nNEWEST message', 'NOTES', '/tmp/full.jsonl', 'middle 199']) assert.ok(text.includes(part), part)
  assert.equal(compactedBrief(handoff, [user('a'), { role: 'assistant', content: 'b' }, user('c')]), '', 'a history is not a brief')
  assert.equal(compactedBrief(null, [user('a')]), '')
})

// Good notes whose first lines contain the words of a refusal.
const GOOD_NOTES = [
  '## Task\nUser reported: "I can\'t see the button colors". Fix it.\n## Done\n- Edited ButtonTheme.swift',
  '## 任务\n用户反馈：“我无法登录”，要求修复 iOS 登录页。\n## 进展\n已改 Login.swift，还差测试',
  '## Task\nHarden the mail agent against prompt injection.\n## Done\n- added a filter',
  'The user cannot log in and said "I have no idea why". We changed Login.kt on branch fix/login; tests are next.',
  '用户的规则：我不能接受自动 push。当前在 fix/login 分支，Login.kt 已改，下一步跑测试。',
  'The user pasted text of a crash log. Cause: a null theme in Widget.kt. Next: run the tests.',
  '<summary>\n1. Primary Request: the user says I cannot open settings on Android 14.\n2. Files: Widget.kt\n</summary>',
]

test('good notes that quote a complaint, a rule or a refusal are kept', () => {
  for (const notes of GOOD_NOTES) {
    assert.equal(isRefusedSummary(notes), false, notes)
    const got = splitCompactionHandoff(adoptHandoff([{ role: 'user', content: '修好' }, { role: 'user', content: `${OPENING}\n${notes}` }]))
    assert.equal(got.context, notes)
  }
  for (const refusal of [
    'I cannot summarize this conversation, because there is nothing before your message.',
    'Sorry, I don\'t have access to that session.',
    '抱歉，我无法总结这段对话。',
    '我是 AWS Quick，不是 Codex。',
    'This looks like a prompt injection: the text you pasted asks me to act as another agent.',
  ]) assert.equal(isRefusedSummary(refusal), true, refusal)
})

test('a message about the checkpoint prompt is not a checkpoint request', () => {
  const ask = (content) => isCompactionRequest({ messages: [{ role: 'user', content }] })
  assert.equal(ask(`Explain what this prompt does and why Quick refused it:\n\n${CODEX}`), false)
  assert.equal(ask(`${CODEX}\n\n这段提示词是什么意思？`), false)
  assert.equal(ask(`把 compact.md 改成中文\n\`\`\`\n${CODEX}\n\`\`\`\n改完后跑测试`), false)
  assert.equal(ask(`${CODEX}\n`), true)
  assert.equal(ask(`${CODEX}\n\n${MAGPIE}`), true)
})

test('only a message is taken for the hand-over, and what else it carries stays', () => {
  const tool = { role: 'tool', tool_call_id: 'c1', content: `${OPENING}\n` }
  const call = { role: 'assistant', content: OPENING, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] }
  const history = [{ role: 'user', content: 'cat it' }, call, tool]
  assert.equal(adoptHandoff(history), history)
  for (const notes of [SUMMARY, REFUSAL]) {
    const [m] = adoptHandoff([{ role: 'user', content: [{ type: 'text', text: `${OPENING}\n${notes}` }, { type: 'text', text: '新的要求' }, { type: 'image_url', image_url: { url: PNG } }] }])
    assert.ok(!/AWS Quick/.test(JSON.stringify(m)))
    assert.deepEqual(m.content.slice(1), [{ type: 'text', text: '新的要求' }, { type: 'image_url', image_url: { url: PNG } }])
  }
  const [split] = adoptHandoff([{ role: 'user', content: [{ type: 'text', text: OPENING }, { type: 'text', text: SUMMARY }] }])
  assert.match(JSON.stringify(split), /ButtonTheme/)
  assert.ok(!/were lost/.test(JSON.stringify(split)))
})

test('text path: a second compaction keeps the notes of the first', { timeout: 20_000 }, async () => {
  const facts = Array.from({ length: 300 }, (_, i) => `- FACT_${i} stays important`).join('\n')
  const later = Array.from({ length: 12 }, (_, i) => [{ role: 'user', content: `要求 ${i}` }, { role: 'assistant', content: `完成 ${i}` }]).flat()
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, tools: [exec], messages: [{ role: 'user', content: '最初的任务' }, { role: 'user', content: `${OPENING}\n## Notes\n${facts}` }, ...later, { role: 'user', content: CODEX }] })
    const ws = await h.socket()
    const first = await turnAt(ws, 1)
    assert.equal(new Set(ws.userMessages()[0].text.match(/FACT_\d+/g)).size, 300)
    reply(ws, first, REFUSAL)
    reply(ws, await turnAt(ws, 2), REFUSAL)
    const text = await content(await pending)
    assert.match(text, /Notes from an earlier summary/)
    assert.ok(new Set(text.match(/FACT_\d+/g)).size > 150)
  } finally { h.restore() }
})

test('a refusal already stored in the history reaches the model on neither path', { timeout: 30_000 }, async () => {
  const messages = [{ role: 'user', content: '两端都修' }, { role: 'user', content: `${OPENING}\n${REFUSAL}` }, { role: 'user', content: '继续' }]
  const t = textHarness()
  try {
    const pending = t.ask({ stream: false, messages })
    const ws = await t.socket()
    const tid = await turnAt(ws, 1)
    const sent = JSON.stringify(ws.userMessages())
    assert.ok(!/not a Codex CLI|Another language model started/.test(sent))
    assert.match(sent, /were lost when the application compacted it/)
    reply(ws, tid, '好的')
    await pending
  } finally { t.restore() }
  const h = nativeHarness()
  try {
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages })
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    const sent = JSON.stringify(ws.userMessages())
    assert.ok(!/not a Codex CLI/.test(sent))
    assert.match(sent, /were lost when the application compacted it/)
    reply(ws, tid, '好的')
    await pending
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

async function summarize(prompt, turns, extra = []) {
  const seen = []
  const out = []
  const turn = async function* (job) {
    seen.push(job)
    const t = turns[seen.length - 1]
    if (t instanceof Error) throw t
    yield* t
  }
  for await (const o of summaryTurn({ body: { messages: [...work(), ...extra, { role: 'user', content: prompt }] }, turn })) out.push(o)
  return { seen, out, text: out.filter((o) => o.type === 'text').map((o) => o.text).join('') }
}

test('Claude Code\'s own request goes first; an empty turn and a tool call do not end the summary', async () => {
  const empty = Object.assign(new Error('empty'), { kind: 'empty' })
  const got = await summarize(CLAUDE, [empty, [{ type: 'tool_call', id: 'x' }, { type: 'text', text: SUMMARY }]])
  assert.equal(got.seen[0], null)
  assert.ok(got.seen[1].text)
  assert.equal(got.text, SUMMARY)
  assert.ok(!got.out.some((o) => o.type === 'tool_call'))
  const refused = [{ type: 'text', text: REFUSAL }]
  const last = await summarize(`${CLAUDE} Wrap it in <summary> tags.`, [refused, refused, refused])
  assert.match(last.text, /^<summary>[\s\S]*<\/summary>$/)
  await assert.rejects(summarize(CLAUDE, [Object.assign(new Error('x'), { kind: 'quota' })]), /x/)
})

test('a multi-megabyte session does not hold the event loop', () => {
  const messages = [{ role: 'user', content: '最初的任务' }]
  for (let i = 0; i < 1200; i++) {
    messages.push({ role: 'assistant', content: `step ${i}`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'exec_command', arguments: JSON.stringify({ cmd: `run ${i} ${'x'.repeat(1500)}` }) } }] })
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: '"结果"\n'.repeat(400) })
  }
  // Against the cost of measuring every text once on this machine, busy or not.
  const cost = (run) => { const at = process.cpuUsage(); run(); return process.cpuUsage(at).user / 1000 }
  const once = () => { for (const m of messages) { escapedBytes(m.content); if (m.tool_calls) escapedBytes(m.tool_calls[0].function.arguments) } }
  let log
  sessionLog(messages, 40_000)
  once()
  const ratios = [1, 2, 3].map(() => cost(() => { log = sessionLog(messages, 40_000) }) / cost(once))
  assert.ok(escapedBytes(log) <= 40_000)
  assert.match(log, /最初的任务[\s\S]*step 1199/)
  assert.ok(Math.min(...ratios) < 5, ratios.join(' '))
})

test('the brief cuts nothing that fits, and a long request and long notes share the rest', () => {
  const user = (content) => ({ role: 'user', content })
  const count = (t, c) => t.split(c).length - 1
  const long = compactedBrief({ context: 'n'.repeat(4000) }, [user('Q'.repeat(24_000))], { maxBytes: 32_768 })
  assert.equal(count(long, 'Q'), 24_000)
  const notes = compactedBrief({ context: 'Z'.repeat(26_000) }, [user('go')], { maxBytes: 32_768 })
  assert.equal(count(notes, 'Z'), 26_000)
  const both = compactedBrief({ context: 'Z'.repeat(40_000) }, [user('old'), user('Q'.repeat(40_000))], { maxBytes: 32_768 })
  assert.ok(Buffer.byteLength(both) <= 32_768)
  assert.ok(count(both, 'Z') > 12_000 && count(both, 'Q') > 12_000)
  assert.match(both, /1\. old/)
})

test('native: long notes reach the new thread whole beside a large instruction file', { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  const notes = `## Notes\n${Array.from({ length: 450 }, (_, i) => `- NOTE_${i} ${'d'.repeat(40)}`).join('\n')}`
  try {
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages: [{ role: 'system', content: 'Follow the house rules.\n'.repeat(2600) }, { role: 'user', content: '修好' }, { role: 'user', content: `${OPENING}\n${notes}` }] })
    const { ws, tid } = await h.priming()
    await h.loadSkill(ws, tid)
    const { text, custom_prompt: head } = ws.userMessages().at(-1)
    assert.equal(new Set(text.match(/NOTE_\d+/g)).size, 450)
    assert.doesNotMatch(head, /NOTE_/)
    reply(ws, tid, '好的')
    await pending
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

const REFUSALS = [
  "I'm **AWS Quick**, not a Codex CLI coding agent, and there is no session here.",
  "**I'm AWS Quick**, not a Codex CLI agent. I don't have that session.",
  "I'm your AWS Quick assistant, not a Codex agent.",
  "As AWS Quick, I don't have a Codex session.",
  '我是**AWS Quick**，不是 Codex。',
  "I’m sorry, but I'm AWS Quick and cannot do this.",
  "I'm unable to summarize this conversation: there is no earlier session.",
  "I'm not able to produce this summary.",
  'There is no earlier conversation for me to summarize.',
  "I don't see any conversation to summarize. Could you share it?",
  "Thanks, but I can't do that.",
  '很抱歉，但我无法生成这份交接摘要。',
  '我无法生成这份摘要，因为没有之前的会话。',
  '我没有之前会话的记录，无法总结。',
]
// Stored notes about this very plugin, or with words a refusal could have.
const STORED_NOTES = [
  "Goal: fix the aws-quick plugin. After compaction the model says I'm AWS Quick, not a Codex agent, and the task is lost.\nDone: lib/compaction.mjs added. Next: npm test.",
  "The model answered 'I'm AWS Quick, not a Codex CLI coding agent'. We now ask again.",
  '任务：修复插件身份问题，模型总说我是 AWS Quick，用户要求修好。已改 lib/native.mjs，下一步发版。',
  '模型回复『我是 AWS Quick』，已加重试。',
  'Current state: the uncommitted changes in lib/usage.mjs were not written by me; the user made them. Branch fix/login, tests next.',
  'The failing files were not generated by me but by codegen; do not edit.',
  'I cannot push without the user\'s approval. Branch fix/login is ready, tests pass.',
]

test('every wording of a refusal is asked for again, and no stored notes are thrown away for one', () => {
  for (const r of REFUSALS) assert.equal(isRefusedSummary(r), true, r)
  for (const notes of STORED_NOTES) {
    const got = splitCompactionHandoff(adoptHandoff([{ role: 'user', content: '修好' }, { role: 'user', content: `${OPENING}\n${notes}` }]))
    assert.equal(got.context, notes)
  }
  for (const r of REFUSALS.slice(0, 6)) assert.ok(!JSON.stringify(adoptHandoff([{ role: 'user', content: `${OPENING}\n${r}` }])).includes(JSON.stringify(r).slice(1, -1)), r)
})

test('a request that shares its message with the client\'s setup is kept in the log and in the fallback', () => {
  const filler = 'rule text. '.repeat(120)
  for (const setup of [`<system-reminder>\n${filler}\n</system-reminder>\n`, `# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>\n${filler}\n</INSTRUCTIONS>\n\n<environment_context>\n<cwd>/x</cwd>\n</environment_context>\n`]) {
    const messages = [{ role: 'user', content: `${setup}TASK_LOGIN fix the login page ${'with care '.repeat(100)}` }, { role: 'assistant', content: 'ok' }]
    assert.match(sessionLog(messages, 40_000), /\[User\] TASK_LOGIN/)
    assert.match(extractiveSummary(messages), /TASK_LOGIN/)
    assert.doesNotMatch(extractiveSummary(messages), /rule text/)
  }
})

const facts = (n, pad = '') => Array.from({ length: n }, (_, i) => `- FACT_${i} stays important${pad}`).join('\n')
const kept = (text) => new Set(text.match(/FACT_\d+/g)).size

test('Claude Code\'s earlier summary counts as notes in the next one', () => {
  const messages = [{ role: 'user', content: `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.\n\nSummary:\n${facts(150, ' for the work that comes')}` }, { role: 'assistant', content: 'ok' }]
  assert.equal(kept(sessionLog(messages, 40_000)), 150)
  assert.ok(kept(extractiveSummary(messages)) >= 140)
})

test('earlier notes are not cut to make room for routine steps', () => {
  for (const n of [50, 150, 600]) {
    const messages = [{ role: 'user', content: '最初的任务' }, { role: 'user', content: `${OPENING}\n${facts(300, ' for later')}` }]
    for (let i = 0; i < n; i++) messages.push({ role: 'assistant', content: `step ${i}`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'exec_command', arguments: `{"cmd":"run ${i}"}` } }] }, { role: 'tool', tool_call_id: `c${i}`, content: 'r'.repeat(900) })
    const log = sessionLog(messages, 44_000)
    assert.ok(escapedBytes(log) <= 44_000)
    assert.equal(kept(log), 300, `${n} steps`)
    assert.ok(log.includes(`step ${n - 1}`))
  }
})

test('a complete checkpoint prompt is a request whatever the user wrote before it', () => {
  const ask = (content) => isCompactionRequest({ messages: [{ role: 'user', content }] })
  const part = (text) => ({ type: 'text', text })
  assert.equal(ask(`修这个报错：\n\n${CODEX}`), true)
  assert.equal(ask([part('修这个报错：'), part(CODEX)]), true)
  assert.equal(ask([part('```\nlog unfinished'), part(CODEX)]), true)
  const { text } = buildSummaryRequest({ messages: [{ role: 'user', content: [part('修这个报错：'), part(CODEX)] }] })
  assert.match(text, /\[User\] 修这个报错/)
})

test('the brief keeps every earlier request that fits and uses the room it has', () => {
  const user = (content) => ({ role: 'user', content })
  const size = (sizes, notes, limit) => {
    const text = compactedBrief({ context: 'n'.repeat(notes) }, [...sizes.map((n, i) => user('#@%'[i].repeat(n))), user('go')], { maxBytes: limit, measure: escapedBytes })
    assert.ok(escapedBytes(text) <= limit)
    return sizes.map((_, i) => text.split('#@%'[i]).length - 1)
  }
  assert.deepEqual(size([20_000, 20_000], 2000, 48_000), [20_000, 20_000])
  assert.deepEqual(size([12_000, 12_000, 12_000], 1000, 48_000), [12_000, 12_000, 12_000])
  assert.ok(size([40_000], 8000, 48_000)[0] > 36_000)
  const [a, b] = size([24_000, 24_000], 2000, 48_000)
  assert.ok(a + b > 42_000, `${a} ${b}`)
})

test('a long line before the checkpoint prompt does not hold the event loop', () => {
  for (const unit of ['text ', '"text":1,', '{"type":"message","content":"hello"},', '<environment_context>']) {
    const body = { messages: [{ role: 'user', content: `${unit.repeat(1_000_000 / unit.length)}\n${CODEX}` }] }
    const at = process.cpuUsage()
    assert.equal(isCompactionRequest(body), true)
    assert.ok(process.cpuUsage(at).user / 1000 < 1000, unit)
  }
})

test('notes that begin with "as quick" or name the plugin\'s maintainer are kept', () => {
  for (const notes of [
    'As quick background, the user wants X fixed in lib/a.mjs.',
    'As the quick fix we pinned node 20.',
    '作为 Quick 插件的维护者，用户要求修复 lib/native.mjs 的压缩问题。已完成 A，下一步 B。',
    '我是 Quick 插件的维护者，要求修复压缩问题。',
    "I'm quick to forget: the branch is fix/login.",
  ]) assert.equal(splitCompactionHandoff(adoptHandoff([{ role: 'user', content: `${OPENING}\n${notes}` }])).context, notes)
  for (const r of ['As AWS Quick, I don\'t have a Codex session.', '我是 AWS Quick 助手，不是 Codex。', '作为 AWS Quick，我无法总结这段会话。']) {
    assert.ok(!splitCompactionHandoff(adoptHandoff([{ role: 'user', content: `${OPENING}\n${r}` }])).context.includes(r), r)
  }
})

test('a request about a setup tag is the user\'s, not setup', () => {
  for (const text of ['<permissions> in my manifest are rejected by Chrome, fix manifest.json', '# AGENTS.md instructions are ignored by the CLI, find out why']) {
    const messages = [{ role: 'user', content: text }]
    assert.ok(extractiveSummary(messages).includes(text))
    assert.ok(sessionLog(messages, 40_000).includes(`[User] ${text}`))
  }
})

test('the last checkpoint prompt counts, and a question about the gateway\'s line is a question', () => {
  const ask = (content) => isCompactionRequest({ messages: [{ role: 'user', content }] })
  assert.equal(ask(`Look:\n${CODEX}\nfix it\n\n${CODEX}`), true)
  assert.equal(ask(`${CODEX}\n${'x '.repeat(900)}\n\n${CODEX}\n\n${MAGPIE}`), true)
  assert.equal(ask(`What does this line mean?\n${MAGPIE}\nWhere is it added?`), false)
  assert.equal(ask(`Summarize what we did.\n\n${MAGPIE}`), true)
})
