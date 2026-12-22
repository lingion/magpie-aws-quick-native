// One Quick thread serves one client session.
//
// Live 2026-12-22: two Claude Code sessions ran at once, one taking README
// screenshots and one reviewing a pull request. The store ended up with both
// session ids naming thread 58cdc979, because the second session's request
// arrived with no thread of its own and was continued on the thread the first
// one held. Quick keeps a thread's history server-side, so the README session
// then answered out of the PR review's conversation.
//
// The rule these tests hold: a thread is recorded under a session id only when
// no other session id holds it, and it is continued only by the session id
// that holds it. A record written before the field existed carries no id and
// is still taken on trust, so older conversations are not replayed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionStore, sessionRecord, threadBelongsTo, bindSessionThread } from '../lib/sessions.mjs'

const rec = (threadId, sid, extra = {}) => sessionRecord({ threadId, account: 'acct', deviceId: 'dev', nameSig: 'n', sig: 's', sid, ...extra })

test('a thread with no other session id is free for a session', () => {
  const store = createSessionStore()
  assert.equal(threadBelongsTo(store, 'thread-a', 'sid-1'), true)
})

test('a thread recorded under one session id is refused to another', () => {
  const store = createSessionStore()
  bindSessionThread(store, ['sess:scope:sid-1'], 'sid-1', rec('thread-a', 'sid-1'))
  assert.equal(threadBelongsTo(store, 'thread-a', 'sid-1'), true)
  assert.equal(threadBelongsTo(store, 'thread-a', 'sid-2'), false)
})

test('the second session cannot bind a thread the first one holds', () => {
  const store = createSessionStore()
  const first = bindSessionThread(store, ['sess:scope:sid-1'], 'sid-1', rec('thread-a', 'sid-1'))
  const second = bindSessionThread(store, ['sess:scope:sid-2'], 'sid-2', rec('thread-a', 'sid-2'))
  assert.equal(first, true)
  assert.equal(second, false, 'a held thread must not be recorded under a second session id')
  assert.equal(store.peek('sess:scope:sid-2'), undefined, 'nothing may be written under the second session id')
})

test('a record written before the field existed is taken on trust', () => {
  const store = createSessionStore()
  store.set('sess:scope:sid-1', rec('thread-old'))
  assert.equal(threadBelongsTo(store, 'thread-old', 'sid-2'), true, 'an unlabelled record must not block an older conversation')
  const bound = bindSessionThread(store, ['sess:scope:sid-2'], 'sid-2', { ...rec('thread-old'), sid: undefined })
  assert.equal(bound, true)
})

test('the binding is written under every key the session uses', () => {
  const store = createSessionStore()
  const keys = ['sess:local:sid-1', 'sess:shared:sid-1']
  bindSessionThread(store, keys, 'sid-1', rec('thread-a', 'sid-1'))
  for (const key of keys) assert.equal(store.peek(key)?.threadId, 'thread-a', `${key} must name the thread`)
})

test('a held thread is not bound when the request has no session id', () => {
  const store = createSessionStore()
  bindSessionThread(store, ['sess:scope:sid-1'], 'sid-1', rec('thread-a', 'sid-1'))
  assert.equal(bindSessionThread(store, ['sess:scope:none'], '', rec('thread-a', '')), false)
})

test('one thread named by two session ids reports both holders', () => {
  const store = createSessionStore()
  store.set('sess:scope:sid-1', rec('thread-a', 'sid-1'))
  store.set('sess:scope:sid-2', rec('thread-a', 'sid-2'))
  const holders = store.threadHolders('thread-a')
  assert.deepEqual([...holders].sort(), ['sid-1', 'sid-2'])
  assert.equal(threadBelongsTo(store, 'thread-a', 'sid-1'), false, 'a thread two sessions name is not either one\'s alone')
})

test('the session id survives a restart: a reloaded record still refuses the other session', async () => {
  // The host restarts dozens of times a day (every plugin update), and the
  // store is a file. A record reloaded without its session id looks like one
  // written before the field existed, which is taken on trust — the check
  // would be gone after the first restart, and two sessions could share a
  // thread again (2026-12-22, the failure this field exists to stop).
  const { mkdtempSync } = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'thread-ownership-'))
  const file = path.join(dir, 'threads.json')
  const first = createSessionStore({ file })
  bindSessionThread(first, ['sess:scope:sid-1'], 'sid-1', rec('thread-a', 'sid-1'))
  // The file write is debounced by 200 ms (sessions.mjs persist); wait for it
  // so the "restart" reads what the first store wrote.
  await new Promise((r) => setTimeout(r, 400))
  const second = createSessionStore({ file })
  assert.equal(threadBelongsTo(second, 'thread-a', 'sid-1'), true, 'the owner may continue it after a restart')
  assert.equal(threadBelongsTo(second, 'thread-a', 'sid-2'), false, 'another session may not continue it after a restart')
})
