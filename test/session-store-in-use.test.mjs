// A record a turn has taken stays on disk, marked as in use, until the turn
// stores what replaces it. A host restarted in the middle of the turn finds it
// again; while the host that took it is alive, nobody else does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore } from '../lib/sessions.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'store-in-use-'))
const rows = (file) => JSON.parse(readFileSync(file, 'utf8')).entries

// Two hosts in one test: each has its own pid, and `alive` says which run.
const hosts = (file) => {
  const alive = new Set([101, 202])
  const open = (pid) => createSessionStore({ file, pid, isAlive: (p) => alive.has(p) })
  return { alive, open }
}

test('a host that dies mid-turn leaves the record for the next one', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const { alive, open } = hosts(file)
    const a = open(101)
    a.set('content', { threadId: 't-1' }); a.flush()
    assert.equal(a.take('content')?.threadId, 't-1')
    a.set('unrelated', { threadId: 't-9' }); a.flush()
    assert.equal(rows(file).content?.threadId, 't-1', 'on disk for the whole turn')
    const b = open(202)
    assert.equal(b.peek('content'), undefined, 'in use while its host is alive')
    alive.delete(101)
    assert.equal(b.peek('content')?.threadId, 't-1', 'a running host sees it once the taker is gone')
    assert.equal(open(202).peek('content')?.threadId, 't-1', 'and so does a fresh one')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('a record taken before its first write is written while the turn runs', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const a = createSessionStore({ file })
    a.set('content', { threadId: 't-1' })
    a.take('content')
    a.flush()
    assert.equal(rows(file).content?.threadId, 't-1')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('the record that replaces a taken one removes it for good', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const { alive, open } = hosts(file)
    const a = open(101)
    a.set('turn-1', { threadId: 't-1' }); a.flush()
    a.take('turn-1')
    a.set('turn-2', { threadId: 't-1' }); a.flush()
    assert.deepEqual(Object.keys(rows(file)), ['turn-2'])
    alive.delete(101)
    const b = open(202)
    assert.equal(b.peek('turn-1'), undefined, 'the old position must not come back')
    assert.equal(b.peek('turn-2')?.threadId, 't-1')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('a dropped record does not come back when its host is gone', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const { alive, open } = hosts(file)
    const a = open(101)
    a.set('k', { threadId: 't-1' }); a.flush()
    a.take('k'); a.drop('k')
    alive.delete(101)
    assert.equal(open(202).peek('k'), undefined)
    assert.deepEqual(Object.keys(rows(file)), [])
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('a changed record put back is on disk before the others may read the key', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const { open } = hosts(file)
    const a = open(101)
    a.set('k', { threadId: 't-1' }); a.flush()
    const b = open(202)
    a.take('k')
    a.set('k', { threadId: 't-2' })
    assert.equal(b.peek('k')?.threadId, 't-2')
  } finally { rmSync(d, { recursive: true, force: true }) }
})
