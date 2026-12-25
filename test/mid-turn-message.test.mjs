// A client can send the results of a turn's tool calls together with a new
// message from the user: Claude Code does when the user types while the model
// is working, Codex when the user interrupts. The results go to the turn that
// is waiting for them, and the user's message is sent as a turn of its own
// once that turn has ended.
//
// The turn that got its results does not end at once: it usually asks for its
// next tool call first. That call is answered as not executed, and the model
// then needs a moment to write its closing words. The wait for the old turn
// took the pause after the refused call for the end of the turn, sent the
// user's message on top of the turn that was still running, and handed the
// old turn's closing words to the client as the answer (live 2026-12-25, a
// Claude Code session: the user typed a correction mid-turn, and the reply was
// a status note that said the model had been interrupted and saw no new
// message; the correction was only answered one request later).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createSessionStore } from '../lib/sessions.mjs'
import { harness, answerTurns, until, tool } from './helpers/quick-harness.mjs'

const wireOf = (name) => `quickway__${createHash('sha256').update(name).digest('hex').slice(0, 16)}_${name.slice(-18)}`
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.ref?.() })
const message = async (req) => (await (await req).json()).choices[0].message

// Longer than the pause that ends an ordinary turn after a tool call.
const LONGER_THAN_THE_QUIET_WINDOW = 1200

// One request that leaves a tool call open, then a second one that carries its
// result and a new message from the user. Returns once the old turn has asked
// for one more call and the bridge has refused it.
async function resultsThenMessage(h, words) {
  const base = [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'read the files a, b and c, one at a time' }]
  const opts = { sessionKey: 'window-1' }
  const tools = [tool('Read')]
  const first = h.bridge.handle({ model: 'smart', stream: false, tools, messages: base }, opts)
  const { ws, tid } = await answerTurns(h, { untilText: 'read the files a, b and c' })
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'call-a', tool_name: wireOf('Read'), arguments: { file_path: '/a' } } })
  const called = await message(first)
  const from = ws.frames.length
  const sent = (type) => ws.frames.slice(from).filter((f) => f.type === type)
  const second = h.bridge.handle({
    model: 'smart', stream: false, tools,
    messages: [...base, called, { role: 'tool', tool_call_id: 'call-a', content: 'first line of a' }, { role: 'user', content: words }],
  }, opts)
  await until(() => sent('tool_result').find((f) => f.payload.tool_call_id === 'call-a'), 'the result of the open call')
  // The old turn goes on with its work: it asks for the next file.
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'call-b', tool_name: wireOf('Read'), arguments: { file_path: '/b' } } })
  const refusal = await until(() => sent('tool_result').find((f) => f.payload.tool_call_id === 'call-b'), 'the answer to the call the old turn made')
  return { ws, tid, second, sent, refusal }
}

test('the user\'s new message waits until the turn that got its results has really ended', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const { ws, tid, second, sent } = await resultsThenMessage(h, 'also tell me what 17 plus 25 is')
    // The model is still writing: nothing arrives for longer than the pause
    // that ends an ordinary turn after a tool call.
    await sleep(LONGER_THAN_THE_QUIET_WINDOW)
    assert.equal(sent('user_message').length, 0, 'the message is not sent on top of a turn that is still running')

    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'I was interrupted and see no new message.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const asked = await until(() => sent('user_message')[0], 'the user\'s message')
    assert.ok(asked.payload.text.includes('17 plus 25'))

    await sleep(20)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'It is 42.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const answer = await message(second)
    assert.equal(answer.content, 'It is 42.', 'the client gets the answer to the user\'s message, not the old turn\'s closing words')
    assert.equal(answer.tool_calls, undefined)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('a call refused while the old turn settles says why, and that it can be made again', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const { ws, tid, second, refusal } = await resultsThenMessage(h, 'also tell me what 17 plus 25 is')
    const text = refusal.payload.result.content[0].text
    assert.equal(refusal.payload.result.isError, true, 'never a made-up success')
    assert.match(text, /not executed/i)
    assert.match(text, /next message .* arrived/i, 'the reason is what happened: the conversation\'s next message arrived')
    assert.match(text, /again/i, 'the call is not forbidden for good: it can be made again afterwards')
    // The model read "the client had already moved on" as the end of the
    // task, stopped working and wrote a status report instead.
    assert.doesNotMatch(text, /moved on/i)

    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.frames.filter((f) => f.type === 'user_message').some((f) => String(f.payload.text).includes('17 plus 25')), 'the user\'s message')
    await sleep(20)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'It is 42.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await message(second)).content, 'It is 42.')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

// A background task's finish notice is such a message too: Claude Code sends
// it with the results when a sub-agent ends while the main turn is working.
// It takes the same road as the user's words: the results go to the waiting
// turn, and the notice is a turn of its own once that turn has ended. It is
// not attached to a tool result, where the model takes text it did not ask
// for as injected.
test('a finish notice that comes with tool results is sent as its own turn, after the old one', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const notice = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>t7</task-id>\n<status>completed</status>\n<summary>Agent "audit" finished</summary>\n<result>The lexer accepts an unclosed string.</result>\n</task-notification>\n</system-reminder>'
    const { ws, tid, second, sent, refusal } = await resultsThenMessage(h, notice)
    assert.match(refusal.payload.result.content[0].text, /next message .* arrived/i)
    const results = sent('tool_result').find((f) => f.payload.tool_call_id === 'call-a')
    assert.ok(!JSON.stringify(results.payload).includes('unclosed string'), 'the notice is not attached to the result of a tool call')
    await sleep(LONGER_THAN_THE_QUIET_WINDOW)
    assert.equal(sent('user_message').length, 0, 'not on top of the turn that is still running')

    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const asked = await until(() => sent('user_message')[0], 'the notice')
    assert.ok(asked.payload.text.includes('Result of background task t7 (completed)'))
    assert.ok(asked.payload.text.includes('The lexer accepts an unclosed string.'))
    assert.ok(!asked.payload.text.includes('<task-notification>'))

    await sleep(20)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The audit found one defect.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await message(second)).content, 'The audit found one defect.')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})
