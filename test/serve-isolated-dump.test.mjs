// The isolated test server: non-ASCII text split between two chunks arrives
// whole, and the request dump holds no credential header. The request has no
// input, so it is refused before any account is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSessionStore } from '../lib/oauth.mjs'

const script = fileURLToPath(new URL('../serve-isolated.mjs', import.meta.url))
const freePort = () => new Promise((resolve) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})

test('the dump keeps the text and leaves the credential headers out', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'aq-serve-'))
  const dumps = path.join(root, 'dumps')
  createSessionStore({ dir: root }).set('oauth:made-up', { refresh_token: 'made-up' })
  const port = await freePort()
  const child = spawn(process.execPath, [script], { env: { ...process.env, QUICK_SESSION_DIR: root, DUMP_DIR: dumps, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'ignore', 'pipe'] })
  t.after(() => { child.kill(); rmSync(root, { recursive: true, force: true }) })
  await new Promise((resolve, reject) => {
    child.stderr.on('data', (d) => { if (String(d).includes('isolated aws-quick proxy')) resolve() })
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)))
  })
  const bytes = Buffer.from(JSON.stringify({ input: [], note: '中文内容' }), 'utf8')
  const cut = bytes.indexOf(Buffer.from('中')) + 1
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/responses', headers: { authorization: 'Bearer SECRET-1', 'x-api-key': 'SECRET-2', cookie: 'SECRET-3', 'x-kept': 'yes' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', reject)
    req.write(bytes.subarray(0, cut))
    setTimeout(() => req.end(bytes.subarray(cut)), 100)
  })
  assert.equal(status, 400)
  const dump = readFileSync(path.join(dumps, readdirSync(dumps)[0]), 'utf8')
  assert.equal(JSON.parse(dump).body.note, '中文内容')
  assert.ok(!dump.includes('SECRET'))
  assert.equal(JSON.parse(dump).meta.headers['x-kept'], 'yes')
})
