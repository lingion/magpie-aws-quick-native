// One store per file in a process: each account's bridge used to hold its own
// copy of the whole file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sharedSessionStore } from '../lib/sessions.mjs'

test('one store per file in a process', () => {
  const d = mkdtempSync(join(tmpdir(), 'store-one-'))
  try {
    const a = sharedSessionStore({ file: join(d, 's.json') })
    assert.equal(sharedSessionStore({ file: join(d, '.', 's.json') }), a)
    assert.notEqual(sharedSessionStore({ file: join(d, 'other.json') }), a)
  } finally { rmSync(d, { recursive: true, force: true }) }
})
