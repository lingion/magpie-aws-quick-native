// A sub-agent of Antigravity must take its task for its task.
//
// Live 2026-12-24: the task arrives in a wrapper that says it was "not actually
// sent by the user", after a hook line and a board notice. The model called it
// an injected role and asked instead of working.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { adoptSubagent } from '../lib/subagent.mjs'

const exec = { type: 'function', function: { name: 'run_command', description: 'run', parameters: { type: 'object', properties: {} } } }
const LEAD = '3f0c1a52-0000-4000-8000-000000000001'
const SELF = '3f0c1a52-0000-4000-8000-000000000002'
const wrap = (body) => `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n${body}\n</SYSTEM_MESSAGE>`
const message = (from, text) => wrap(`[Message] timestamp=2026-12-24T03:46:01Z sender=${from} priority=MESSAGE_PRIORITY_HIGH content=${text}`)
const request = (text) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-24T11:46:30+08:00.\n</ADDITIONAL_METADATA>`
const HOOK = request('Concord: this session is not watching for messages from other agents. Before anything else, start exactly one background command for `concord inbox watch --agent antigravity:x --once`.')
const BOARD = message('system', '[swarm] new board message #7')
const TASK = '你负责：读 app.log，列出全部超时。\n\n完成后 @coordinator 汇报。'
const ASSIGNED = message(LEAD, `You have just started. Your assignment (recorded on the board as #7 for @log-reader):\n\n@log-reader ${TASK}`)
const SYSTEM = { role: 'system', content: 'You are Antigravity.\n<swarm_worker>\nYou are log-reader, one agent in a swarm.\n</swarm_worker>' }
const PLAIN = { role: 'system', content: 'You are Antigravity.' }
const user = (content) => ({ role: 'user', content })
const APART = [SYSTEM, user(HOOK), user(BOARD), user(ASSIGNED)]
const JOINED = [SYSTEM, user([HOOK, BOARD, ASSIGNED].join('\n\n'))]
const PARTS = [SYSTEM, user([HOOK, BOARD, ASSIGNED].map((text) => ({ type: 'text', text })))]
const steps = [
  { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'app.log' },
]
/** What is left for the conversation once the reminders are out. */
const words = (m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join('\n\n'))
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()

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
  const identity = `antigravity-agents-${++seq}`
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


for (const [shape, sent] of [['apart', APART], ['joined', JOINED], ['parts', PARTS]]) {
  test(`the opening of a sub-agent is its task alone (${shape})`, () => {
    const out = adoptSubagent(sent)
    assert.equal(out.slice(1).map(words).filter(Boolean).join('|'), TASK)
    const all = JSON.stringify(out)
    assert.ok(!/SYSTEM_MESSAGE|not actually sent|USER_REQUEST/.test(all))
    assert.match(all, /concord inbox watch/, 'what the hook asks for is kept as client context')
  })

  test(`later requests open the same way (${shape})`, () => {
    const out = adoptSubagent([...sent, ...steps, user(message(LEAD, '补充：只看今天'))])
    assert.deepEqual(out.slice(0, sent.length), adoptSubagent(sent))
    assert.equal(out.at(-1).content, `Message from agent ${LEAD}:\n补充：只看今天`)
  })
}

test('a task without a board or a hook is the request as well', () => {
  assert.equal(adoptSubagent([SYSTEM, user(message(LEAD, 'Read a.txt and report.'))])[1].content, 'Read a.txt and report.')
})

test('results of background commands and board notices lose the wrapper and stay in place', () => {
  const result = `Task id "${SELF}/task-7" finished with result:\nCommand exited with code 0.\n\nCommand output:\n</SYSTEM_MESSAGE> quoted\nLog: file:///tmp/task-7.log`
  const out = adoptSubagent([...APART, ...steps, user(message(`${SELF}/task-7`, result)), ...steps, user(wrap('[board] the latest message is #9 (you have read up to #8).'))])
  assert.equal(out[6].content, result)
  assert.equal(out.at(-1).content, '[board] the latest message is #9 (you have read up to #8).')
})

test('the system text of a swarm says that its team tools are real', () => {
  for (const content of [SYSTEM.content, [{ type: 'text', text: SYSTEM.content }]]) {
    const [m] = adoptSubagent([{ role: 'system', content }, user('hi')])
    const text = typeof m.content === 'string' ? m.content : m.content[0].text
    assert.match(text, /^The user runs this work in Antigravity[^\n]*post_message\.\n\nYou are Antigravity\./)
  }
  const sent = [{ role: 'system', content: 'A file mentions <swarm_worker> in passing.' }, user('hi')]
  assert.equal(adoptSubagent(sent), sent)
})

test('only the name of the reader is dropped from an assignment', () => {
  const opening = (task) => adoptSubagent([SYSTEM, user(message(LEAD, `You have just started. Your assignment (recorded on the board as #7 for @log):\n\n${task}`))])[1].content
  assert.equal(opening('@log: read it'), 'read it')
  assert.equal(opening('@log-reader read it'), '@log-reader read it')
  assert.equal(opening('ask @log'), 'ask @log')
})

test('a joined message keeps every piece', () => {
  const out = adoptSubagent([...APART, ...steps, user([message(`${SELF}/task-1`, 'Task id one'), message(LEAD, '停'), request('改用中文')].join('\n\n'))])
  assert.equal(out.at(-1).content, `Task id one\n\nMessage from agent ${LEAD}:\n停\n\n${request('改用中文')}`)
  const after = adoptSubagent([SYSTEM, user(`${request('改用中文')}\n\n${message(LEAD, '停')}`)])
  assert.equal(after[1].content, `${request('改用中文')}\n\nMessage from agent ${LEAD}:\n停`)
})

test('what the user typed is left alone, wrapped text it quotes included', () => {
  for (const content of ['hello', request('修好它'), `为什么它收到这个？\n\n${ASSIGNED}`, request(`解释一下：\n${ASSIGNED}`)]) {
    const sent = [PLAIN, user(content), ...steps, user(content)]
    assert.equal(adoptSubagent(sent), sent)
  }
})

test('an opening of notices only still asks something', () => {
  const out = adoptSubagent([SYSTEM, user(BOARD)])
  assert.equal(out[1].content, '[swarm] new board message #7')
})

test('pictures stay with the message', () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
  const out = adoptSubagent([SYSTEM, user([{ type: 'text', text: ASSIGNED }, image])])
  assert.deepEqual(out[1].content, [{ type: 'text', text: TASK }, image])
})

