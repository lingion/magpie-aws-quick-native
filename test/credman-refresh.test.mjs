// The Windows credential path against a stand-in for powershell.exe: the
// credential is shared with the desktop app, which rotates it too.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

const skip = process.platform === 'win32'
const bin = mkdtempSync(join(tmpdir(), 'credman-bin-'))
const file = join(bin, 'cred.json')
const broken = join(bin, 'write-fails')
writeFileSync(join(bin, 'powershell.exe'), `#!${process.execPath}
const fs = require('node:fs')
const script = Buffer.from(process.argv.at(-1), 'base64').toString('utf16le')
if (!script.includes('CredWrite')) process.stdout.write(fs.readFileSync(${JSON.stringify(file)}, 'utf8'))
else if (fs.existsSync(${JSON.stringify(broken)})) process.stdout.write('failed')
else {
  const from = JSON.parse(script.match(/\\$JsonFile = (".*")/)[1])
  const data = JSON.parse(fs.readFileSync(from, 'utf8'))
  fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ target: 'quickwork-social-p', data }))
  process.stdout.write('ok')
}
`)
chmodSync(join(bin, 'powershell.exe'), 0o755)
// The pretended Windows lasts for this file's tests only. `bun test` runs
// every file in one process, so what is not put back here is what every later
// file runs on: a win32 that is not there and a home folder that is a temp
// directory.
const real = {
  platform: Object.getOwnPropertyDescriptor(process, 'platform'),
  env: Object.fromEntries(['HOME', 'USERPROFILE', 'PATH'].map((k) => [k, process.env[k]])),
}
test.before(() => {
  if (skip) return
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  process.env.HOME = bin // no real profiles.json is read
  process.env.USERPROFILE = bin
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`
})
test.after(() => {
  if (skip) return
  if (real.platform) Object.defineProperty(process, 'platform', real.platform)
  else delete process.platform
  for (const [k, v] of Object.entries(real.env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

const { readQuickCredentials } = await import('../lib/wincred.mjs')
const { createCredManBackend } = await import('../lib/credman.mjs')

const nowS = () => Math.floor(Date.now() / 1000)
const put = (rt, left) => writeFileSync(file, JSON.stringify({ target: 'quickwork-social-p', data: { refresh_token: rt, access_token: `at-${rt}`, access_token_expiry: nowS() + left, tenant_url: '', client_id: 'c', client_secret: 's' } }))
const stored = () => JSON.parse(readFileSync(file, 'utf8')).data.refresh_token
const json = (status, body) => new Response(JSON.stringify(body), { status })
function issuer(valid, during) {
  let n = 0
  const o = { calls: [], valid }
  o.fetch = async (url, init) => {
    const { refreshToken } = JSON.parse(init.body)
    o.calls.push(refreshToken)
    await new Promise((r) => { setTimeout(r, 20) })
    if (refreshToken !== o.valid) return json(400, { error: 'invalid_grant' })
    o.valid = `${valid}-${++n}`
    during?.()
    return json(200, { accessToken: `new-${n}`, refreshToken: o.valid, expiresIn: 3600 })
  }
  return o
}
async function backend(iss) {
  await readQuickCredentials({ fresh: true })
  return () => createCredManBackend({ fetchImpl: iss.fetch, lockDir: mkdtempSync(join(tmpdir(), 'credman-lock-')) })
}

test('a credential the desktop app rotated is read again before refreshing', { skip, timeout: 60_000 }, async () => {
  put('rt-old', -10)
  const iss = issuer('rt-app')
  const make = await backend(iss)
  put('rt-app', 3600)
  assert.equal((await make().session()).id_token, 'at-rt-app')
  assert.deepEqual(iss.calls, [])
})

test('two backends refreshing at once spend the token once', { skip, timeout: 60_000 }, async () => {
  put('rt-two', -10)
  const iss = issuer('rt-two')
  await readQuickCredentials({ fresh: true })
  const lockDir = mkdtempSync(join(tmpdir(), 'credman-lock-'))
  const make = () => createCredManBackend({ fetchImpl: iss.fetch, lockDir })
  const got = await Promise.all([make().session(), make().session()])
  assert.deepEqual(iss.calls, ['rt-two'])
  assert.deepEqual(got.map((s) => s.id_token), ['new-1', 'new-1'])
})

test('a credential write that fails keeps the new token and writes it later', { skip, timeout: 60_000 }, async () => {
  put('rt-full', -10)
  const iss = issuer('rt-full')
  await readQuickCredentials({ fresh: true })
  const lockDir = mkdtempSync(join(tmpdir(), 'credman-lock-'))
  const make = () => createCredManBackend({ fetchImpl: iss.fetch, lockDir })
  writeFileSync(broken, '')
  assert.equal((await make().session()).id_token, 'new-1')
  assert.equal(stored(), 'rt-full')
  rmSync(broken)
  assert.equal((await make().session()).id_token, 'new-1')
  assert.deepEqual(iss.calls, ['rt-full'])
  assert.equal(stored(), 'rt-full-1')
})

test('a newer credential written by the desktop app meanwhile is not overwritten', { skip, timeout: 60_000 }, async () => {
  put('rt-race', -10)
  const iss = issuer('rt-race', () => put('rt-theirs', 3600))
  const make = await backend(iss)
  assert.equal((await make().session()).id_token, 'at-rt-theirs')
  assert.equal(stored(), 'rt-theirs')
})

test('the writer script reports a credential write Windows refused', () => {
  const src = readFileSync(new URL('../lib/wincred.mjs', import.meta.url), 'utf8')
  assert.ok(!src.includes('[void][CMW]::Write('), 'no CredWrite result is thrown away')
})
