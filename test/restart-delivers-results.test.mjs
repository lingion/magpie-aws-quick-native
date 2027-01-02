// A host restart replaces the device while the thread waits for a tool call.
// Live 2026-12-23: a tool_result sent from the new device came back as "SNCS
// outpost invoke error (400)" or left the turn without an end, 43 s at the
// median and 90 s with a question behind it.
//
// Locks: the output goes on the same thread as one message, after the old turn
// was stopped, with the new question in it; no tool_result frame, no wait.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge, reboundText, callOf } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { byteLen, frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 1))
  }
  throw new Error(`timed out waiting for ${what}`)
}
function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => Buffer.concat([Buffer.from([name.length]), Buffer.from(name), Buffer.from([7, value.length >> 8, value.length & 255]), Buffer.from(value)])
  const headers = Buffer.concat([header(':event-type', 'rawOutputEvent'), header(':message-type', 'event')])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}
let open = []
class FakeSocket {
  constructor() { this.readyState = 1; this.frames = []; open.push(this); setImmediate(() => this.onopen?.()) }
  send(data) {
    const evt = JSON.parse(Buffer.from(JSON.parse(Buffer.from(data).toString('utf8')).payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
    if (evt.type === 'stop_generation') setImmediate(() => this.emit({ type: 'message_complete', thread_id: evt.payload.thread_id, payload: {} }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  of(type) { return this.frames.filter((f) => f.type === type) }
}
const tool = (name) => ({ type: 'function', function: { name, description: `run ${name}`, parameters: { type: 'object', properties: {} } } })
const start = [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'run the check' }]

const scene = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quick-restart-'))
  const real = [globalThis.fetch, globalThis.WebSocket]
  open = []
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const bridges = []
  const logs = []
  // Moved ahead by a test that lets time pass.
  const clock = { ahead: 0 }
  const host = () => {
    const b = createNativeBridge({
      backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
      sessions: createSessionStore({ file: join(dir, 'threads.json') }), identity: `restart-${dir}`, log: (l) => logs.push(l), busyWaitMs: 500,
      now: () => Date.now() + clock.ahead,
    })
    bridges.push(b)
    return b
  }
  const request = (b, messages, tools = [tool('shell')], opts = {}) => b.handle({ model: 'smart', stream: false, tools, messages, sessionKey: 'chat-1' }, { sessionKey: 'chat-1', ...opts })
  // Two calls when `n` is 2: the thread then waits for both.
  const callThenRestart = async (n = 1, args = (i) => ({ step: i })) => {
    const b = host()
    const pending = request(b, start)
    const ws = await until(() => open[0], 'the socket')
    let seen = 0
    let done
    pending.then((r) => { done = r }, (e) => { done = e })
    await until(() => {
      const m = ws.of('user_message')[seen]
      if (m) {
        seen++
        const thread_id = m.payload.thread_id
        const name = /[\w-]*quickway[\w-]*shell/i.exec(JSON.stringify(ws.frames))?.[0] ?? 'shell'
        if (m.payload.text.includes('run the check')) for (let i = 0; i < n; i++) ws.emit({ type: 'tool_call', thread_id, payload: { tool_call_id: `call-${i}`, tool_name: name, arguments: args(i) } })
        else { ws.emit({ type: 'text_delta', thread_id, payload: { delta: 'ready' } }); ws.emit({ type: 'message_complete', thread_id, payload: {} }) }
      }
      return done
    }, 'the call')
    if (done instanceof Error) throw done
    const reply = (await done.json()).choices[0].message
    await b.close()
    const at = open.length
    return { reply, tid: ws.of('user_message')[0].payload.thread_id, next: host(), socket: () => until(() => open[at], 'the new socket') }
  }
  const finish = async (ws, pending, text = 'done') => {
    const m = await until(() => ws.of('user_message')[0] ?? ws.of('tool_result')[0], 'the delivery')
    const thread_id = ws.of('session_connect')[0].payload.session_id
    ws.emit({ type: 'text_delta', thread_id, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id, payload: {} })
    return { sent: m, body: await (await pending).json() }
  }
  try { await fn({ request, callThenRestart, finish, host, logs, clock }) } finally {
    for (const b of bridges) await b.close().catch(() => {})
    ;[globalThis.fetch, globalThis.WebSocket] = real
    rmSync(dir, { recursive: true, force: true })
  }
}
const results = (reply, text = (i) => `output-${i}`) => reply.tool_calls.map((c, i) => ({ role: 'tool', tool_call_id: c.id, content: text(i) }))

test('the output goes on the same thread as a message, after a stop, and its answer comes back', { timeout: 20_000 }, scene(async (s) => {
  const { reply, tid, next, socket } = await s.callThenRestart()
  const pending = s.request(next, [...start, reply, ...results(reply)])
  const ws = await socket()
  const { sent, body } = await s.finish(ws, pending, 'it printed output-0')
  assert.equal(ws.of('tool_result').length, 0)
  assert.equal(ws.of('user_message').length, 1)
  assert.equal(sent.payload.thread_id, tid)
  assert.match(sent.payload.text, /output-0/)
  assert.match(sent.payload.text, /shell/)
  const order = ws.frames.map((f) => f.type)
  assert.ok(order.indexOf('stop_generation') >= 0 && order.indexOf('stop_generation') < order.indexOf('user_message'), order.join())
  assert.equal(body.choices[0].message.content, 'it printed output-0')
}))

// Live 2027-01-02: while the device was away the old turn read OFFLINE from
// Quick's own listing. After the reconnect the model kept to it, wrote the
// report to Quick's cloud workspace and ended the task.
test('an answer that keeps to the OFFLINE of the time without a device never reaches the client', { timeout: 20_000 }, scene(async (s) => {
  const { reply, tid, next, socket } = await s.callThenRestart()
  const pending = s.request(next, [...start, reply, ...results(reply)])
  const ws = await socket()
  await until(() => ws.of('user_message')[0], 'the delivery')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: '电脑还显示 OFFLINE，所以我没法核对结果。我先把表格放到云端工作区。\n' } })
  const repair = await until(() => ws.of('user_message')[1], 'the repair')
  assert.equal(repair.payload.thread_id, tid, 'the same conversation goes on')
  assert.match(repair.payload.text, /load_skill/)
  assert.doesNotMatch(repair.payload.text, /offline|reconnect/i)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'the report is written' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const body = await (await pending).json()
  assert.equal(body.choices[0].message.content, 'the report is written')
}))

