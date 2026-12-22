// credManDeviceId's fallback path (no profile device_id found) read-modifies
// a shared JSON file with no lock of its own. Two processes racing it at
// once — the exact old-host/new-host overlap a plugin update leaves running
// (see lib/slot-lease.mjs) — each read the file before either wrote, each
// minted their own randomUUID, and the loser's id never reached disk: the
// next time either process restarts, it may read back an id neither of them
// used to register with Quick last time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const credmanUrl = fileURLToPath(new URL('../lib/credman.mjs', import.meta.url))

function resolver(dir, home, tag) {
  const code = `
    import { credManDeviceId } from ${JSON.stringify(credmanUrl)}
    const [dir, home, tag] = process.argv.slice(1)
    const resolve = credManDeviceId({ dir, home })
    const id = await resolve({ _credTarget: 'quickwork-social-test' })
    process.stdout.write(id)
  `
  return new Promise((resolve, reject) => {
    const out = []
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, dir, home, tag], { stdio: ['ignore', 'pipe', 'inherit'] })
    p.stdout.on('data', (d) => out.push(d))
    p.on('exit', (c) => (c === 0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(`resolver ${tag} exited ${c}`))))
  })
}

test('five processes racing the same missing profile device id converge on one id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'credman-device-race-'))
  // No .quickwork under this home, so profileDeviceId always falls through
  // to the file-backed fallback — every process races the same lock.
  const home = mkdtempSync(join(tmpdir(), 'credman-device-home-'))
  const ids = await Promise.all([0, 1, 2, 3, 4].map((i) => resolver(dir, home, String(i))))
  assert.equal(new Set(ids).size, 1, `every process got the same id (got ${JSON.stringify(ids)})`)
  const db = JSON.parse(readFileSync(join(dir, 'credman-devices.json'), 'utf8'))
  assert.equal(Object.keys(db).length, 1, 'one key on disk, not a lost write under the other')
  assert.equal(Object.values(db)[0], ids[0], 'the id on disk is the one every process actually got')
})

test('a found profile device id skips the file entirely', async () => {
  const { credManDeviceId } = await import('../lib/credman.mjs')
  const { mkdtempSync: mkdtemp, mkdirSync, writeFileSync } = await import('node:fs')
  const dir = mkdtemp(join(tmpdir(), 'credman-device-unused-'))
  const home = mkdtemp(join(tmpdir(), 'credman-device-home2-'))
  mkdirSync(join(home, '.quickwork', 'profiles', 'p1'), { recursive: true })
  writeFileSync(join(home, '.quickwork', 'profiles.json'), JSON.stringify({ entries: [{ id: 'p1', data_path: join('profiles', 'p1') }] }))
  writeFileSync(join(home, '.quickwork', 'profiles', 'p1', 'device_id'), 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\n')
  const resolve = credManDeviceId({ dir, home })
  const id = await resolve({ _credTarget: 'quickwork-social-p1' })
  assert.equal(id, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
})
