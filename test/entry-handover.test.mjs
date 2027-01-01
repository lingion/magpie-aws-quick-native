// From the plugin entry: a thread whose device went away gets the device back
// within the same request, with every turn it has not seen, and survives an
// outage that outlasts the request.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AwsQuickNativePlugin } from '../index.mjs'
import { createSessionStore } from '../lib/oauth.mjs'
import { createSessionStore as conversations } from '../lib/sessions.mjs'
import { tool, harness, answerTurns } from './helpers/quick-harness.mjs'

// Every timer below is unref'd or short: keep the loop alive until the end.
let alive
test.before(() => { alive = setInterval(() => {}, 1000) })
test.after(() => clearInterval(alive))

const user = (content) => ({ role: 'user', content })
const flat = (t) => String(t).replace(/\s+/g, ' ')

// The harness supplies the fake network; its own bridge stays unused.
// A key of its own each time: the plugin keeps one bridge per account.
let made = 0
async function plugin(options = {}) {
  const key = `acct-${++made}`
  const net = { status: 200, fail: false, turns: [] }
  const h = harness('unused', undefined, { status: () => net.status })
  const Base = globalThis.WebSocket
  globalThis.WebSocket = class extends Base {
    send(data) {
      const before = this.userMessages().length
      super.send(data)
      const m = this.userMessages()[before]
      if (!m) return
      net.turns.push(m)
      setTimeout(() => {
        const done = (type, payload) => this.emit({ type, thread_id: m.thread_id, payload })
        if (net.fail) return done('error', { message: 'upstream exploded' })
        done('thinking_delta', { delta: 'calling load_skill for quickway' })
        done('text_delta', { delta: net.reply ?? `reply ${net.turns.length}` })
        done('message_complete', {})
      }, 5)
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'entry-'))
  createSessionStore({ dir }).set(key, {
    jwt: 'j', ws_host: 'ws.example', tenant_url: 'https://t.example', actor_arn: '', provider: 'social',
    usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
  const logs = []
  const hooks = await AwsQuickNativePlugin({}, { sessionDir: dir, identityKey: key, log: (l) => logs.push(l), ...options })
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
  const ask = async (messages, extra = {}, fault = null) => {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': 's-1' },
      body: JSON.stringify({ model: 'smart', stream: false, tools: [tool('Read')], messages, ...extra }),
    }
    if (fault) Object.defineProperty(init, 'signal', { get: fault })
    const res = await loaded.fetch('https://q.example/v1/chat/completions', init)
    const out = await res.json().catch(() => null)
    return { status: res.status, reply: out?.choices?.[0]?.message }
  }
  const cut = () => { for (const s of h.sockets()) if (s.readyState === 1) s.close() }
  // The device is gone and none can be registered for a moment.
  const outage = (ms = 400) => { cut(); net.status = 500; setTimeout(() => { net.status = 200 }, ms) }
  const close = () => { cut(); h.restore(); rmSync(dir, { recursive: true, force: true }) }
  return { net, ask, cut, outage, close, logs }
}

test('a thread whose device went away goes on with the turns it missed', { timeout: 60_000 }, async () => {
  const p = await plugin()
  try {
    const one = await p.ask([user('first question')])
    const thread = p.net.turns.at(-1).thread_id
    const upTo = [user('first question'), one.reply, user('middle question')]
    const two = await p.ask(upTo, { tool_choice: 'none' })
    assert.equal(two.status, 200)
    assert.notEqual(p.net.turns.at(-1).thread_id, thread, 'the middle turn ran elsewhere')
    p.outage()
    const from = p.net.turns.length
    const three = await p.ask([...upTo, two.reply, user('last question')])
    assert.equal(three.status, 200, p.logs.slice(-5).join(' | '))
    const sent = p.net.turns.slice(from)
    const text = flat(sent.map((m) => m.text).join(' '))
    assert.ok(text.includes('last question'))
    assert.ok(text.includes('middle question'), 'the middle turn is not lost')
    assert.ok(text.includes(flat(two.reply.content)), 'nor is its answer')
  } finally { p.close() }
})

test('a device that comes back within the request gets only the new message, on the same thread', { timeout: 60_000 }, async () => {
  const p = await plugin()
  try {
    const one = await p.ask([user('first question')])
    const thread = p.net.turns.at(-1).thread_id
    p.outage()
    const from = p.net.turns.length
    assert.equal((await p.ask([user('first question'), one.reply, user('second question')])).status, 200)
    const sent = p.net.turns.slice(from)
    assert.deepEqual(sent.map((m) => m.thread_id), [thread], p.logs.slice(-5).join(' | '))
    assert.ok(sent[0].text.includes('second question') && !sent[0].text.includes('first question'))
  } finally { p.close() }
})

test('an outage longer than the wait is answered 503 and leaves the conversation on its thread', { timeout: 60_000 }, async () => {
  const p = await plugin({ deviceWaitMs: 800 })
  try {
    const one = await p.ask([user('first question')])
    const thread = p.net.turns.at(-1).thread_id
    const next = [user('first question'), one.reply, user('second question')]
    p.cut(); p.net.status = 500; p.net.fail = true
    const sent = p.net.turns.length
    assert.equal((await p.ask(next)).status, 503)
    assert.equal(p.net.turns.length, sent, 'no turn without its device went to the model')
    p.net.status = 200; p.net.fail = false
    const from = p.net.turns.length
    assert.equal((await p.ask(next)).status, 200)
    assert.deepEqual(p.net.turns.slice(from).map((m) => m.thread_id), [thread], p.logs.slice(-6).join(' | '))
  } finally { p.close() }
})

test('a request the bridge cannot handle is answered 503, not sent without its device', { timeout: 60_000 }, async () => {
  const p = await plugin()
  try {
    const sent = p.net.turns.length
    // A fault of the plugin's own, on the way into the bridge.
    const res = await p.ask([user('first question')], {}, () => { throw new Error('a fault of its own') })
    assert.equal(res.status, 503, p.logs.slice(-3).join(' | '))
    assert.ok(p.logs.some((l) => l.includes('wrapper fell through')))
    assert.equal(p.net.turns.length, sent)
  } finally { p.close() }
})

test('identical replies do not hide the turn the thread missed', { timeout: 60_000 }, async () => {
  const p = await plugin()
  try {
    p.net.reply = 'Done.'
    const sys = (content) => ({ role: 'system', content })
    const one = await p.ask([sys('A'), user('first question')])
    const upTo = [user('first question'), one.reply, user('middle question')]
    const two = await p.ask([sys('A'), ...upTo], { tool_choice: 'none' })
    p.outage()
    const from = p.net.turns.length
    assert.equal((await p.ask([sys('B'), ...upTo, two.reply, user('last question')])).status, 200)
    assert.match(flat(p.net.turns.slice(from).map((m) => m.text).join(' ')), /middle question.*last question/)
  } finally { p.close() }
})

test('a turn answered by another model on the same thread is not sent again', { timeout: 60_000 }, async () => {
  const p = await plugin()
  try {
    const one = await p.ask([user('first question')])
    const upTo = [user('first question'), one.reply, user('second question')]
    const two = await p.ask(upTo, { model: 'fast' })
    const thread = p.net.turns.at(-1).thread_id
    const from = p.net.turns.length
    assert.equal((await p.ask([...upTo, two.reply, user('third question')])).status, 200)
    const sent = p.net.turns.slice(from)
    assert.deepEqual(sent.map((m) => m.thread_id), [thread])
    assert.ok(sent[0].text.includes('third question') && !sent[0].text.includes('second question'))
  } finally { p.close() }
})

test('a placeholder the client put in an empty reply does not reach the model', { timeout: 60_000 }, async () => {
  const h = harness('account-none', conversations())
  try {
    const req = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [user('begin')] }, { sessionKey: 's-none' })
    const { ws, tid } = await answerTurns(h, { untilText: 'begin' })
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ready' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reply = (await (await req).json()).choices[0].message
    await h.bridge.close()
    const call = { id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }
    const again = h.bridge.handle({
      model: 'smart', stream: false, tools: [tool('Read')],
      messages: [user('begin'), reply, user('go'), { role: 'assistant', content: 'None', tool_calls: [call] }, { role: 'tool', tool_call_id: 'c1', content: 'x' }, user('go on')],
    }, { sessionKey: 's-none' })
    const next = await answerTurns(h, { untilText: 'go on' })
    next.ws.emit({ type: 'text_delta', thread_id: next.tid, payload: { delta: 'done' } })
    next.ws.emit({ type: 'message_complete', thread_id: next.tid, payload: {} })
    assert.equal((await again).status, 200)
    assert.doesNotMatch(next.text, /\bNone\b/)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})