test('several results and the new question travel in one message, question last', { timeout: 20_000 }, scene(async (s) => {
  const { reply, next, socket } = await s.callThenRestart(2)
  const n = reply.tool_calls.length
  const pending = s.request(next, [...start, reply, ...results(reply), { role: 'user', content: 'and what about lint?' }])
  const ws = await socket()
  const { sent } = await s.finish(ws, pending)
  assert.equal(ws.of('tool_result').length, 0)
  assert.equal(ws.of('user_message').length, 1)
  for (let i = 0; i < n; i++) assert.ok(sent.payload.text.includes(`output-${i}`))
  assert.ok(sent.payload.text.indexOf('and what about lint?') > sent.payload.text.indexOf(`output-${n - 1}`))
}))

test('a changed tool list is told in the same message', { timeout: 20_000 }, scene(async (s) => {
  const { reply, tid, next, socket } = await s.callThenRestart()
  const pending = s.request(next, [...start, reply, ...results(reply)], [tool('shell'), tool('search')])
  const ws = await socket()
  const { sent } = await s.finish(ws, pending)
  assert.equal(sent.payload.thread_id, tid)
  assert.equal(ws.of('user_message').length, 1)
  assert.match(sent.payload.text, /load_skill/)
  assert.match(sent.payload.text, /output-0/)
}))

