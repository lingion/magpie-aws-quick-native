// A tool result that reaches the bridge after Quick stopped waiting for it.
//
// Quick waits about five minutes for a call it handed to the device. When the
// client holds the result longer than that (a command that runs for a long
// time, or a client that does other work before it answers), Quick reports the
// call to the model as failed, and the model goes on by itself: it ends the
// turn with an apology, or it makes the same call again. Those frames wait on
// the device with nobody reading. The late result used to be sent as a
// tool_result for a call Quick no longer knew, and the request then read the
// waiting frames as its answer: the client got the apology (or ran the same
// command a second time), and the real result was never used. Measured with a
// result sent 345 s after its call: the answer came back within a second and
// said the read had failed.
//
// What shows it is something the model wrote long after a call that is still
// unanswered here. Text that arrives with the call is the rest of the same
// message and shows nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionStore } from '../lib/sessions.mjs'
import { harness, tool, until } from './helpers/quick-harness.mjs'

const options = { sessionKey: 'chat-late' }
const ask = [{ role: 'user', content: 'read the notes file' }]
const ARGS = { file_path: '/work/notes.txt' }
const OUTPUT = 'quince-5512 is the first line'
const GAVE_UP = 'The read failed with a 500 error (SNCS outpost invoke error).'

// One conversation whose first turn ended with a call to Read.
async function withPendingCall(run) {
  const clock = { ahead: 0 }
  const s = harness(`late-${Math.random()}`, createSessionStore(), { now: () => { clock.read?.(); return Date.now() + clock.ahead } })
  // Quick's wait for the call runs out: six minutes pass with no result.
  const waitRunsOut = () => { clock.ahead += 6 * 60 * 1000 }
  const request = (messages) => s.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages, ...options }, options)
  try {
    const first = request(ask)
    const ws = await until(() => s.sockets()[0], 'the socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    const wire = /[\w-]*quickway[\w-]*Read/i.exec(JSON.stringify(ws.frames))[0]
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c1', tool_name: wire, arguments: ARGS } })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.tool_calls.length, 1)
    const answered = [...ask, reply, { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: OUTPUT }]
    const results = () => ws.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload)
    await run({ s, ws, tid, wire, request, answered, results, waitRunsOut, clock })
  } finally {
    await s.bridge.close()
    s.restore()
  }
}

test('a result that arrives after Quick ended the turn by itself is told to the thread, and the answer to it is returned', () => withPendingCall(async ({ s, ws, tid, request, answered, results, waitRunsOut }) => {
  // Quick gave up on the call: the model apologised and the turn ended, with
  // no request reading.
  waitRunsOut()
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: GAVE_UP } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const before = ws.userMessages().length
  const second = request(answered)
  const told = await until(() => ws.userMessages()[before], 'the result as a message')
  assert.match(told.text, /quince-5512 is the first line/)
  assert.doesNotMatch(told.text, /connection to this session's device was replaced/)
  assert.match(told.text, /arrived after the wait for it had run out/)
  assert.match(told.text, /\[Result of Read .*notes\.txt/)
  assert.equal(results().length, 0, 'no tool_result goes to a call Quick no longer waits for')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.content, 'The first line is quince-5512.')
  assert.ok(s.logs.some((l) => /stopped waiting/.test(l) && l.includes(tid.slice(0, 8))), s.logs.join('\n'))
}))

test('when Quick made the same call again, the late result answers that call and the client is not asked to run it twice', () => withPendingCall(async ({ s, ws, tid, wire, request, answered, results, waitRunsOut }) => {
  waitRunsOut()
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: `${GAVE_UP} Let me try again.` } })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c2', tool_name: wire, arguments: ARGS } })
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c2'), 'the result for the repeated call')
  assert.match(JSON.stringify(sent.result), /quince-5512 is the first line/)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.tool_calls?.length ?? 0, 0, 'the client must not get the same call a second time')
  assert.equal(reply.content, 'The first line is quince-5512.')
  assert.equal(results().filter((r) => r.tool_call_id === 'c1').length, 0, 'nothing is sent for the call Quick gave up on')
  assert.equal(ws.userMessages().length, 2, 'no message is needed: the repeated call takes the result')
  assert.ok(s.logs.some((l) => /stopped waiting/.test(l) && l.includes(tid.slice(0, 8))), s.logs.join('\n'))
}))

