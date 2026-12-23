// An account that does not serve advanced stays known across host restarts:
// asking again walked into the conversation's old advanced thread and cost a
// minute and a half per restart (live 2026-12-23).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore } from '../lib/oauth.mjs'
import { ADVANCED_RETRY_MS, FAULT_MS, createAdvancedGate } from '../lib/advanced-gate.mjs'
import { harness, tool } from './helpers/quick-harness.mjs'

let alive
test.before(() => { alive = setInterval(() => {}, 1000) })
test.after(() => clearInterval(alive))

const HOUR = 60 * 60_000
const user = (content) => ({ role: 'user', content })
const refusals = (dir) => join(dir, 'advanced-refused.json')

// One installation: `start()` is a host process (its own module instance, so
// nothing it learned in memory reaches the next one) on one session directory.
let hosts = 0
function installation({ refuses = () => true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'advanced-'))
  const net = { turns: [], refuses, smartFails: () => false, delay: 5 }
  const h = harness('unused', undefined)
  const Base = globalThis.WebSocket
  globalThis.WebSocket = class extends Base {
    send(data) {
      const before = this.userMessages().length
      super.send(data)
      const m = this.userMessages()[before]
      if (!m) return
      net.turns.push(m)
      setTimeout(() => {
        const say = (type, payload) => this.emit({ type, thread_id: m.thread_id, payload })
        if (m.agent_mode === 'advanced' ? net.refuses() : net.smartFails()) return say('error', { message: 'Something went wrong — please try again.' })
        say('thinking_delta', { delta: 'calling load_skill for quickway' })
        if (net.thinksThenFails?.(m)) return say('error', { message: 'Something went wrong — please try again.' })
        say('text_delta', { delta: `reply ${net.turns.length}` })
        say('message_complete', {})
      }, m.agent_mode === 'advanced' ? net.delay : net.smartDelay ?? 5)
    }
  }
  async function start(key = 'acct-1') {
    // The host before this one writes its session records 200 ms after a turn.
    await new Promise((r) => setTimeout(r, 300))
    const store = createSessionStore({ dir })
    if (!store.get(key)) store.set(key, {
      jwt: 'j', ws_host: 'ws.example', tenant_url: 'https://t.example', actor_arn: '', provider: 'social',
      usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    })
    const { AwsQuickNativePlugin } = await import(`../index.mjs?host=${++hosts}`)
    const hooks = await AwsQuickNativePlugin({}, { sessionDir: dir, identityKey: key, headerWaitMs: 100, log: () => {} })
    const loaded = await hooks.auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
    return async (messages, { tools = [tool('Read')], sid = 's-1', stream = false } = {}) => {
      const from = net.turns.length
      const res = await loaded.fetch('https://q.example/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-session': sid },
        body: JSON.stringify({ model: 'advanced', stream, ...(tools ? { tools } : {}), messages }),
      })
      const text = await res.text()
      let out = null
      try { out = JSON.parse(text) } catch { /* a stream */ }
      const sent = net.turns.slice(from)
      return { status: res.status, text, reply: out?.choices?.[0]?.message, modes: sent.map((m) => m.agent_mode), threads: sent.map((m) => m.thread_id) }
    }
  }
  const age = (ms) => {
    const db = JSON.parse(readFileSync(refusals(dir), 'utf8'))
    for (const k of Object.keys(db.refused)) db.refused[k] -= ms
    writeFileSync(refusals(dir), JSON.stringify(db))
  }
  const close = () => {
    for (const s of h.sockets()) if (s.readyState === 1) s.close()
    h.restore()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, net, start, age, close }
}

test('after a restart the conversation goes on as smart on its own thread at once', { timeout: 60_000 }, async () => {
  const q = installation()
  try {
    const one = await (await q.start())([user('first question')])
    assert.equal(one.status, 200)
    assert.equal(one.modes[0], 'advanced', 'the first request ever asks for advanced')
    const ask = await q.start()
    const two = await ask([user('first question'), one.reply, user('second question')])
    assert.equal(two.status, 200)
    assert.deepEqual(two.modes, ['smart'], 'no turn is spent on advanced')
    assert.deepEqual(two.threads, [one.threads.at(-1)], 'and the thread is the one that answered')
  } finally { q.close() }
})

