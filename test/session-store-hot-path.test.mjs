// The store runs on the host's event loop: a lock somebody else holds never
// stalls the caller, and nothing is rewritten when there is nothing new.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmdirSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore } from '../lib/sessions.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'store-hot-'))
const until = async (what, ms = 4000) => {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end) assert.fail('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('a held lock does not stall the store, and the write follows', async () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const s = createSessionStore({ file })
    mkdirSync(`${file}.lock`)
    const from = Date.now()
    s.set('k', { threadId: 't' }); s.flush()
    // The old wait was 4 s; the lock is stale only after 5 s.
    assert.ok(Date.now() - from < 2000, 'the caller got control back')
    assert.equal(existsSync(file), false)
    rmdirSync(`${file}.lock`)
    await until(() => existsSync(file))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.k.threadId, 't')
  } finally { rmSync(d, { recursive: true, force: true }) }
})

test('taking a record and flushing with nothing new leave the file alone', () => {
  const d = tmp(); const file = join(d, 's.json')
  try {
    const s = createSessionStore({ file })
    s.set('k', { threadId: 't' }); s.flush()
    const before = statSync(file)
    s.take('k'); s.flush(); s.peek('k')
    const after = statSync(file)
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs])
  } finally { rmSync(d, { recursive: true, force: true }) }
})