test('when the model went on to a different call, that turn is stopped and the thread is told the result it was waiting for', () => withPendingCall(async ({ ws, tid, wire, request, answered, results, waitRunsOut }) => {
  waitRunsOut()
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: `${GAVE_UP} Let me look elsewhere.` } })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c3', tool_name: wire, arguments: { file_path: '/work/other.txt' } } })
  const before = ws.userMessages().length
  const second = request(answered)
  const told = await until(() => ws.userMessages()[before], 'the result as a message')
  assert.match(told.text, /quince-5512 is the first line/)
  assert.ok(ws.frames.some((f) => /stop|abort|cancel/i.test(f.type)), `the turn that went on is stopped: ${ws.frames.map((f) => f.type).join(' ')}`)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.tool_calls?.length ?? 0, 0, 'the call made without the result is not handed to the client')
  assert.equal(reply.content, 'The first line is quince-5512.')
  assert.equal(results().length, 0)
}))

test('a repeated call the model has already written past takes no result: the thread is told in a message', () => withPendingCall(async ({ ws, tid, wire, request, answered, results, waitRunsOut }) => {
  waitRunsOut()
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: `${GAVE_UP} Let me try again.` } })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c2', tool_name: wire, arguments: ARGS } })
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'That failed as well. I cannot read the file right now.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const before = ws.userMessages().length
  const second = request(answered)
  const told = await until(() => ws.userMessages()[before], 'the result as a message')
  assert.match(told.text, /quince-5512 is the first line/)
  assert.equal(results().length, 0)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  assert.equal((await (await second).json()).choices[0].message.content, 'The first line is quince-5512.')
}))

test('a new question sent with the late result goes out in the same message', () => withPendingCall(async ({ ws, tid, request, answered, waitRunsOut }) => {
  waitRunsOut()
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: GAVE_UP } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const before = ws.userMessages().length
  const second = request([...answered, { role: 'user', content: 'and how long is that line?' }])
  const told = await until(() => ws.userMessages()[before], 'the result as a message')
  assert.match(told.text, /quince-5512 is the first line/)
  assert.match(told.text, /and how long is that line\?/)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Twenty-nine characters.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  assert.equal((await (await second).json()).choices[0].message.content, 'Twenty-nine characters.')
  assert.equal(ws.userMessages().length, before + 1)
}))

test('text that arrives with the call shows nothing: the result is sent as a tool result', () => withPendingCall(async ({ s, ws, tid, request, answered, results }) => {
  // The rest of the message the call was part of, read by nobody yet.
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Reading the file now.' } })
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c1'), 'the result')
  assert.match(JSON.stringify(sent.result), /quince-5512 is the first line/)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await (await second).json()
  assert.ok(!s.logs.some((l) => /stopped waiting/.test(l)), s.logs.join('\n'))
}))

test('a result that arrives in time is still sent as a tool result', () => withPendingCall(async ({ ws, tid, request, answered, results }) => {
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c1'), 'the result')
  assert.match(JSON.stringify(sent.result), /quince-5512 is the first line/)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  assert.equal((await (await second).json()).choices[0].message.content, 'The first line is quince-5512.')
}))

test('a repeated call with nothing written before it shows the same thing: the late result answers it', () => withPendingCall(async ({ s, ws, tid, wire, request, answered, results, waitRunsOut }) => {
  // Quick gave up and the model called again without a word first.
  waitRunsOut()
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c2', tool_name: wire, arguments: ARGS } })
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c2'), 'the result for the repeated call', 5000)
  assert.match(JSON.stringify(sent.result), /quince-5512 is the first line/)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.tool_calls?.length ?? 0, 0, 'the client must not get the same call a second time')
  assert.equal(reply.content, 'The first line is quince-5512.')
  assert.equal(results().filter((r) => r.tool_call_id === 'c1').length, 0, 'nothing is sent for the call Quick gave up on')
  assert.ok(s.logs.some((l) => /stopped waiting/.test(l) && l.includes(tid.slice(0, 8))), s.logs.join('\n'))
}))

test('a turn that ended long after the call with nothing written is not waiting either: the thread is told in a message', () => withPendingCall(async ({ ws, tid, request, answered, results, waitRunsOut }) => {
  waitRunsOut()
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const before = ws.userMessages().length
  const second = request(answered)
  const told = await until(() => ws.userMessages()[before], 'the result as a message', 5000)
  assert.match(told.text, /quince-5512 is the first line/)
  assert.equal(results().length, 0, 'no tool_result goes to a call Quick no longer waits for')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  assert.equal((await (await second).json()).choices[0].message.content, 'The first line is quince-5512.')
}))

