// The size of the thread file. Rows past their TTL are already ignored by every
// reader and go. Rows inside it are all still used (a reload takes every one of
// them), so `max` (200, meant for a store in memory) does not throw them away
// from a file; a much higher ceiling only keeps it from growing without end.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore, SESSION_FILE_CEILING } from '../lib/sessions.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'store-bound-'))
const rows = (file) => Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries)
const seed = (file, n, at) => writeFileSync(file, JSON.stringify({
  entries: Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, { threadId: `t${i}`, at: at(i) }])),
}))

test('rows inside their TTL stay usable after a restart however far past max they are', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const a = createSessionStore({ file, max: 10 })
    for (let i = 0; i < 50; i++) a.set(`k${i}`, { threadId: `t${i}` })
    a.flush()
    assert.equal(createSessionStore({ file, max: 10 }).peek('k0')?.threadId, 't0')
    assert.equal(rows(file).length, 50)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('a file over the ceiling loses its oldest rows at the next write', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const t = 1_000_000
    seed(file, SESSION_FILE_CEILING + 100, (i) => t - i)
    const a = createSessionStore({ file, now: () => t + 1 })
    a.set('new', { threadId: 't-new' }); a.flush()
    const left = rows(file)
    assert.equal(left.length, SESSION_FILE_CEILING)
    assert.ok(left.includes('new') && left.includes('k0'))
    assert.ok(!left.includes(`k${SESSION_FILE_CEILING + 99}`))
    assert.equal(a.size, SESSION_FILE_CEILING)
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('rows past their TTL leave the file at the next write', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    seed(file, 20, () => 1_000)
    const a = createSessionStore({ file, ttlMs: 100, now: () => 5_000 })
    a.set('new', { threadId: 't' }); a.flush()
    assert.deepEqual(rows(file), ['new'])
  } finally { rmSync(d, { recursive: true, force: true }) }
})