test('a question without the results stops the old turn first', { timeout: 20_000 }, scene(async (s) => {
  const { reply, next, socket } = await s.callThenRestart()
  const pending = s.request(next, [...start, reply, { role: 'user', content: 'never mind, say hello' }])
  const ws = await socket()
  const { sent } = await s.finish(ws, pending)
  assert.equal(ws.of('stop_generation').length, 1)
  assert.match(sent.payload.text, /never mind, say hello/)
}))

test('the second turn after a restart uses the normal way again', { timeout: 20_000 }, scene(async (s) => {
  const { reply, next, socket } = await s.callThenRestart()
  const history = [...start, reply, ...results(reply)]
  const pending = s.request(next, history)
  const ws = await socket()
  await s.finish(ws, pending, 'all good')
  const again = s.request(next, [...history, { role: 'assistant', content: 'all good' }, { role: 'user', content: 'thanks, next' }])
  const m = await until(() => ws.of('user_message')[1], 'the follow-up')
  ws.emit({ type: 'text_delta', thread_id: m.payload.thread_id, payload: { delta: 'ok' } })
  ws.emit({ type: 'message_complete', thread_id: m.payload.thread_id, payload: {} })
  await again
  assert.equal(ws.of('stop_generation').length, 1)
  assert.ok(!m.payload.text.includes('output-0'))
}))

// A turn that called a tool and then answered, followed by a restart and a
// resumed client session: its history comes back with a new head and ends on an
// assistant message. Nothing waits for those results any more, and a
// tool_result sent from the new device is answered with nothing.
const resumed = async (s, later = []) => {
  const { logs } = s
  const { reply, next, socket } = await s.callThenRestart()
  const history = [...start, reply, ...results(reply)]
  const first = s.request(next, history)
  await s.finish(await socket(), first, 'all good')
  await next.close()
  const at = open.length
  const third = s.host()
  const pending = s.request(third, [start[0], { role: 'user', content: 'notes of an earlier session' }, ...history.slice(1), { role: 'assistant', content: 'all good' }, ...later])
  const ws = await until(() => open[at], 'the third socket')
  const sent = await until(() => ws.of('user_message')[0], 'the question')
  const thread_id = sent.payload.thread_id
  ws.emit({ type: 'text_delta', thread_id, payload: { delta: 'still fine' } })
  ws.emit({ type: 'message_complete', thread_id, payload: {} })
  const body = await (await pending).json()
  assert.ok(logs.some((l) => l.includes('resumed session resent its history')), logs.join('\n'))
  assert.equal(body.choices[0].message.content, 'still fine')
  assert.equal(ws.of('tool_result').length, 0, 'no result is sent to a device that never made the call')
  return sent.payload.text
}

test('a resumed session does not send again the results its finished turn already had', { timeout: 20_000 }, scene(async (s) => {
  assert.ok(!(await resumed(s)).includes('output-0'))
}))

test('results from after the thread\'s own last reply go along in the message', { timeout: 20_000 }, scene(async (s) => {
  const text = await resumed(s, [
    { role: 'user', content: 'and now lint' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'elsewhere', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'elsewhere', content: 'lint-output' },
    { role: 'assistant', content: 'lint is clean' },
  ])
  assert.match(text, /lint-output/)
  assert.match(text, /and now lint/)
  assert.ok(!text.includes('output-0'))
}))

test('reboundText keeps small outputs and the question whole and fits the room', () => {
  const big = 'x'.repeat(200_000)
  const text = reboundText([{ text: big, call: { name: 'a', args: '{}' } }, { text: 'small one', call: { name: 'b', args: '{}' } }], { extra: 'the question', maxBytes: 20_000 })
  assert.ok(byteLen(text) <= 20_000, String(byteLen(text)))
  assert.ok(byteLen(text) > 15_000)
  assert.match(text, /small one/)
  assert.ok(text.endsWith('the question'))
  assert.match(reboundText([{ text: '' }]), /\(no output\)/)
  assert.deepEqual(callOf([{ role: 'assistant', tool_calls: [{ id: 'q', function: { name: 'n', arguments: '{}' } }] }], 'q'), { name: 'n', args: '{}' })
})

