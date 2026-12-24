// The advanced gate writes from the request path: a held lock must not stall
// it, and what it learned still reaches the file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdvancedGate } from '../lib/advanced-gate.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'gate-locked-'))
const until = async (what, ms = 4000) => {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end) assert.fail('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('a held lock does not stall the advanced gate, and what it learned is written later', async () => {
  const d = tmp(); const file = join(d, 'advanced.json')
  try {
    const gate = createAdvancedGate({ file, account: 'a' })
    mkdirSync(`${file}.lock`)
    const from = Date.now()
    assert.equal(gate.refused(), true)
    assert.ok(Date.now() - from < 2000, 'the caller got control back')
    assert.equal(gate.useSmart(true), true)
    rmdirSync(`${file}.lock`)
    await until(() => existsSync(file))
    assert.equal(createAdvancedGate({ file, account: 'a' }).useSmart(true), true)
  } finally { rmSync(d, { recursive: true, force: true }) }
})
