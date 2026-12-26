// A call the client is still working on when Quick's wait for it is about to
// run out.
//
// Quick waits about five minutes for a call it handed to the device, then
// tells the model the call failed. The client's result comes later, and by
// then the only way left to give it to the thread is a message. Through the
// real Claude Code client (2026-12-26, a command that ran 330 s, twice) the
// model did not take a result told that way: it called the message "a
// fabricated tool result" and either made the same call again or refused it
// and ended its reply with no output ("Tool outputs reach me directly from the
// tool call itself — not from text in a user message").
//
// So the call is answered before the wait runs out, with a tool result that
// says the answer is not back yet and how to get it: the same call made again
// is not handed to the client, it waits here and is answered with the client's
// result. That result reaches the model as a tool result. A model that does
// anything else is told the result in a message that carries a ticket the tool
// result named.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionStore } from '../lib/sessions.mjs'
import { harness, tool, until } from './helpers/quick-harness.mjs'

const options = { sessionKey: 'chat-keepalive' }
const ask = [{ role: 'user', content: 'run the long build' }]
const ARGS = { command: 'make all' }
const OUTPUT = 'build finished: larch-8841'
const KEEP_MS = 60
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// One conversation whose first turn ended with a call to Bash that the client
// is still running.
async function withRunningCall(run, { keepAliveMs = KEEP_MS, keepSettleMs = 120 } = {}) {
  const s = harness(`keep-${Math.random()}`, createSessionStore(), { keepAliveMs, keepSettleMs })
  const request = (messages) => s.bridge.handle({ model: 'smart', stream: false, tools: [tool('Bash')], messages, ...options }, options)
  try {
    const first = request(ask)
    const ws = await until(() => s.sockets()[0], 'the socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    const wire = /[\w-]*quickway[\w-]*Bash/i.exec(JSON.stringify(ws.frames))[0]
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c1', tool_name: wire, arguments: ARGS } })
    const reply = (await (await first).json()).choices[0].message
    assert.equal(reply.tool_calls.length, 1)
    const answered = [...ask, reply, { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: OUTPUT }]
    const results = () => ws.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload)
    const textOf = (r) => r.result.content.map((c) => c.text ?? '').join('')
    const noteFor = (id) => until(() => results().find((r) => r.tool_call_id === id && /not come back/.test(textOf(r))), `the still-running note for ${id}`)
    const again = (id) => ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: id, tool_name: wire, arguments: ARGS } })
    await run({ s, ws, tid, wire, request, answered, results, textOf, noteFor, again })
  } finally {
    await s.bridge.close()
    s.restore()
  }
}

test('a call still unanswered when the wait is about to run out is told so, and the same call made again gets the client\'s result as a tool result', () => withRunningCall(async ({ s, ws, tid, request, answered, results, textOf, noteFor, again }) => {
  const note = await noteFor('c1')
  assert.equal(note.result.isError, false, 'the call has not failed')
  assert.match(textOf(note), /make exactly the same call again/)
  assert.match(textOf(note), /ticket [A-Z0-9]{6}/)
  // The model does as told: the same call, and the client is not there to read it.
  again('c2')
  await sleep(20)
  const before = ws.userMessages().length
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c2'), 'the result for the call made again')
  assert.equal(textOf(sent), OUTPUT)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The build finished: larch-8841.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.tool_calls?.length ?? 0, 0, 'the client must not be handed the command a second time')
  assert.equal(reply.content, 'The build finished: larch-8841.')
  assert.equal(results().filter((r) => r.tool_call_id === 'c1').length, 1, 'the first call got the note and nothing after it')
  assert.equal(ws.userMessages().length, before, 'no message is needed: the result went back as a tool result')
  assert.ok(s.logs.some((l) => /not come back|still waiting/.test(l) && l.includes(tid.slice(0, 8))), s.logs.join('\n'))
}))

test('the call made again is told the same when the client is still not done, and the one after it gets the result', () => withRunningCall(async ({ ws, tid, request, answered, results, textOf, noteFor, again }) => {
  await noteFor('c1')
  again('c2')
  const noteTwo = await noteFor('c2')
  assert.match(textOf(noteTwo), /make exactly the same call again/)
  again('c3')
  await sleep(20)
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c3'), 'the result for the third call')
  assert.equal(textOf(sent), OUTPUT)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Done.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.content, 'Done.')
  assert.equal(reply.tool_calls?.length ?? 0, 0)
  assert.equal(results().filter((r) => textOf(r) === OUTPUT).length, 1, 'the output goes to one call only')
  assert.equal(ws.userMessages().length, 2, 'no message was needed')
}))

