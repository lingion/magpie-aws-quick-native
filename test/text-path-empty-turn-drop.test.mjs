// An empty turn discards the thread records it took, on disk too: the thread
// may be broken, and a restarted host must not find it again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { installFakes, fakeOutpost, userMessage } from './helpers/fake-quick-socket.mjs'

// `rewrite` changes the oldest message, so only the session id finds the thread.
for (const [match, sessionKey, rewrite] of [['content', '', false], ['session id', 'sess-empty-drop', true]]) {
  test(`after an empty turn a restarted host does not find the record matched by ${match}`, { timeout: 4_000 }, async () => {
    const restore = installFakes()
    const dir = mkdtempSync(join(tmpdir(), 'quick-empty-drop-'))
    const file = join(dir, 'sessions.json')
    try {
      const sessions = createSessionStore({ file, pid: 101 })
      const ask = (messages) => handleChatCompletions({
        body: { model: 'smart', messages },
        outpostMgr: { ensure: async () => fakeOutpost() },
        sessions,
        options: { identity: `empty-drop-${match}`, sessionKey },
      })
      const first = ask([{ role: 'user', content: 'read the file' }])
      const one = await userMessage(1)
      one.ws.say(one.m.thread_id, 'the file says 120')
      const reply = (await (await first).json()).choices[0].message

      const took = []
      const take = sessions.take
      sessions.take = (key) => {
        const entry = take(key)
        if (entry) took.push(key)
        return entry
      }
      const second = ask([
        { role: 'user', content: rewrite ? 'please read the file' : 'read the file' },
        reply,
        { role: 'user', content: 'now count the lines' },
      ])
      const two = await userMessage(2)
      assert.equal(two.m.thread_id, one.m.thread_id, 'the turn reuses the thread')
      two.ws.emit({ type: 'message_complete', thread_id: two.m.thread_id, payload: {} })
      assert.equal((await second).status, 502)
      sessions.flush()

      const restarted = createSessionStore({ file, pid: 202, isAlive: () => false })
      assert.deepEqual(took.map((k) => k.startsWith('sess:')), [!!sessionKey])
      assert.equal(restarted.peek(took[0]), undefined)
    } finally {
      restore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
