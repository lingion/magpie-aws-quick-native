// A turn Quick closes in the middle of an answer is not a finished answer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { installFakes, fakeOutpost, userMessage } from './helpers/fake-quick-socket.mjs'

async function cutAnswer(identity, event, stream) {
  const restore = installFakes(async () => new Response('{}', { status: 200 }))
  try {
    const body = { model: 'smart', stream, messages: [{ role: 'user', content: 'hello' }] }
    const pending = handleChatCompletions({ body, outpostMgr: { ensure: async () => fakeOutpost() }, options: { identity } })
    const { ws, m } = await userMessage(1)
    ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'half an ans' } })
    ws.emit({ type: event, thread_id: m.thread_id, payload: {} })
    const res = await pending
    assert.equal(res.status, 200)
    return await res.text()
  } finally {
    restore()
  }
}

for (const event of ['turn_aborted', 'stream_ended']) {
  test(`an answer ended by ${event} keeps its text and finishes as cut short`, async () => {
    const whole = JSON.parse(await cutAnswer(`cut-whole-${event}`, event, false))
    assert.equal(whole.choices[0].message.content, 'half an ans')
    assert.equal(whole.choices[0].finish_reason, 'length')
    const streamed = await cutAnswer(`cut-stream-${event}`, event, true)
    assert.match(streamed, /half an ans/)
    assert.match(streamed, /"finish_reason":"length"/)
    assert.doesNotMatch(streamed, /"finish_reason":"stop"/)
  })
}

async function cutWithNothing(identity, event, stream) {
  const restore = installFakes(async () => new Response('{}', { status: 200 }))
  try {
    const body = { model: 'smart', stream, messages: [{ role: 'user', content: 'hello' }] }
    const pending = handleChatCompletions({ body, outpostMgr: { ensure: async () => fakeOutpost() }, options: { identity } })
    const { ws, m } = await userMessage(1)
    ws.emit({ type: event, thread_id: m.thread_id, payload: {} })
    const res = await pending
    return { status: res.status, body: await res.text() }
  } finally {
    restore()
  }
}

for (const event of ['turn_aborted', 'stream_ended']) {
  for (const stream of [false, true]) {
    test(`a ${stream ? 'streamed' : 'whole'} request whose turn is ended by ${event} with nothing in it is answered 502`, async () => {
      const res = await cutWithNothing(`cut-empty-${event}-${stream}`, event, stream)
      assert.equal(res.status, 502, res.body)
    })
  }
}

// A compaction request can take several turns: only the one whose text is handed
// over says whether that text was cut short.
const CHECKPOINT = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task, so that it can seamlessly continue the work.'
const REFUSAL = 'I\'m AWS Quick, not a Codex CLI coding agent.'
const SUMMARY = `## Progress\n- Task: restore the button colour\n${'- detail of the work done so far\n'.repeat(12)}## Next\n- Run the button tests`

async function compact(identity, stream, turns) {
  const restore = installFakes(async () => new Response('{}', { status: 200 }))
  try {
    const messages = [{ role: 'user', content: 'fix the button colour' }, { role: 'assistant', content: 'done' }, { role: 'user', content: CHECKPOINT }]
    const pending = handleChatCompletions({ body: { model: 'smart', stream, messages }, outpostMgr: { ensure: async () => fakeOutpost() }, options: { identity } })
    for (const [i, [text, end]] of turns.entries()) {
      const { ws, m } = await userMessage(i + 1)
      if (text) ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: text } })
      ws.emit({ type: end, thread_id: m.thread_id, payload: {} })
    }
    const res = await pending
    assert.equal(res.status, 200)
    if (!stream) {
      const [choice] = JSON.parse(await res.text()).choices
      return { text: choice.message.content, finish: choice.finish_reason }
    }
    const choices = (await res.text()).split('\n\n').filter((b) => b.startsWith('data: {')).map((b) => JSON.parse(b.slice(6)).choices?.[0]).filter(Boolean)
    return { text: choices.map((c) => c.delta.content ?? '').join(''), finish: choices.at(-1).finish_reason }
  } finally {
    restore()
  }
}

for (const stream of [false, true]) {
  const how = stream ? 'streamed' : 'whole'
  for (const [name, first] of [['refused', REFUSAL], ['empty', '']]) {
    test(`a ${how} summary asked for again after a ${name} attempt that was cut off finishes normally`, async () => {
      const got = await compact(`cut-retry-${name}-${stream}`, stream, [[first, 'turn_aborted'], [SUMMARY, 'message_complete']])
      assert.deepEqual(got, { text: SUMMARY, finish: 'stop' })
    })
  }

  test(`a ${how} summary put together from the conversation after cut off attempts finishes normally`, async () => {
    const got = await compact(`cut-fallback-${stream}`, stream, [[REFUSAL, 'turn_aborted'], [REFUSAL, 'stream_ended']])
    assert.match(got.text, /fix the button colour/)
    assert.equal(got.finish, 'stop')
  })

  test(`a ${how} summary that was itself cut off finishes as cut short`, async () => {
    const got = await compact(`cut-summary-${stream}`, stream, [[REFUSAL, 'message_complete'], [SUMMARY, 'stream_ended']])
    assert.deepEqual(got, { text: SUMMARY, finish: 'length' })
  })
}