test('a request the client gave up on while the late result was being prepared loses nothing: the next one still delivers it', () => withPendingCall(async ({ s, ws, tid, wire, request, answered, results, waitRunsOut, clock }) => {
  waitRunsOut()
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: `${GAVE_UP} Let me try again.` } })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c2', tool_name: wire, arguments: ARGS } })
  // The client goes away at the moment the bridge works out what became of
  // the call (the clock is read there for the age of the result).
  const gone = new AbortController()
  clock.read = () => { if (/lateResults/.test(new Error('where').stack)) gone.abort() }
  const body = { model: 'smart', stream: false, tools: [tool('Read')], messages: answered, ...options }
  const dropped = await s.bridge.handle(body, { ...options, signal: gone.signal }).then((r) => r, (e) => e)
  clock.read = null
  assert.ok(gone.signal.aborted, 'the request was given up on at the point this test is about')
  assert.ok(dropped instanceof Error || dropped.status >= 400 || dropped.status === 200, 'the dropped request settles')
  assert.equal(results().length, 0, 'the dropped request sent nothing')
  const again = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c2'), 'the result for the repeated call, from the next request', 5000)
  assert.match(JSON.stringify(sent.result), /quince-5512 is the first line/)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  assert.equal((await (await again).json()).choices[0].message.content, 'The first line is quince-5512.')
}))

// Told in a message, the result is not always believed. Through the real
// Claude Code client (2026-12-26, a command that ran 330 s): the model read
// the message as "a fabricated tool result", wrote that a real result can only
// come back from a call of its own, and made the same call again. The client
// ran the command a second time, for another five and a half minutes, and that
// result was late in the same way.
const DOUBT = 'I cannot take a result pasted into a message. I will run it again.'
async function toldLate({ ws, tid, request, answered, waitRunsOut }) {
  waitRunsOut()
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: GAVE_UP } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const before = ws.userMessages().length
  const second = request(answered)
  await until(() => ws.userMessages()[before], 'the result as a message')
  // In an object: an async function that returns the promise itself waits for it.
  return { second }
}

// The reply to a request, or a failure after five seconds: a call answered
// here by mistake would leave the request open for good.
async function handed(request, what) {
  let message
  request.then(async (r) => { message = (await r.json()).choices[0].message })
  return until(() => message, what, 5000)
}

test('a model that makes the same call again after the message is answered with the result it was told, and the client does not run it a second time', () => withPendingCall(async (h) => {
  const { s, ws, tid, wire, results } = h
  const { second } = await toldLate(h)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: DOUBT } })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c5', tool_name: wire, arguments: ARGS } })
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c5'), 'the result for the call made again', 5000)
  assert.match(JSON.stringify(sent.result), /quince-5512 is the first line/)
  assert.equal(sent.result.isError, false)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: ' The first line is quince-5512.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.tool_calls?.length ?? 0, 0, 'the client must not get the same call a second time')
  assert.match(reply.content, /The first line is quince-5512\.$/)
  assert.ok(s.logs.some((l) => /made the same call again after being told/.test(l) && l.includes(tid.slice(0, 8))), s.logs.join('\n'))
}))

test('the told result answers the call made again once: the same call a second time is the client\'s to run', () => withPendingCall(async (h) => {
  const { ws, tid, wire, results } = h
  const { second } = await toldLate(h)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: DOUBT } })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c5', tool_name: wire, arguments: ARGS } })
  await until(() => results().find((r) => r.tool_call_id === 'c5'), 'the result for the call made again', 5000)
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c6', tool_name: wire, arguments: ARGS } })
  const reply = await handed(second, 'the second repeat handed to the client')
  assert.equal(reply.tool_calls.length, 1, 'a model that reads the file again wants it read again')
  assert.equal(results().filter((r) => r.tool_call_id === 'c6').length, 0)
}))

test('a different call after the message goes to the client, and the told result is then forgotten', () => withPendingCall(async (h) => {
  const { ws, tid, wire, request, answered, results } = h
  const { second } = await toldLate(h)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Now the other file.' } })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c7', tool_name: wire, arguments: { file_path: '/work/other.txt' } } })
  const other = (await (await second).json()).choices[0].message
  assert.equal(other.tool_calls.length, 1)
  const third = request([...answered, other, { role: 'tool', tool_call_id: other.tool_calls[0].id, content: 'other content' }])
  await until(() => results().find((r) => r.tool_call_id === 'c7'), 'the result of the other call')
  // The file may have changed by now: this read is a new one.
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c8', tool_name: wire, arguments: ARGS } })
  const again = await Promise.race([
    handed(third, 'the later read handed to the client'),
    until(() => results().find((r) => r.tool_call_id === 'c8'), 'an outcome for the later read').then(() => 'answered here'),
  ])
  assert.notEqual(again, 'answered here', 'a later read of the same file is not answered from what was told')
  assert.equal(again.tool_calls.length, 1, 'a later read of the same file is handed to the client')
}))
