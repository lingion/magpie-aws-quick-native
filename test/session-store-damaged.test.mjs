// A damaged thread file is kept beside the new one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore } from '../lib/sessions.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'store-damaged-'))
for (const [name, content] of [['an empty', ''], ['a corrupt', '{"entries":{"k":']]) {
  test(`${name} store file is kept under a dated name before a new one is written`, () => {
    const d = tmp(); const file = join(d, 's.json')
    try {
      writeFileSync(file, content)
      const s = createSessionStore({ file, now: () => Date.UTC(2026, 0, 2, 3, 4, 5) })
      s.set('k', { threadId: 't' }); s.flush()
      const kept = readdirSync(d).filter((f) => f.startsWith('s.json.damaged-2026-01-02'))
      assert.equal(kept.length, 1)
      assert.equal(readFileSync(join(d, kept[0]), 'utf8'), content)
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.k.threadId, 't')
    } finally { rmSync(d, { recursive: true, force: true }) }
  })
}