test('both paths of an account read the same conclusion, other accounts do not', { timeout: 60_000 }, async () => {
  const q = installation()
  try {
    await (await q.start())([user('native question')])
    const plain = await (await q.start())([user('text question')], { tools: null, sid: 's-2' })
    assert.equal(plain.status, 200)
    assert.ok(plain.modes.length && plain.modes.every((m) => m === 'smart'), plain.modes.join())
    const other = await (await q.start('acct-2'))([user('other account')], { sid: 's-3' })
    assert.equal(other.modes[0], 'advanced')
  } finally { q.close() }
})

test('a refusal on the text path is kept for the native path', { timeout: 60_000 }, async () => {
  const q = installation()
  try {
    const plain = await (await q.start())([user('text question')], { tools: null })
    assert.equal(plain.status, 200)
    assert.equal(plain.modes[0], 'advanced')
    const native = await (await q.start())([user('native question')], { sid: 's-2' })
    assert.ok(native.modes.every((m) => m === 'smart'), native.modes.join())
  } finally { q.close() }
})

test('an old conclusion is checked by a new conversation, never by a running one', { timeout: 60_000 }, async () => {
  const q = installation()
  try {
    const ask = await q.start()
    const one = await ask([user('first question')])
    q.age(ADVANCED_RETRY_MS + 1000)
    const next = [user('first question'), one.reply, user('second question')]
    assert.deepEqual((await ask(next)).modes, ['smart'], 'the running conversation is not disturbed')
    assert.equal((await ask([user('new conversation')], { sid: 's-2' })).modes[0], 'advanced')
    assert.ok((await ask([user('another one')], { sid: 's-3' })).modes.every((m) => m === 'smart'), 'the refusal counts afresh')
    // The plan was upgraded meanwhile.
    q.age(ADVANCED_RETRY_MS + 1000)
    q.net.refuses = () => false
    const up = await ask([user('after the upgrade')], { sid: 's-4' })
    assert.ok(up.modes.every((m) => m === 'advanced'))
    const on = await (await q.start())([user('after the upgrade'), up.reply, user('go on')], { sid: 's-4' })
    assert.deepEqual(on.modes, ['advanced'], 'and it stays on advanced after a restart')
  } finally { q.close() }
})

test('text path: an old conclusion, a success, and a stream that only fails later', { timeout: 60_000 }, async () => {
  const q = installation()
  const plain = { tools: null }
  try {
    const ask = await q.start()
    const one = await ask([user('first question')], plain)
    const next = [user('first question'), one.reply, user('second question')]
    q.age(ADVANCED_RETRY_MS + 1000)
    // The refusal arrives after the 200 went out: it proves nothing.
    q.net.delay = 400
    const late = await ask([user('late refusal')], { ...plain, sid: 's-2', stream: true })
    assert.equal(late.status, 200)
    assert.match(late.text, /Something went wrong/)
    assert.deepEqual((await ask(next, plain)).modes, ['smart'], 'the conclusion is still there')
    q.net.refuses = () => false
    q.net.delay = 5
    assert.deepEqual((await ask([user('upgraded')], { ...plain, sid: 's-3', stream: true })).modes, ['advanced'])
    assert.equal((await ask(next, plain)).modes[0], 'advanced', 'a real answer clears it')
  } finally { q.close() }
})

test('text path: nothing is kept when smart fails as well', { timeout: 60_000 }, async () => {
  const q = installation()
  try {
    const ask = await q.start()
    q.net.smartFails = () => true
    q.net.smartDelay = 400
    const both = await ask([user('outage')], { tools: null, stream: true })
    assert.ok(both.modes.includes('smart'))
    assert.match(both.text, /Something went wrong/)
    q.net.refuses = () => false
    assert.equal((await ask([user('after the outage')], { tools: null, sid: 's-2' })).modes[0], 'advanced')
  } finally { q.close() }
})

