// The local outpost is a child process: requests must wait until it answers,
// a broken one must not be kept, and none may outlive the plugin's process.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Outpost, createOutpostManager } from '../lib/outpost.mjs'

const skip = process.platform === 'win32' && 'the fake agent is a script'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what) {
  for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(10) }
  throw new Error(`timed out waiting for ${what}`)
}
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

// An agent that reports unhealthy until the file `gate` exists.
function fakeAgent() {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-outpost-test-'))
  const agentPath = path.join(dir, 'agent.mjs')
  const gate = path.join(dir, 'healthy')
  writeFileSync(agentPath, `#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
const port = +process.argv[process.argv.indexOf('--port') + 1]
http.createServer((q, r) => {
  if (q.url === '/health') fs.writeFileSync(${JSON.stringify(path.join(dir, 'probed'))}, '')
  r.statusCode = fs.existsSync(${JSON.stringify(gate)}) ? 200 : 503
  r.end('{}')
}).listen(port, '127.0.0.1')
setTimeout(() => process.exit(0), 60_000)
`)
  chmodSync(agentPath, 0o755)
  return { dir, agentPath, probed: () => existsSync(path.join(dir, 'probed')), open: () => writeFileSync(gate, ''), remove: () => rmSync(dir, { recursive: true, force: true }) }
}

test('a second request during start-up waits for the outpost to answer', { skip, timeout: 30_000 }, async () => {
  const agent = fakeAgent()
  const manager = createOutpostManager({ agentPath: agent.agentPath })
  try {
    const first = manager.ensure()
    await until(agent.probed, 'the first health check')
    let ready = false
    const second = manager.ensure().then((o) => { ready = true; return o })
    const direct = manager.get().ensure().then(() => ready)
    await sleep(100)
    assert.equal(ready, false, 'handed out before it was healthy')
    agent.open()
    assert.equal(await first, await second)
    await direct
  } finally {
    await manager.stop()
    agent.remove()
  }
})