test('outputs full of quotes, tabs and newlines fit the frame together with long client instructions', { timeout: 60_000 }, async (t) => {
  const outputs = {
    json: () => JSON.stringify(Array.from({ length: 4000 }, (_, k) => ({ id: k, name: `f${k}`, ok: 'y' }))),
    'json in json': () => JSON.stringify({ o: JSON.stringify(Array.from({ length: 4000 }, (_, k) => ({ id: k, name: `f${k}` }))) }),
    'tabbed code': () => '\t\tif (a === "b") {\n\t\t\treturn "c"\n\t\t}\n'.repeat(1000),
    'three, a small one in the middle': (i) => (i === 1 ? 'SMALL-RESULT' : JSON.stringify({ o: '"\\\n'.repeat(20_000) })),
  }
  const rules = { role: 'system', content: `You are a coding agent. ${'Follow the house rule number nine. '.repeat(1200)}` }
  for (const [name, output] of Object.entries(outputs)) {
    await t.test(name, scene(async (s) => {
      const { reply, tid, next, socket } = await s.callThenRestart(name.startsWith('three') ? 3 : 1)
      const pending = s.request(next, [rules, start[1], reply, ...results(reply, output)])
      const { sent } = await s.finish(await socket(), pending)
      assert.ok(frameBytes(tid, sent.payload) <= UPSTREAM_TEXT_LIMIT, String(frameBytes(tid, sent.payload)))
      assert.equal(sent.payload.text.match(/\[End of result\]/g).length, reply.tool_calls.length)
      assert.match(sent.payload.custom_prompt, /house rule/)
      if (reply.tool_calls.length > 1) assert.match(sent.payload.text, /SMALL-RESULT/)
    }))
  }
})

test('the note does not claim that a call ran', () => {
  const text = reboundText([{ text: 'The user declined this call.', call: { name: 'Bash', args: '{}' } }])
  assert.doesNotMatch(text, /did run|real result/)
  assert.match(text, /The client has answered/)
})

const cancelled = (type, delta, check) => scene(async (s) => {
  const { reply, next, socket } = await s.callThenRestart()
  const h = [...start, reply, ...results(reply)]
  const first = s.request(next, h)
  const ws = await socket()
  await s.finish(ws, first, 'answer one')
  const h2 = [...h, { role: 'assistant', content: 'answer one' }, { role: 'user', content: 'step two' }]
  const second = s.request(next, h2)
  const { thread_id } = (await until(() => ws.of('user_message')[1], 'step two')).payload
  const name = /[\w-]*quickway[\w-]*shell/i.exec(JSON.stringify(ws.frames))[0]
  ws.emit({ type: 'tool_call', thread_id, payload: { tool_call_id: 'c9', tool_name: name, arguments: {} } })
  const asked = (await (await second).json()).choices[0].message
  const h3 = [...h2, asked, { role: 'tool', tool_call_id: asked.tool_calls[0].id, content: 'RESULT-NINE' }]
  const cancel = new AbortController()
  const third = s.request(next, h3, undefined, { signal: cancel.signal })
  await until(() => ws.of('tool_result')[0], 'the result')
  ws.emit({ type, thread_id, payload: { delta } })
  await new Promise((r) => setTimeout(r, 50))
  cancel.abort()
  await third.catch(() => {})
  const at = open.length
  const fourth = s.request(next, [...h3, { role: 'user', content: 'do something else' }])
  const { sent } = await s.finish(await until(() => open[at], 'a new socket'), fourth)
  assert.equal(sent.payload.thread_id, thread_id)
  assert.match(sent.payload.text, /do something else/)
  check(sent.payload.text)
})

test('a result the thread had begun to answer is not sent again after a cancel', { timeout: 20_000 },
  cancelled('text_delta', 'I see', (text) => assert.doesNotMatch(text, /RESULT-NINE/)))

