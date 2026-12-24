// A client that drops the response body stops the turn upstream.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { handleMessages } from '../lib/anthropic.mjs'
import { FakeSocket, installFakes, fakeOutpost, userMessage, until } from './helpers/fake-quick-socket.mjs'

const ask = (identity, extra = {}) => handleChatCompletions({
  body: { model: 'smart', stream: true, messages: [{ role: 'user', content: 'hello' }], ...extra },
  outpostMgr: { ensure: async () => fakeOutpost() },
  options: { identity, headerWaitMs: 20 },
})
const stopped = (ws, tid) => until(() => ws.stops().some((s) => s.thread_id === tid), 'stop_generation', 2_000)

test('cancelling a silent response body sends stop_generation', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    const res = await ask('cancel-silent')
    const { ws, m } = await userMessage(1)
    await res.body.getReader().cancel()
    await stopped(ws, m.thread_id)
  } finally { restore() }
})

test('cancelling a response body that has started sends stop_generation', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    const pending = ask('cancel-started')
    const { ws, m } = await userMessage(1)
    ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'a long answer that has started. ' } })
    const reader = (await pending).body.getReader()
    await reader.read()
    await reader.cancel()
    await stopped(ws, m.thread_id)
  } finally { restore() }
})

test('cancelling the Messages shim cancels the completion under it', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    const res = await handleMessages(
      { model: 'smart', stream: true, messages: [{ role: 'user', content: 'hello' }] },
      (body) => ask('cancel-shim', body),
    )
    const reader = res.body.getReader()
    await reader.read()
    const { ws, m } = await userMessage(1)
    await reader.cancel()
    await stopped(ws, m.thread_id)
    assert.equal(FakeSocket.all.length, 1)
  } finally { restore() }
})
