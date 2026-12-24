// The opt-in request dumps hold prompts: only their owner reads them, they do
// not grow without end, and a restart does not write over earlier ones.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writeDump } from '../lib/archive.mjs'

const scratch = (t) => {
  const d = mkdtempSync(path.join(tmpdir(), 'aq-dump-'))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

test('a dump and its new directory are readable by the owner only', { skip: process.platform === 'win32' }, (t) => {
  const dir = path.join(scratch(t), 'dumps')
  const file = writeDump(dir, 'body')
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(file, 'utf8'), 'body')
})

test('the oldest dumps go once the total is over the limit, other files stay', (t) => {
  const dir = scratch(t)
  writeFileSync(path.join(dir, 'notes.json'), 'x'.repeat(500))
  const files = [0, 1, 2, 3].map((i) => writeDump(dir, String(i).repeat(100), { maxBytes: 250, now: 1_700_000_000_000 + i }))
  assert.deepEqual(readdirSync(dir).sort(), [...files.slice(2).map((f) => path.basename(f)), 'notes.json'].sort())
})

test('two dumps of the same moment do not overwrite each other', (t) => {
  const dir = scratch(t)
  const a = writeDump(dir, 'a', { now: 1 })
  const b = writeDump(dir, 'b', { now: 1 })
  assert.notEqual(a, b)
  assert.equal(readFileSync(a, 'utf8'), 'a')
})
