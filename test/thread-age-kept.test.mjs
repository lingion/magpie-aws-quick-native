// How old a thread is must survive every way its record is stored again.
//
// A thread that was left alone too long is not continued (see
// THREAD_IDLE_MAX_MS). Its age is read from its record, and a record is
// stored again without a turn having run on the thread: a turn that failed
// puts back what it took, an account failure marks the record, a request the
// client gave up on notes which calls were answered. Each of these wrote the
// record with the present time and nothing else to tell its age by, so an old
// thread looked new again and was continued although it held nothing.
//
// Locks: the age of a thread follows its record through a put-back, a copy
// stored in its place and a host restart; a record of another thread, or one
// that says itself when its turn ended, is not given somebody else's age.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore } from '../lib/sessions.mjs'

const T = 1_700_000_000_000
const HOUR = 60 * 60 * 1000
const WRITTEN = T - 5 * HOUR

// A file holding one record from before the turn time was stored: all that
// tells its age is when its row was last written, five hours ago.
const withOldRow = (fn) => () => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-age-'))
  const file = join(dir, 'threads.json')
  try {
    writeFileSync(file, JSON.stringify({ entries: { k: { threadId: 'thread-old', at: WRITTEN, replyKey: 'rk' } } }))
    // A host that starts `later` milliseconds after T.
    const open = (later = 0) => createSessionStore({ file, now: () => T + later })
    fn(open)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
const ageAfterRestart = (open) => {
  const next = open(1000)
  return next.lastTurnAt(next.peek('k'))
}

test('a record that was never stored again is as old as its row', withOldRow((open) => {
  const s = open()
  assert.equal(s.lastTurnAt(s.peek('k')), WRITTEN)
}))

test('a record taken by a turn and put back keeps its age, also after a restart', withOldRow((open) => {
  const s = open()
  const taken = s.take('k')
  s.set('k', taken)
  assert.equal(s.lastTurnAt(s.peek('k')), WRITTEN, 'in the host that put it back')
  s.flush()
  assert.equal(ageAfterRestart(open), WRITTEN, 'and in the next one')
}))

test('a copy stored in place of a record keeps the age of its thread', withOldRow((open) => {
  const s = open()
  s.set('k', { ...s.peek('k'), accountReason: 'quota', accountError: 'limit' })
  assert.equal(s.peek('k').accountReason, 'quota')
  assert.equal(s.lastTurnAt(s.peek('k')), WRITTEN, 'in the host that marked it')
  s.flush()
  assert.equal(ageAfterRestart(open), WRITTEN, 'and in the next one')
}))

test('a copy stored in place of a record a turn had taken keeps the age of its thread', withOldRow((open) => {
  const s = open()
  const taken = s.take('k')
  s.set('k', { ...taken, answeredIds: ['call_1'] })
  assert.equal(s.lastTurnAt(s.peek('k')), WRITTEN, 'in the host that stored it')
  s.flush()
  assert.equal(ageAfterRestart(open), WRITTEN, 'and in the next one')
}))

test('the age is kept through a second put-back in the next host', withOldRow((open) => {
  const s = open()
  s.set('k', s.take('k'))
  s.flush()
  const next = open(1000)
  next.set('k', { ...next.take('k'), answeredIds: ['call_1'] })
  next.flush()
  const last = open(2000)
  assert.equal(last.lastTurnAt(last.peek('k')), WRITTEN)
}))

test('a record of another thread under the same key is not given that age', withOldRow((open) => {
  const s = open()
  s.set('k', { threadId: 'thread-new', replyKey: 'rk2' })
  assert.equal(s.lastTurnAt(s.peek('k')), undefined, 'nothing is known about it in this host')
  s.flush()
  assert.ok(ageAfterRestart(open) >= T, 'and after a restart it is as old as its own row')
}))

test('a record that says when its turn ended keeps its own time', withOldRow((open) => {
  const s = open()
  s.set('k', { ...s.peek('k'), turnAt: T - HOUR })
  assert.equal(s.lastTurnAt(s.peek('k')), T - HOUR)
  s.flush()
  assert.equal(ageAfterRestart(open), T - HOUR)
}))

// One thread is known under several keys (its content position, the session
// id). A turn takes them all, and an interrupted turn stores a copy back under
// each. The first store released the taken records of the whole thread, so the
// second copy found nothing to take its age from.
test('copies stored back under two keys of one thread both keep its age', () => {
  const dir = mkdtempSync(join(tmpdir(), 'age-kept-'))
  const file = join(dir, 'threads.json')
  try {
    writeFileSync(file, JSON.stringify({ entries: {
      a: { threadId: 'thread-old', at: WRITTEN, replyKey: 'rk' },
      b: { threadId: 'thread-old', at: WRITTEN, replyKey: 'rk' },
    } }))
    const store = createSessionStore({ file, now: () => T })
    const a = store.take('a')
    const b = store.take('b')
    store.set('a', { ...a, answeredIds: ['c1'] })
    store.set('b', { ...b, answeredIds: ['c1'] })
    assert.equal(store.lastTurnAt(store.peek('a')), WRITTEN)
    assert.equal(store.lastTurnAt(store.peek('b')), WRITTEN)
    store.flush()
    const next = createSessionStore({ file, now: () => T + 1000 })
    assert.equal(next.lastTurnAt(next.peek('b')), WRITTEN, 'also after a restart')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The same two keys after a real turn: the record of the turn says when it
// ended, and nothing of the old age is left for the thread.
test('after a turn on the thread, a later copy under another key is not given the old age', () => {
  const dir = mkdtempSync(join(tmpdir(), 'age-kept-'))
  const file = join(dir, 'threads.json')
  try {
    writeFileSync(file, JSON.stringify({ entries: {
      a: { threadId: 'thread-old', at: WRITTEN, replyKey: 'rk' },
      b: { threadId: 'thread-old', at: WRITTEN, replyKey: 'rk' },
    } }))
    const store = createSessionStore({ file, now: () => T })
    store.take('a')
    const b = store.take('b')
    store.set('a', { threadId: 'thread-old', replyKey: 'rk2', turnAt: T })
    store.set('c', { ...b, replyKey: 'rk2' })
    assert.equal(store.lastTurnAt(store.peek('a')), T)
    assert.notEqual(store.lastTurnAt(store.peek('c')), WRITTEN, 'the thread is no longer that old')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