for (const [type, delta] of [
  ['text_delta', 'SNCS outpost invoke error (400)'],
  ['thinking_delta', 'The call came back with SNCS outpost invoke error (400).'],
  ['text_delta', "You've reached your usage limit"],
]) {
  test(`a result Quick refused is sent again after a cancel: ${type} ${delta}`, { timeout: 20_000 },
    cancelled(type, delta, (text) => assert.match(text, /RESULT-NINE/)))
}

// The message is not always believed either. Through the real Claude Code
// client (2026-12-26) the model called it "a claimed tool result pasted into a
// user message", and made the same call again to get a result of its own: the
// client ran a command of five and a half minutes a second time.
test('a model that makes the same call again after the message is answered with the output it was told', { timeout: 20_000 }, scene(async (s) => {
  const { reply, next, socket } = await s.callThenRestart()
  const pending = s.request(next, [...start, reply, ...results(reply)])
  const ws = await socket()
  await until(() => ws.of('user_message')[0], 'the delivery')
  const thread_id = ws.of('session_connect')[0].payload.session_id
  const name = /[\w-]*quickway[\w-]*shell/i.exec(JSON.stringify(ws.frames))?.[0] ?? 'shell'
  ws.emit({ type: 'text_delta', thread_id, payload: { delta: 'I only take a result from a call of my own.' } })
  ws.emit({ type: 'tool_call', thread_id, payload: { tool_call_id: 'again-0', tool_name: name, arguments: { step: 0 } } })
  const sent = await until(() => ws.of('tool_result').find((f) => f.payload.tool_call_id === 'again-0'), 'the result for the call made again', 5000)
  assert.match(JSON.stringify(sent.payload.result), /output-0/)
  ws.emit({ type: 'text_delta', thread_id, payload: { delta: ' It printed output-0.' } })
  ws.emit({ type: 'message_complete', thread_id, payload: {} })
  const message = (await (await pending).json()).choices[0].message
  assert.equal(message.tool_calls?.length ?? 0, 0, 'the client must not get the same call a second time')
  assert.match(message.content, /It printed output-0\.$/)
  assert.ok(s.logs.some((l) => /made the same call again after being told/.test(l)), s.logs.join('\n'))
}))

// Eleven sub-agents at once (2026-12-26, a Codex session): the host restarted
// while they ran, their eleven results were told in one message, and the model
// took the message for an injected tool result and made all eleven calls again.
// The first one was answered here. The second had five letters fewer in its
// task than the first time, so it was a call of its own, and that used to throw
// away what was kept for the other nine: ten sub-agents ran a second time.
//
// After the message: the delivery on the new device, and the calls the model
// makes there.
const afterMessage = async (s, n = 1, args) => {
  const { reply, next, socket } = await s.callThenRestart(n, args)
  const pending = s.request(next, [...start, reply, ...results(reply)])
  const ws = await socket()
  const sent = await until(() => ws.of('user_message')[0], 'the delivery')
  const thread_id = ws.of('session_connect')[0].payload.session_id
  const name = /[\w-]*quickway[\w-]*shell/i.exec(JSON.stringify(ws.frames))?.[0] ?? 'shell'
  const call = (id, a) => ws.emit({ type: 'tool_call', thread_id, payload: { tool_call_id: id, tool_name: name, arguments: a } })
  const answer = (id) => ws.of('tool_result').find((f) => f.payload.tool_call_id === id)
  const says = (text) => { ws.emit({ type: 'text_delta', thread_id, payload: { delta: text } }); ws.emit({ type: 'message_complete', thread_id, payload: {} }) }
  return { reply, next, ws, pending, sent, call, answer, says }
}
const message = async (pending) => (await (await pending).json()).choices[0].message
// Where a call went: to the client (the reply that hands it over), or 'answered
// here'. Told apart at once, so that a wrong outcome fails and does not hang.
const wentTo = (m, id, pending = m.pending) => Promise.race([
  message(pending),
  until(() => m.answer(id), `an outcome for ${id}`).then(() => 'answered here'),
])
const output = (frame) => JSON.stringify(frame?.payload.result ?? null)

