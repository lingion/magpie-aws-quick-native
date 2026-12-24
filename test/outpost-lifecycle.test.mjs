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
  const from = Date.now()
  for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(10) }
  throw new Error(`timed out after ${Date.now() - from} ms waiting for ${what}`)
}
// Bun runs every test file in one process: a stub another file left on
// globalThis.fetch would answer the health check in place of the fake agent.
const realFetch = globalThis.Bun?.fetch ?? globalThis.fetch
let outerFetch
test.beforeEach(() => { outerFetch = globalThis.fetch; globalThis.fetch = realFetch })
test.afterEach(() => { globalThis.fetch = outerFetch })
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
    // a failure below stops the manager, which rejects these; unhandled, the
    // rejection would be reported against whichever test runs next
    first.catch(() => {})
    await until(agent.probed, 'the first health check')
    let ready = false
    const second = manager.ensure().then((o) => { ready = true; return o })
    const direct = manager.get().ensure().then(() => ready)
    second.catch(() => {})
    direct.catch(() => {})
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

test('an outpost that never becomes healthy is stopped, and the next request starts a new one', { skip, timeout: 30_000 }, async () => {
  const agent = fakeAgent()
  const outpost = new Outpost({ agentPath: agent.agentPath })
  // the health wait itself runs 90 s; fail it at once
  outpost._waitHealthy = async () => {
    await until(agent.probed, 'the agent to be up')
    first = outpost.child
    throw new Error('health timeout')
  }
  let first
  // probed by hand: the stubbed wait does not call the agent itself
  const probe = setInterval(() => { if (outpost.base) fetch(`${outpost.base}/health`).catch(() => {}) }, 20)
  try {
    const starting = outpost.ensure()
    await assert.rejects(starting, /health timeout/)
    assert.equal(outpost.running, false, 'the broken child was kept')
    await until(() => !alive(first.pid), 'the broken child to exit')
    await assert.rejects(outpost.ensure(), /health timeout/, 'the broken outpost was handed out as ready')
  } finally {
    clearInterval(probe)
    first?.kill()
    await outpost.stop()
    agent.remove()
  }
})

test('an outpost that exits early says how it ended and what it last printed', { skip, timeout: 30_000 }, async () => {
  const agent = fakeAgent()
  writeFileSync(agent.agentPath, `#!/usr/bin/env node
let token = ''
process.stdin.on('data', (d) => { token += d })
process.stdin.on('end', () => {
  process.stderr.write('booting with ' + token.trim() + ' and ' + process.env.AWSQ_TEST_SECRET + '\\n')
  process.stderr.write('ImportError: no module named quick\\n', () => process.exit(3))
})
`)
  const outpost = new Outpost({ agentPath: agent.agentPath, instanceToken: 'tok-123', env: { AWSQ_TEST_SECRET: 'hunter2-value' } })
  try {
    await assert.rejects(outpost.ensure(), (e) => {
      assert.equal(e.kind, 'spawn')
      assert.match(e.message, /^outpost 进程提前退出/)
      assert.match(e.message, /code=3 signal=null/)
      assert.match(e.message, /ImportError: no module named quick/)
      assert.doesNotMatch(e.message, /tok-123|hunter2/)
      return true
    })
  } finally {
    await outpost.stop()
    agent.remove()
  }
})

// A plugin host unloads a plugin by ending its process, with no hook.
test('the outpost is ended with the process that started it', { skip, timeout: 4_500 }, async () => {
  const agent = fakeAgent()
  agent.open()
  const outpost = new Outpost({ agentPath: agent.agentPath })
  try {
    const before = process.listeners('exit')
    await outpost.ensure()
    const { pid } = outpost.child
    const added = process.listeners('exit').filter((f) => !before.includes(f))
    assert.equal(added.length, 1)
    added[0]() // what process.exit() runs
    await until(() => !alive(pid), 'the child to exit')
    await until(() => !outpost.child, 'the exit event')
    assert.ok(!process.listeners('exit').includes(added[0]), 'the handler was left behind')
  } finally {
    await outpost.stop()
    agent.remove()
  }
})
