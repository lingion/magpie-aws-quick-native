// The files 0.2.6 wrote: the thread records and the claim journal beside them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore } from '../lib/sessions.mjs'

const T = 1_700_000_000_000
const full = {
  threadId: 'thread-full', account: 'abcdef123456', deviceId: 'device-1', deviceName: 'QuickWay ABCDEF', bindKey: 's:one',
  nameSig: 'Bash\nRead', sig: 'sig-1', sid: 'sid-1', at: T - 1000, replyKey: 'rk', replyText: 'rt', tailKey: 'tk', openKey: 'ok',
  toolNames: ['Bash', 'Read'], toolless: false, sysKey: 'sys', callIds: ['call_1'], answeredIds: ['call_0'], specTurns: 2,
  argErrors: ['bad'], notedClips: ['tools'], instrHash: 'ih', instrName: 'instructions.md', accountReason: 'quota', accountError: 'limit',
}

test('records and claims written by 0.2.6 load without loss', () => {
  const d = mkdtempSync(join(tmpdir(), 'store-026-')); const file = join(d, 's.json')
  try {
    writeFileSync(file, JSON.stringify({ entries: {
      'sess:scope:sid-1': full,
      minimal: { threadId: 'thread-min', at: T - 2000 },
      held: { threadId: 'thread-held', at: T - 3000 },
    } }))
    // 0.2.6: a list of claimed keys and when each was claimed, no owner.
    writeFileSync(`${file}.claims`, JSON.stringify({ claims: ['held', 'taken'], at: { held: T - 500, taken: T - 500 } }))
    const s = createSessionStore({ file, now: () => T })
    const { at, ...record } = full
    assert.deepEqual(s.peek('sess:scope:sid-1'), record)
    assert.equal(s.peek('minimal')?.threadId, 'thread-min')
    assert.equal(s.peek('held'), undefined, 'its claim still hides it')
    s.set('new', { threadId: 'thread-new' }); s.take('new'); s.set('new', { threadId: 'thread-new' }); s.flush()
    const after = JSON.parse(readFileSync(file, 'utf8')).entries
    assert.deepEqual(after['sess:scope:sid-1'], full)
    assert.deepEqual(after.minimal, { threadId: 'thread-min', at: T - 2000 })
    const journal = JSON.parse(readFileSync(`${file}.claims`, 'utf8'))
    assert.deepEqual(journal.claims.sort(), ['held', 'taken'])
    assert.equal(journal.at.taken, T - 500)
  } finally { rmSync(d, { recursive: true, force: true }) }
})
