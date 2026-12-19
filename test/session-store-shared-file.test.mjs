// One thread cache file, several store instances.
//
// The plugin host keeps one bridge (and one store) per account, and the
// text-convention handler keeps its own. Each store used to hold its own copy
// of the whole file in memory and write it back whole, so the instance that
// saved last erased every key the other had stored since: a conversation's
// thread vanished in the middle of a session, the next request found nothing
// to continue, and the whole transcript was replayed — which the model answers
// as somebody else's record. These tests pin the merge: no instance may drop
// another's entries, and a key removed on purpose must stay removed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSessionStore } from '../lib/sessions.mjs'

const dir = () => mkdtempSync(path.join(tmpdir(), 'sess-shared-'))
// The store saves on a 200 ms timer; wait for both writers to land.
const settle = () => new Promise((r) => setTimeout(r, 500))

test('two stores on one file keep each other’s entries', async () => {
  const d = dir()
  const file = path.join(d, 'threads.json')
  try {
    const a = createSessionStore({ file })
    const b = createSessionStore({ file })
    a.set('kA', { threadId: 'thread-a' })
    await settle()
    b.set('kB', { threadId: 'thread-b' })
    await settle()
    // A third instance reads what is on disk now.
    const c = createSessionStore({ file })
    assert.equal(c.has('kA'), true, 'the first instance’s entry must survive the second instance’s save')
    assert.equal(c.has('kB'), true)
    // The instances that are already running see each other's writes too.
    assert.equal(a.peek('kB')?.threadId, 'thread-b')
    assert.equal(b.peek('kA')?.threadId, 'thread-a')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('a key taken on purpose is not resurrected by another instance', async () => {
  const d = dir()
  const file = path.join(d, 'threads.json')
  try {
    const a = createSessionStore({ file })
    const b = createSessionStore({ file })
    a.set('k', { threadId: 'thread-1' })
    await settle()
    assert.equal(b.peek('k')?.threadId, 'thread-1')
    // `b` claims the thread for a turn; a later save by `a` must not bring
    // the claimed key back (two requests would then continue one thread).
    assert.equal(b.take('k')?.threadId, 'thread-1')
    a.set('other', { threadId: 'thread-2' })
    await settle()
    assert.equal(b.has('k'), false)
    const c = createSessionStore({ file })
    assert.equal(c.has('k'), false, 'a taken key must not come back from the file')
    assert.equal(c.has('other'), true)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('a key dropped on purpose is not resurrected either', async () => {
  const d = dir()
  const file = path.join(d, 'threads.json')
  try {
    const a = createSessionStore({ file })
    a.set('k', { threadId: 'thread-1' })
    await settle()
    const b = createSessionStore({ file })
    assert.equal(b.has('k'), true)
    b.drop('k')
    a.set('other', { threadId: 'thread-2' })
    await settle()
    assert.equal(b.has('k'), false)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('the device binding survives a reload through a second writer', async () => {
  const d = dir()
  const file = path.join(d, 'threads.json')
  try {
    const a = createSessionStore({ file })
    a.set('k', { threadId: 'thread-1', deviceId: 'outpost-1', nameSig: 'Bash\nRead', sig: 'sig-1' })
    await settle()
    // Another account's store saves; the entry must keep its binding, or the
    // bridge reads it as a changed tool set and replays the transcript.
    const b = createSessionStore({ file })
    b.set('other', { threadId: 'thread-2' })
    await settle()
    const c = createSessionStore({ file })
    const e = c.peek('k')
    assert.equal(e.deviceId, 'outpost-1')
    assert.equal(e.nameSig, 'Bash\nRead')
    assert.equal(e.sig, 'sig-1')
  } finally { rmSync(d, { recursive: true, force: true }) }
})