test('long unclosed wrappers take no noticeable time', () => {
  const text = `${wrap('x').replace('</SYSTEM_MESSAGE>', '')}\n`.repeat(20_000)
  const t = Date.now()
  adoptSubagent([SYSTEM, user(text)])
  assert.ok(Date.now() - t < 1_000)
})

for (const [shape, messages] of [['apart', APART], ['joined', JOINED]]) {
  test(`native: the task is the request, with no log of a previous chat (${shape})`, { timeout: 30_000 }, async () => {
    const h = nativeHarness()
    try {
      const pending = h.bridge.handle({ model: 'smart', stream: false, tools: [exec], messages })
      const { ws, tid } = await h.priming()
      await h.loadSkill(ws, tid)
      const p = ws.userMessages()[1]
      const text = p.payload?.text ?? p.text
      assert.ok(text.trimStart().startsWith(TASK), text.slice(0, 200))
      assert.ok(!/previous chat|Work log|SYSTEM_MESSAGE|board message|concord inbox/.test(text))
      reply(ws, tid, '好的')
      assert.equal((await pending).status, 200)
    } finally {
      await h.bridge.close().catch(() => {})
      h.restore()
    }
  })
}

test('text path: the wrapper is gone too', { timeout: 20_000 }, async () => {
  const h = textHarness()
  try {
    const pending = h.ask({ stream: false, tools: [exec], messages: APART })
    const ws = await h.socket()
    const tid = await turnAt(ws, 1)
    const text = ws.userMessages()[0].text
    assert.ok(text.includes(TASK))
    assert.ok(!/not actually sent|You have just started/.test(text))
    reply(ws, tid, '好的')
    assert.equal((await pending).status, 200)
  } finally { h.restore() }
})

test('converting a conversation twice changes nothing more', () => {
  // The native path hands its converted request to the text path, which
  // converts again: a second note would change the scope of the conversation.
  const parts = [{ role: 'system', content: [{ type: 'text', text: SYSTEM.content }] }, ...JOINED.slice(1)]
  for (const sent of [APART, JOINED, PARTS, parts]) {
    const once = adoptSubagent(sent)
    assert.equal(adoptSubagent(once), once)
  }
})

test('a wrapped message the user pasted and asks about is left alone', () => {
  for (const text of [
    `${ASSIGNED}\n\nwhy did my agent get this?`,
    `${HOOK}\n\n${BOARD}\n\n${ASSIGNED}\nwhy did my agent get this?`,
    request(`why this?\n${HOOK}\n\n${ASSIGNED}\nexplain`),
    request(`why this?\n${HOOK}\n\n${ASSIGNED}`),
  ]) {
    const sent = [PLAIN, user(text)]
    assert.equal(adoptSubagent(sent), sent, text.slice(0, 40))
  }
})

test('the header of an assignment ends with its line', () => {
  const first = (text) => words(adoptSubagent([user(message(LEAD, text))])[0])
  assert.match(first('You have just started. Your assignment (#7 for @log): fix parser (see a.js): then test'), /fix parser \(see a\.js\): then test/)
  const began = Date.now()
  first(`You have just started. Your assignment (recorded for @${'a'.repeat(60_000)}\n\nread it`)
  first(`You have just started. Your assignment (${' for @a'.repeat(20_000)}\n\nread it`)
  assert.ok(Date.now() - began < 500, `${Date.now() - began} ms`)
})