test('of eleven calls made again, the ten that are the same are answered here, with a reworded one between them', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s, 11)
  const same = [5, 2, 7, 0, 3, 1, 8, 9, 10]
  m.call('again-6', { step: 6 })
  m.call('reworded', { step: 4, note: 'the same task in a few other words' })
  for (const i of same) m.call(`again-${i}`, { step: i })
  const reply = await message(m.pending)
  assert.equal(reply.tool_calls.length, 1, 'only the reworded call is the client\'s to run')
  assert.deepEqual(JSON.parse(reply.tool_calls[0].function.arguments), { step: 4, note: 'the same task in a few other words' })
  for (const i of [6, ...same]) assert.match(output(m.answer(`again-${i}`)), new RegExp(`output-${i}\\b`), `call ${i} made again gets its own result`)
  assert.equal(m.answer('reworded'), undefined)
}))

test('two calls that were the same from the start each get their own result, and a third is the client\'s to run', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s, 2, () => ({ step: 0 }))
  m.call('again-a', { step: 0 })
  m.call('again-b', { step: 0 })
  await until(() => m.answer('again-b'), 'both calls made again', 5000)
  assert.match(output(m.answer('again-a')), /output-0\b/)
  assert.match(output(m.answer('again-b')), /output-1\b/)
  m.call('third', { step: 0 })
  const reply = await wentTo(m, 'third')
  assert.notEqual(reply, 'answered here', 'nothing is kept for a third call')
  assert.equal(reply.tool_calls.length, 1)
}))

test('the answer given here says that it is the earlier result and that the call was not run again', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s)
  m.call('again-0', { step: 0 })
  const sent = await until(() => m.answer('again-0'), 'the result for the call made again', 5000)
  assert.match(output(sent), /output-0\b/)
  assert.match(output(sent), /was not run a second time/)
  assert.match(output(sent), /make the same call once more/)
  m.says('It printed output-0.')
  await m.pending
}))

test('a model that made one call again still gets the others after the client ran a different call', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s, 3)
  m.call('again-0', { step: 0 })
  await until(() => m.answer('again-0'), 'the first call made again', 5000)
  m.call('other', { step: 99 })
  const first = await message(m.pending)
  assert.equal(first.tool_calls.length, 1)
  const second = s.request(m.next, [...start, m.reply, ...results(m.reply), first, { role: 'tool', tool_call_id: first.tool_calls[0].id, content: 'the other output' }])
  await until(() => m.answer('other'), 'the result of the other call')
  m.call('again-2', { step: 2 })
  const sent = await until(() => m.answer('again-2'), 'the third call made again', 5000)
  assert.match(output(sent), /output-2\b/)
  m.says('All three are in.')
  assert.equal((await message(second)).tool_calls?.length ?? 0, 0)
}))

test('a call made again that came in after the reply had gone out is answered too, once the other call\'s result is in', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s, 2)
  m.call('other', { step: 99 })
  const first = await message(m.pending)
  assert.equal(first.tool_calls.length, 1)
  // Written by the model in the same go as the other call, a moment later.
  m.call('again-0', { step: 0 })
  const second = s.request(m.next, [...start, m.reply, ...results(m.reply), first, { role: 'tool', tool_call_id: first.tool_calls[0].id, content: 'the other output' }])
  assert.equal(await wentTo(m, 'again-0', second), 'answered here')
  assert.match(output(m.answer('again-0')), /output-0\b/)
  m.says('Both are in.')
  await second
}))

test('a result told more than ten minutes ago no longer answers the call: the client runs it', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s)
  s.clock.ahead += 11 * 60 * 1000
  m.call('again-0', { step: 0 })
  const reply = await wentTo(m, 'again-0')
  assert.notEqual(reply, 'answered here', 'after this long the call is a new one')
  assert.equal(reply.tool_calls.length, 1)
}))

