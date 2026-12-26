// What the text path does is written down even when the host gives no log
// function. Hosts pass options as plain JSON, so `log` is usually absent; the
// bridge already falls back to stderr, which the host pipes into its log. The
// text path got the host's options as they came and wrote nothing at all: of
// the compaction requests it served, not one outcome reached the log.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AwsQuickNativePlugin } from '../index.mjs'
import { createSessionStore } from '../lib/oauth.mjs'
import { summaryTurn } from '../lib/compaction.mjs'
import { tool, harness } from './helpers/quick-harness.mjs'

let alive
test.before(() => { alive = setInterval(() => {}, 1000) })
test.after(() => clearInterval(alive))

const COMPACT = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:\n- Current progress and key decisions made\n- Important context, constraints, or user preferences\n- What remains to be done (clear next steps)\n- Any critical data, examples, or references needed to continue'
const SUMMARY = `## Progress\n- Task: restore the button colour in the dark theme\n${'- a detail of the work done so far\n'.repeat(12)}## Next\n- Run the button tests`
const work = () => [
  { role: 'system', content: 'You are Codex, a coding agent running in the Codex CLI.' },
  { role: 'user', content: 'the dark theme lost the button colour' },
  { role: 'assistant', content: 'ButtonTheme is edited, the tests are still to run' },
  { role: 'user', content: COMPACT },
]

let made = 0
// The plugin as a host loads it, serving one compaction request.
async function compactThrough(options) {
  const key = `log-acct-${++made}`
  const h = harness('unused', undefined, { status: () => 200 })
  const Base = globalThis.WebSocket
  globalThis.WebSocket = class extends Base {
    send(data) {
      const before = this.userMessages().length
      super.send(data)
      const m = this.userMessages()[before]
      if (!m) return
      setTimeout(() => {
        this.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: SUMMARY } })
        this.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }, 5)
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'textlog-'))
  createSessionStore({ dir }).set(key, {
    jwt: 'j', ws_host: 'ws.example', tenant_url: 'https://t.example', actor_arn: '', provider: 'social',
    usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
  const stderr = []
  const error = console.error
  console.error = (...a) => stderr.push(a.join(' '))
  try {
    const hooks = await AwsQuickNativePlugin({}, { sessionDir: dir, identityKey: key, ...options })
    const loaded = await hooks.auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
    const res = await loaded.fetch('https://q.example/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': `s-${made}` },
      body: JSON.stringify({ model: 'smart', stream: false, tools: [tool('exec_command')], messages: work() }),
    })
    const out = await res.json().catch(() => null)
    return { status: res.status, text: out?.choices?.[0]?.message?.content ?? '', stderr }
  } finally {
    console.error = error
    for (const s of h.sockets()) if (s.readyState === 1) s.close()
    h.restore()
    rmSync(dir, { recursive: true, force: true })
  }
}

const OUTCOME = /\[quick\] compaction summary/

test('without a log function from the host, the text path writes to stderr', { timeout: 60_000 }, async () => {
  const r = await compactThrough({})
  assert.equal(r.status, 200)
  assert.ok(r.stderr.some((l) => OUTCOME.test(l)), `the outcome of the compaction request is in stderr:\n${r.stderr.join('\n')}`)
})

test('the same holds where the native path is switched off', { timeout: 60_000 }, async () => {
  const r = await compactThrough({ nativeTools: false })
  assert.equal(r.status, 200)
  assert.ok(r.stderr.some((l) => OUTCOME.test(l)), `the outcome of the compaction request is in stderr:\n${r.stderr.join('\n')}`)
})

test("a host's own log function gets the lines, and stderr does not", { timeout: 60_000 }, async () => {
  const logs = []
  const r = await compactThrough({ log: (l) => logs.push(l) })
  assert.equal(r.status, 200)
  assert.ok(logs.some((l) => OUTCOME.test(l)), logs.join('\n'))
  assert.ok(!r.stderr.some((l) => OUTCOME.test(l)))
})

// How long a compaction request took could not be told from the log: two of
// them held a client for minutes and left no trace.
const drain = async (it) => { for await (const _ of it) { /* run it to the end */ } }

test('the outcome of a compaction request says how long it took', async () => {
  const logs = []
  await drain(summaryTurn({ body: { messages: work() }, log: (l) => logs.push(l), turn: async function* () { yield { type: 'text', text: SUMMARY }; yield { type: 'done' } } }))
  assert.match(logs.join('\n'), /\[quick\] compaction summary: \d+ chars on attempt 1, after \d+(\.\d)? s/)
})

test('a compaction request that fails upstream is written down before the error goes on', async () => {
  const logs = []
  const failing = summaryTurn({ body: { messages: work() }, log: (l) => logs.push(l), turn: async function* () { throw Object.assign(new Error('socket closed'), { kind: 'network' }) } })
  await assert.rejects(drain(failing), /socket closed/)
  assert.match(logs.join('\n'), /\[quick\] compaction summary failed on attempt 1, after \d+(\.\d)? s: socket closed/)
})
