// The text path keeps one Quick socket per account.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { FakeSocket, installFakes, fakeOutpost, userMessage } from './helpers/fake-quick-socket.mjs'

const ask = (identity, outpost, text) => handleChatCompletions({
  body: { model: 'smart', messages: [{ role: 'user', content: text }] },
  outpostMgr: { ensure: async () => outpost },
  options: { identity },
})

test('two first requests arriving together share one socket', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    const outpost = fakeOutpost()
    const pending = [ask('socket-together', outpost, 'one'), ask('socket-together', outpost, 'two')]
    for (let i = 1; i <= 2; i++) {
      const { ws, m } = await userMessage(i)
      ws.say(m.thread_id, 'ok')
    }
    for (const res of await Promise.all(pending)) assert.equal(res.status, 200)
    assert.equal(FakeSocket.all.length, 1)
  } finally { restore() }
})

test('a new backend object for the same account reuses the open socket', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    for (const [i, text] of ['one', 'two', 'three'].entries()) {
      const pending = ask('socket-reloaded', fakeOutpost(), text)
      const { ws, m } = await userMessage(i + 1)
      ws.say(m.thread_id, 'ok')
      assert.equal((await pending).status, 200)
    }
    assert.equal(FakeSocket.all.length, 1)
  } finally { restore() }
})

test('a socket replaced because the device id changed is closed', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    for (const [i, device] of ['device-1', 'device-2'].entries()) {
      const pending = ask('socket-replaced', fakeOutpost('a', () => device), device)
      const { ws, m } = await userMessage(i + 1)
      ws.say(m.thread_id, 'ok')
      assert.equal((await pending).status, 200)
    }
    assert.equal(FakeSocket.all.length, 2)
    assert.equal(FakeSocket.all[0].readyState, 3, 'the replaced socket is closed')
    assert.equal(FakeSocket.all[1].readyState, 1)
  } finally { restore() }
})

test('different accounts keep different sockets', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    for (const [i, identity] of ['socket-first', 'socket-second'].entries()) {
      const pending = ask(identity, fakeOutpost(), 'hello')
      const { ws, m } = await userMessage(i + 1)
      ws.say(m.thread_id, 'ok')
      assert.equal((await pending).status, 200)
    }
    assert.equal(FakeSocket.all.length, 2)
  } finally { restore() }
})

test('a socket left unopened by a failed connect is closed and replaced', { timeout: 4_000 }, async () => {
  const restore = installFakes()
  try {
    const outpost = fakeOutpost()
    const first = ask('socket-failed', outpost, 'one')
    const one = await userMessage(1)
    one.ws.say(one.m.thread_id, 'ok')
    assert.equal((await first).status, 200)
    one.ws.readyState = 0
    const second = ask('socket-failed', outpost, 'two')
    const two = await userMessage(2)
    two.ws.say(two.m.thread_id, 'ok')
    assert.equal((await second).status, 200)
    assert.notEqual(two.ws, one.ws)
    assert.equal(one.ws.readyState, 3)
  } finally { restore() }
})
