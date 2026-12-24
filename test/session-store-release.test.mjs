/**
 * A key one instance takes and stores again has to come back for every other
 * instance on the same file (two accounts' bridges, or two hosts during an
 * update), not only for the one that took it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore } from '../lib/sessions.mjs'

const files = () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-release-'))
  return { file: join(dir, 's.json'), journalFile: join(dir, 's.json.claims') }
}
const open = (f, o = {}) => createSessionStore({ file: f.file, journalFile: f.journalFile, ...o })

test('a key put back by the instance that took it is visible to the others again', () => {
  const f = files()
  const a = open(f)
  a.set('k', { threadId: 't-1' }); a.flush()
  const b = open(f)
  const c = open(f)
  assert.equal(b.peek('k')?.threadId, 't-1')
  const e = a.take('k')
  assert.equal(b.peek('k'), undefined, 'hidden while it is taken')
  assert.equal(c.peek('k'), undefined)
  a.set('k', e)
  assert.equal(b.peek('k')?.threadId, 't-1')
  assert.equal(c.peek('k')?.threadId, 't-1')
  assert.equal(open(f).peek('k')?.threadId, 't-1')
})

test('the newer record another instance stored is what the first taker reads', () => {
  const f = files()
  const a = open(f)
  a.set('k', { threadId: 't-1' }); a.flush()
  const b = open(f)
  a.take('k')
  b.set('k', { threadId: 't-2' })
  assert.equal(a.peek('k')?.threadId, 't-2')
  // A later claim of the first instance does not bring its old one back.
  a.set('other', { threadId: 't-9' }); a.take('other')
  assert.equal(b.peek('k')?.threadId, 't-2')
  assert.equal(open(f).peek('k')?.threadId, 't-2')
})

test('a write by an instance that has not seen the release keeps the row', () => {
  const f = files()
  const a = open(f)
  a.set('k', { threadId: 't-1' }); a.flush()
  const b = open(f)
  const e = a.take('k')
  assert.equal(b.peek('k'), undefined)
  a.set('k', { ...e, threadId: 't-2' })
  b.flush()
  assert.equal(open(f).peek('k')?.threadId, 't-2')
})

test('a claim still held stays hidden, and an unreadable journal lifts nothing', () => {
  const f = files()
  const a = open(f)
  a.set('k', { threadId: 't-1' }); a.flush()
  const b = open(f)
  a.take('k')
  assert.equal(b.peek('k'), undefined)
  b.set('x', { threadId: 't-x' }); b.take('x')
  assert.deepEqual(JSON.parse(readFileSync(f.journalFile, 'utf8')).claims.sort(), ['k', 'x'])
  writeFileSync(f.journalFile, '{broken')
  assert.equal(a.peek('k'), undefined)
  assert.equal(b.peek('k'), undefined)
})

test('an expired claim leaves the journal', () => {
  const f = files()
  let t = 1_000
  const a = open(f, { ttlMs: 100, now: () => t })
  a.set('k', { threadId: 't-1' }); a.take('k')
  t += 500
  a.set('x', { threadId: 't-x' }); a.take('x')
  assert.deepEqual(JSON.parse(readFileSync(f.journalFile, 'utf8')).claims, ['x'])
})

test('a write takes in the rows others stored since the last read', () => {
  const f = files()
  const a = open(f); const b = open(f)
  a.set('k', { threadId: 'old' }); a.flush(); b.peek('k')
  a.set('l', { threadId: 't-1' })
  b.set('new', { threadId: 't-2' }); b.flush()
  a.flush()
  assert.equal(a.peek('new')?.threadId, 't-2')
})

test('a key given back while another instance claims a different one stays readable', () => {
  const f = files()
  const a = open(f); const b = open(f)
  a.set('k', { threadId: 't-1' }); a.set('l', { threadId: 't-2' }); a.flush()
  b.peek('k')
  const e = a.take('k'); b.peek('k')
  a.set('k', e)
  b.drop('l')
  assert.equal(b.peek('k')?.threadId, 't-1')
})

test('a claim ends with the TTL when the process that made it is gone', () => {
  const f = files(); let t = 1e12; const now = () => t
  const a = open(f, { now })
  a.set('old', { threadId: 't-1' }); a.take('old')
  t += 15 * 36e5
  const b = open(f, { now })
  b.set('mid', { threadId: 't-2' }); b.take('mid')
  const claims = () => JSON.parse(readFileSync(f.journalFile, 'utf8')).claims
  assert.deepEqual(claims().sort(), ['mid', 'old'], 'a claim within the TTL is carried on')
  t += 10 * 36e5
  const c = open(f, { now })
  c.set('z', { threadId: 't-3' }); c.take('z')
  assert.deepEqual(claims().sort(), ['mid', 'z'])
})

test('a full store drops the oldest rows, not the ones in use', () => {
  const f = files()
  const real = Date.now
  let t = real()
  Date.now = () => t
  try {
    const old = open(f, { max: 1000 })
    for (let i = 0; i < 300; i++) old.set(`old-${i}`, { threadId: `o-${i}` })
    old.flush()
    t += 60_000
    const s = open(f, { max: 200 })
    s.set('live', { threadId: 't-live' }); s.flush()
    // Another instance writes its rows again, which puts them after `live`.
    old.set('old-0', { threadId: 'o-0' }); old.flush()
    t += 1000
    for (let i = 0; i < 150; i++) { s.set(`new-${i}`, { threadId: `n-${i}` }); if (i % 20 === 0) s.flush() }
    assert.equal(s.peek('live')?.threadId, 't-live')
  } finally { Date.now = real }
})

// A clock that does not move: on a fast machine two stores of one key fall in
// the same millisecond (first seen on Linux runners).
const frozen = { now: () => 1_800_000_000_000 }

test('within one millisecond, the record another instance stores after the take is the one read', () => {
  const f = files()
  const a = open(f, frozen)
  a.set('k', { threadId: 't-1' }); a.flush()
  const b = open(f, frozen)
  a.take('k')
  b.set('k', { threadId: 't-2' })
  assert.equal(a.peek('k')?.threadId, 't-2')
  assert.equal(open(f, frozen).peek('k')?.threadId, 't-2')
})

test('within one millisecond, a changed record put back replaces the one taken', () => {
  const f = files()
  const a = open(f, frozen)
  a.set('k', { threadId: 't-1' }); a.flush()
  const b = open(f, frozen)
  const e = a.take('k')
  a.set('k', { ...e, threadId: 't-2' })
  assert.equal(b.peek('k')?.threadId, 't-2')
  b.flush()
  assert.equal(open(f, frozen).peek('k')?.threadId, 't-2')
})

test('within one millisecond, a key stored again and again keeps the last record', () => {
  const f = files()
  const a = open(f, frozen)
  const b = open(f, frozen)
  for (const n of [1, 2, 3, 4]) {
    const s = n % 2 ? a : b
    s.set('k', { threadId: `t-${n}` }); s.flush()
  }
  assert.equal(a.peek('k')?.threadId, 't-4')
  assert.equal(b.peek('k')?.threadId, 't-4')
  assert.equal(open(f, frozen).peek('k')?.threadId, 't-4')
})

// A record stored twice in one millisecond is dated a millisecond ahead of the
// clock. Dropping it has to cover that copy too.
const threads = (f) => readFileSync(f.file, 'utf8').match(/t-\d/g)

test('within one millisecond, a record stored twice and then dropped leaves the file', () => {
  const f = files()
  const a = open(f, frozen)
  a.set('k', { threadId: 't-1' }); a.set('k', { threadId: 't-2' }); a.flush()
  a.drop('k')
  a.flush()
  assert.equal(threads(f), null)
  assert.equal(open(f, frozen).peek('k'), undefined)
})

test('within one millisecond, a record stored twice and then cleared leaves the file', () => {
  const f = files()
  const a = open(f, frozen)
  a.set('k', { threadId: 't-1' }); a.set('k', { threadId: 't-2' }); a.flush()
  a.clear()
  assert.equal(threads(f), null)
})

test('within one millisecond, a key another instance stores after the drop is kept', () => {
  const f = files()
  const a = open(f, frozen)
  a.set('k', { threadId: 't-1' }); a.flush()
  a.drop('k')
  a.set('other', { threadId: 'x' })
  const b = open(f, frozen)
  b.set('k', { threadId: 't-2' }); b.flush()
  a.flush()
  assert.equal(open(f, frozen).peek('k')?.threadId, 't-2')
  assert.equal(a.peek('k')?.threadId, 't-2')
})
