// The session file is shared by several processes (one bridge per account, the
// text handler, and two hosts at once while a plugin update runs). Three
// failures were reproduced on it 2026-12-22, each one costing a conversation
// its thread:
//
//   1. Read-merge-write without a lock: three writers, twelve rounds, six of
//      them ended with one writer's whole batch gone.
//   2. A copy this instance already held never took a newer copy from the
//      file, so a second instance kept naming the thread the conversation had
//      already left.
//   3. An entry past its TTL still counted as the thread's holder, and refused
//      the thread to every session for the rest of the TTL.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSessionStore, sessionRecord, threadBelongsTo } from '../lib/sessions.mjs'

const storeUrl = fileURLToPath(new URL('../lib/sessions.mjs', import.meta.url))
const rec = (threadId, sid) => ({ ...sessionRecord({ threadId, sid }), sid })

function writer(file, tag, count) {
  const code = `
    import { createSessionStore } from ${JSON.stringify(storeUrl)}
    const [file, tag, count] = process.argv.slice(1)
    const s = createSessionStore({ file })
    for (let i = 0; i < Number(count); i++) s.set(\`\${tag}-\${i}\`, { threadId: \`t-\${tag}-\${i}\`, sid: \`\${tag}-sid\` })
    s.flush()
  `
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, file, tag, String(count)], { stdio: 'ignore' })
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`writer ${tag} exited ${c}`))))
  })
}

test('three processes writing one session file keep every key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-store-race-'))
  const file = join(dir, 'threads.json')
  writeFileSync(file, JSON.stringify({ entries: {} }))
  // 60 each stays under the store's 200-entry cap, so a key missing from the
  // file can only be a lost write, not this instance's LRU eviction.
  await Promise.all(['A', 'B', 'C'].map((tag) => writer(file, tag, 60)))
  const keys = Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries ?? {})
  assert.equal(keys.length, 180, 'no writer\'s batch may be erased by another')
})

test('a newer copy on disk replaces this instance\'s older copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-store-stale-'))
  const file = join(dir, 'threads.json')
  const a = createSessionStore({ file })
  a.set('k', rec('thread-old', 'sid-a'))
  await new Promise((r) => setTimeout(r, 300)) // the write is debounced by 200 ms
  const b = createSessionStore({ file })
  assert.equal(b.peek('k')?.threadId, 'thread-old', 'the second instance starts from what the first wrote')
  b.set('k', rec('thread-new', 'sid-a'))
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(a.peek('k')?.threadId, 'thread-new', 'the first instance takes the newer copy from the file')
})

test('an entry past its TTL no longer holds its thread', () => {
  let t = 1_000
  const store = createSessionStore({ ttlMs: 60_000, now: () => t })
  store.set('sess:scope:sid-1', rec('thread-a', 'sid-1'))
  assert.equal(threadBelongsTo(store, 'thread-a', 'sid-2'), false, 'a live record holds the thread')
  t += 10 * 60_000
  assert.equal(threadBelongsTo(store, 'thread-a', 'sid-2'), true, 'an expired record must not hold it forever')
})
