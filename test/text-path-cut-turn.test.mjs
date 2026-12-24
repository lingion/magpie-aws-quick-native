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