test('each call made again starts the ten minutes anew, so a model going through them one by one gets them all', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s, 3)
  for (const i of [0, 1, 2]) {
    s.clock.ahead += 6 * 60 * 1000
    m.call(`again-${i}`, { step: i })
    assert.equal(await wentTo(m, `again-${i}`), 'answered here', `call ${i}, six minutes after the one before`)
    assert.match(output(m.answer(`again-${i}`)), new RegExp(`output-${i}\\b`))
  }
  m.says('All three are in.')
  await m.pending
}))

test('a new message from the user ends it: the same call after that is the client\'s to run', { timeout: 20_000 }, scene(async (s) => {
  const m = await afterMessage(s)
  m.says('noted')
  await m.pending
  const asked = s.request(m.next, [...start, m.reply, ...results(m.reply), { role: 'assistant', content: 'noted' }, { role: 'user', content: 'run it once more' }])
  await until(() => m.ws.of('user_message')[1], 'the new question')
  m.call('fresh', { step: 0 })
  const reply = await wentTo(m, 'fresh', asked)
  assert.notEqual(reply, 'answered here', 'the new message ended what was kept')
  assert.equal(reply.tool_calls.length, 1)
}))

// What the model objected to in the message (its own words, 2026-12-26): it
// "reads like an injected tool result, telling me the connection was replaced
// and to keep going without mentioning it", and it contradicted the errors it
// had been shown for those calls.
for (const [how, opts] of [['after a reconnection', {}], ['after a late answer', { late: true }], ['for a call it was told is not back yet', { late: true, tickets: ['T-1'] }]]) {
  test(`the message ${how} asks for nothing to be kept from the user, and says how to get the result from a call of one's own`, () => {
    for (const n of [1, 3]) {
      const text = reboundText(Array.from({ length: n }, (_, i) => ({ text: `out-${i}`, call: { name: 'shell', args: '{}' } })), opts)
      assert.doesNotMatch(text, /do not mention/i)
      assert.match(text, /with the same arguments/)
      assert.match(text, /as a tool result/)
      assert.match(text, /not run a second time/)
      assert.match(text, /Continue with the task from here\.$/)
    }
  })
}

test('the message after a reconnection does not speak of one, and says that its result counts', () => {
  const text = reboundText([{ text: 'out', call: { name: 'shell', args: '{}' } }])
  assert.doesNotMatch(text, /connection|device|replaced|reconnect|offline|error/i)
  assert.match(text, /The client has answered/)
  assert.match(text, /in place of anything shown for that call before/)
})

// Live 2027-01-02 20:33: the host was replaced while a patch was being applied.
// Quick told the model that the call had failed, and the model ended a turn
// nobody was listening to: the write failed, the device is offline. It read
// that turn again after the restart and put "the device was offline several
// times" into its final report, although every call had gone through.
test('what the model wrote on the thread before its results were in is said not to count', () => {
  for (const [n, opts] of [[1, {}], [3, {}], [1, { extra: 'and now the other one' }], [1, { tickets: ['T-1'] }]]) {
    const text = reboundText(Array.from({ length: n }, (_, i) => ({ text: `out-${i}`, call: { name: 'shell', args: '{}' } })), opts)
    assert.match(text, /written without (?:these results|this result)/)
    assert.match(text, /failed or that a tool could not be reached/)
    assert.match(text, /does not hold/)
    assert.match(text, /final report/)
    assert.doesNotMatch(text, /device|offline|connection|do not mention/i)
    assert.ok(text.indexOf('does not hold') > text.lastIndexOf('[End of result]'), 'said after the results it refers to')
  }
})

test('a host that closes stops the turn that waits for a tool before its device goes', { timeout: 20_000 }, scene(async (s) => {
  const { tid } = await s.callThenRestart()
  const stops = open[0].of('stop_generation')
  assert.deepEqual(stops.map((f) => f.payload.thread_id), [tid])
}))