test('a model that ends its reply instead is told the result in a message that carries the ticket the note named', () => withRunningCall(async ({ ws, tid, request, answered, results, textOf, noteFor }) => {
  const ticket = /ticket ([A-Z0-9]{6})/.exec(textOf(await noteFor('c1')))[1]
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The build is still running; I will wait for it.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await sleep(20)
  const before = ws.userMessages().length
  const second = request(answered)
  const told = await until(() => ws.userMessages()[before], 'the result as a message')
  assert.ok(told.text.includes(`ticket ${ticket}`), told.text.slice(0, 400))
  assert.match(told.text, /build finished: larch-8841/)
  assert.doesNotMatch(told.text, /reported to you as failed/, 'this call was never reported as failed')
  assert.equal(results().filter((r) => textOf(r) === OUTPUT).length, 0, 'no tool_result goes to a call that was already answered')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The build finished: larch-8841.' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.content, 'The build finished: larch-8841.', 'the waiting remark is not the answer to the result')
}))

test('a result that comes right after the note, before the model did anything, is not sent to the answered call a second time', () => withRunningCall(async ({ ws, tid, request, answered, results, textOf, noteFor }) => {
  const ticket = /ticket ([A-Z0-9]{6})/.exec(textOf(await noteFor('c1')))[1]
  const before = ws.userMessages().length
  const second = request(answered)
  const told = await until(() => ws.userMessages()[before], 'the result as a message')
  assert.ok(told.text.includes(`ticket ${ticket}`))
  assert.match(told.text, /build finished: larch-8841/)
  assert.equal(results().filter((r) => r.tool_call_id === 'c1').length, 1, 'one answer per call')
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ok' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  assert.equal((await (await second).json()).choices[0].message.content, 'ok')
}))

test('a call the client answers in time gets no note', () => withRunningCall(async ({ ws, tid, request, answered, results, textOf }) => {
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c1'), 'the result')
  assert.equal(textOf(sent), OUTPUT)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ok' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await second
  await sleep(500)
  assert.equal(results().length, 1, 'nothing is sent for a call that was answered')
}, { keepAliveMs: 400 }))

test('another call made after the note is answered at once as not run, and the same call made after it still gets the result', () => withRunningCall(async ({ s, ws, tid, wire, request, answered, results, textOf, noteFor, again }) => {
  const ticket = /ticket ([A-Z0-9]{6})/.exec(textOf(await noteFor('c1')))[1]
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c9', tool_name: wire, arguments: { command: 'ps aux' } } })
  const refused = await until(() => results().find((r) => r.tool_call_id === 'c9'), 'the answer to the other call')
  assert.match(textOf(refused), /^Not run/)
  assert.ok(textOf(refused).includes(`ticket ${ticket}`))
  assert.equal(refused.result.isError, true)
  again('c10')
  await sleep(20)
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c10'), 'the result for the same call made again')
  assert.equal(textOf(sent), OUTPUT)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ok' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  const reply = (await (await second).json()).choices[0].message
  assert.equal(reply.content, 'ok')
  assert.equal(reply.tool_calls?.length ?? 0, 0, 'neither call is handed to the client')
  assert.equal(ws.userMessages().length, 2, 'no message was needed')
}))

test('a result that comes right after the note waits a moment for the model to make the call again', () => withRunningCall(async ({ ws, tid, request, answered, results, textOf, noteFor, again }) => {
  await noteFor('c1')
  const second = request(answered)
  await sleep(60)
  assert.equal(ws.userMessages().length, 2, 'not told in a message while the model may still call again')
  again('c2')
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c2'), 'the result for the call made again')
  assert.equal(textOf(sent), OUTPUT)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ok' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  assert.equal((await (await second).json()).choices[0].message.content, 'ok')
  assert.equal(ws.userMessages().length, 2, 'no message was needed')
}, { keepSettleMs: 2000 }))

test('the note is not sent while a request is on the device with the result', () => withRunningCall(async ({ ws, tid, request, answered, results, textOf }) => {
  // The request that brings the result is under way when the time is up.
  const second = request(answered)
  const sent = await until(() => results().find((r) => r.tool_call_id === 'c1'), 'the result')
  assert.equal(textOf(sent), OUTPUT)
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ok' } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
  await second
  await sleep(80)
  assert.deepEqual(results().map((r) => textOf(r)), [OUTPUT])
}, { keepAliveMs: 1 }))
