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
  const host = () => {
    const b = createNativeBridge({
      backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
      sessions: createSessionStore({ file: join(dir, 'threads.json') }), identity: `restart-${dir}`, log: (l) => logs.push(l), busyWaitMs: 500,
    })
    bridges.push(b)
    return b
  }
  const request = (b, messages, tools = [tool('shell')], opts = {}) => b.handle({ model: 'smart', stream: false, tools, messages, sessionKey: 'chat-1' }, { sessionKey: 'chat-1', ...opts })
  // Two calls when `n` is 2: the thread then waits for both.
  const callThenRestart = async (n = 1) => {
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
        if (m.payload.text.includes('run the check')) for (let i = 0; i < n; i++) ws.emit({ type: 'tool_call', thread_id, payload: { tool_call_id: `call-${i}`, tool_name: name, arguments: { step: i } } })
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
  try { await fn({ request, callThenRestart, finish, host, logs }) } finally {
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
  assert.match(text, /has answered it/)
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