test('one fault does not take advanced away from an account that serves it', { timeout: 60_000 }, async () => {
  let fault = false
  const q = installation({ refuses: () => fault })
  try {
    const ask = await q.start()
    const one = await ask([user('first question')])
    assert.ok(one.modes.every((m) => m === 'advanced'))
    fault = true
    const hit = await ask([user('unlucky')], { sid: 's-2' })
    assert.equal(hit.status, 200)
    assert.equal(hit.modes.at(-1), 'smart', 'that request is still answered')
    fault = false
    const on = await (await q.start())([user('first question'), one.reply, user('go on')])
    assert.deepEqual(on.modes, ['advanced'])
  } finally { q.close() }
})

test('the gate: an account that served advanced loses it only to refusals that last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'))
  let t = 1_800_000_000_000
  try {
    for (const file of [join(dir, 'g.json'), undefined]) {
      const shared = createAdvancedGate({ file, account: 'a', now: () => t })
      const gate = () => (file ? createAdvancedGate({ file, account: 'a', now: () => t }) : shared)
      gate().served()
      gate().refused()
      gate().refused() // several conversations hit by the same fault
      assert.equal(gate().useSmart(true), false)
      t += FAULT_MS
      gate().served()
      gate().refused()
      assert.equal(gate().useSmart(true), false, 'a success in between starts over')
      t += FAULT_MS
      gate().refused()
      assert.equal(gate().useSmart(false), true, 'the plan really lost advanced')
      // Accounts do not disturb each other's rows.
      if (file) {
        const b = createAdvancedGate({ file, account: 'b', now: () => t })
        b.refused()
        b.served()
        assert.equal(gate().useSmart(false), true)
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the gate: validity, clock, broken file, no file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'))
  const file = join(dir, 'g.json')
  let t = 1_800_000_000_000
  const gate = (over) => createAdvancedGate({ file, account: 'a', now: () => t, ...over })
  try {
    assert.equal(gate().useSmart(true), false)
    gate().refused()
    assert.equal(gate().useSmart(false), true)
    assert.equal(gate({ account: 'b' }).useSmart(true), false)
    assert.ok(!readFileSync(file, 'utf8').includes('"a"'), 'the account key itself is not written')
    t -= HOUR // the clock was set back
    assert.equal(gate().useSmart(false), false, 'a time in the future is no reason to stay on smart')
    t += HOUR + ADVANCED_RETRY_MS
    assert.equal(gate().useSmart(false), false)
    assert.equal(gate().useSmart(true), true)
    gate().served()
    assert.equal(gate().useSmart(true), false)
    for (const bad of ['', '[]', '{"refused":[1]}', '{"refused":{"x":"y"}}', 'null']) {
      writeFileSync(file, bad)
      assert.equal(gate().useSmart(true), false)
      gate().refused()
      assert.equal(gate().useSmart(false), true)
    }
    const blocked = createAdvancedGate({ file: join(file, 'not-a-dir', 'g.json'), now: () => t })
    blocked.refused()
    assert.equal(blocked.useSmart(false), true, 'unsaved, it still holds in this process')
    const memory = createAdvancedGate({ now: () => t })
    memory.refused()
    assert.equal(memory.useSmart(false), true)
    memory.served()
    assert.equal(memory.useSmart(true), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('reasoning alone is no advanced answer', { timeout: 60_000 }, async () => {
  const q = installation({ refuses: () => false })
  try {
    const ask = await q.start()
    const one = await ask([user('first question')])
    assert.equal(one.modes[0], 'advanced')
    // An old refusal is on record; the next advanced turn, and
    // the continuation the bridge sends after it, think and then fail.
    const db = JSON.parse(readFileSync(refusals(q.dir), 'utf8'))
    const [key, at] = Object.entries(db.served)[0]
    writeFileSync(refusals(q.dir), JSON.stringify({ refused: { [key]: at - ADVANCED_RETRY_MS - 1000 } }))
    q.net.thinksThenFails = (m) => !String(m.text).includes('skill_name')
    await ask([user('hard one')], { sid: 's-2', stream: true })
    assert.ok(JSON.parse(readFileSync(refusals(q.dir), 'utf8')).refused[key], 'the record is still there')
  } finally { q.close() }
})
