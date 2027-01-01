// Every account out of quota, through the plugin's own entry.
//
// Seen in production on 2026-12-31: all accounts had used their monthly
// allowance. The gateway asks each account in turn, on every request, and each
// one opened a websocket, was refused and then looked up its usage: 3 to 4 s
// apiece, minutes for all of them. Clients gave up first and never saw a
// reason. What one path or one host process had learned was unknown to the
// other path and to the next process.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSessionStore as createOAuthStore } from '../lib/oauth.mjs'
import { FakeSocket, installFakes, until } from './helpers/fake-quick-socket.mjs'

const QUOTA_SENTENCE = "You've reached your usage limit. Check your profile for details."
const RESET = Math.floor(Date.now() / 1000) + 6 * 3600 + 30 * 60

const REFUSED_SIGN_IN = '{"Message":"User: anonymous is not authorized to perform: sso-oauth:CreateTokenWithIAM"}'

const usageReply = (out) => new Response(JSON.stringify({
  eventResponse: { invokeAgentResponse: { status: 200, body: {
    session: { used: 1, limit: 100, percent: 1 },
    monthly: { used: out ? 100 : 5, limit: 100, percent: out ? 100 : 5, resets_at: RESET },
  } } },
}), { status: 200, headers: { 'content-type': 'application/json' } })

let round = 0
/** `spent(name)`: whether the account is out of quota right now. */
async function world(names, spent, { probe, refused = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-quota-all-'))
  const n = ++round
  const key = (name) => `quota-all-${n}-${name}@example.test`
  const store = createOAuthStore({ dir })
  for (const name of names) {
    store.set(key(name), {
      jwt: `jwt-${name}`, ws_host: `${name}.example`, tenant_url: 'https://tenant.example', actor_arn: '', provider: 'social',
      usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      // A sign-in that ran out and that the identity service will not renew.
      ...(refused.includes(name) ? { usable_until: 1, tokens: { refresh_token: `rt-${name}` }, client: { client_id: 'c', client_secret: 's', idc_region: 'us-east-1' } } : {}),
    })
  }
  const probes = []
  const fetchImpl = async (url, init) => {
    if (/\/token$/.test(String(url))) return new Response(REFUSED_SIGN_IN, { status: 403 })
    if (!String(url).includes('/qbs-event')) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    const name = String(new Headers(init.headers).get('authorization')).replace('Bearer jwt-', '')
    // The usage query alone; a device registration goes through.
    if (JSON.parse(init.body).eventType !== 'invokeAgent') return new Response('{}', { status: 200 })
    probes.push(name)
    return probe ? probe(name) : usageReply(spent(name))
  }
  const restore = installFakes(fetchImpl)
  const answered = new Map()
  const pump = setInterval(() => {
    for (const ws of FakeSocket.all) {
      const turns = ws.userMessages()
      for (let i = answered.get(ws) ?? 0; i < turns.length; i++) {
        answered.set(ws, i + 1)
        ws.say(turns[i].thread_id, spent(new URL(String(ws.url)).host.split('.')[0]) ? QUOTA_SENTENCE : 'served')
      }
    }
  }, 1)
  let entry = await import('../index.mjs')
  const logs = []
  const ask = async (name, { text = false, signal } = {}) => {
    const hooks = await entry.AwsQuickNativePlugin({ directory: dir }, { sessionDir: dir, identityKey: key(name), log: (l) => logs.push(l), fetchImpl })
    const made = await hooks.auth.loader(async () => ({ type: 'api', key: key(name), metadata: { mode: 'oauth' } }))
    const res = await made.fetch('https://quick.aws.com/magpie-aws-quick/v1/chat/completions', {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'smart', stream: false,
        ...(text ? { tool_choice: 'none' } : {}),
        tools: [{ type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object', properties: {} } } }],
        messages: [{ role: 'system', content: 'You are a test client.' }, { role: 'user', content: 'hello' }],
      }),
    })
    return { status: res.status, body: await res.text(), retryAfter: Number(res.headers.get('retry-after')) }
  }
  return {
    dir, key, ask, probes, logs,
    asked: (name) => FakeSocket.all.filter((ws) => new URL(String(ws.url)).host === `${name}.example`).length,
    restart: async () => { entry = await import(`../index.mjs?restart=${n}-${Math.random()}`) },
    end: () => { clearInterval(pump); restore(); rmSync(dir, { recursive: true, force: true }) },
  }
}

const refusedUntilReset = (r) => {
  assert.equal(r.status, 429, r.body)
  assert.match(r.body, /resets in 6h (29|30)m \(monthly allowance\)/)
  assert.ok(r.retryAfter > 6 * 3600 && r.retryAfter <= 6.6 * 3600, String(r.retryAfter))
}

test('once two accounts were refused, the others answer from their usage and open no websocket', { timeout: 30_000 }, async () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f']
  const w = await world(names, () => true)
  try {
    for (const name of names) refusedUntilReset(await w.ask(name))
    assert.deepEqual(names.map(w.asked), [1, 1, 0, 0, 0, 0], w.logs.join('\n'))
    // The next request costs no account anything at all.
    const before = w.probes.length
    for (const name of names) refusedUntilReset(await w.ask(name))
    assert.deepEqual(names.map(w.asked), [1, 1, 0, 0, 0, 0])
    assert.equal(w.probes.length, before)
  } finally { w.end() }
})

test('an account that still has quota serves although the others are out', { timeout: 30_000 }, async () => {
  const names = ['a', 'b', 'c', 'good']
  const w = await world(names, (name) => name !== 'good')
  try {
    for (const name of ['a', 'b', 'c']) assert.equal((await w.ask(name)).status, 429)
    const r = await w.ask('good')
    assert.equal(r.status, 200, r.body)
    assert.match(r.body, /served/)
  } finally { w.end() }
})

test('a new host process knows the windows of the last one', { timeout: 30_000 }, async () => {
  const w = await world(['a', 'b', 'c'], () => true)
  try {
    for (const name of ['a', 'b', 'c']) await w.ask(name)
    const file = path.join(w.dir, 'quota-windows.json')
    await until(() => existsSync(file) && Object.keys(JSON.parse(readFileSync(file, 'utf8')).accounts).length === 3, 'the windows on disk')
    await w.restart()
    const before = ['a', 'b', 'c'].map(w.asked)
    for (const name of ['a', 'b', 'c']) refusedUntilReset(await w.ask(name))
    assert.deepEqual(['a', 'b', 'c'].map(w.asked), before)
    // The file names no account.
    const saved = readFileSync(file, 'utf8')
    for (const secret of ['quota-all-', 'example.test', 'jwt-', 'tenant']) assert.ok(!saved.includes(secret), secret)
  } finally { w.end() }
})

test('what the native path learned holds on the text path, and the other way round', { timeout: 30_000 }, async () => {
  const w = await world(['a', 'b'], () => true)
  try {
    await w.ask('a')
    refusedUntilReset(await w.ask('a', { text: true }))
    assert.equal(w.asked('a'), 1)
    assert.equal((await w.ask('b', { text: true })).status, 429)
    refusedUntilReset(await w.ask('b'))
    assert.equal(w.asked('b'), 1)
  } finally { w.end() }
})

test('usage that cannot be read rests no account that was not refused itself', { timeout: 30_000 }, async () => {
  const w = await world(['a', 'b', 'good'], (name) => name !== 'good', { probe: async () => new Response('{}', { status: 500 }) })
  try {
    for (const name of ['a', 'b']) assert.equal((await w.ask(name)).status, 429)
    assert.equal((await w.ask('good')).status, 200)
  } finally { w.end() }
})

test('an account switched off in the host is left alone', { timeout: 30_000 }, async () => {
  const names = ['a', 'b', 'c', 'off']
  const w = await world(names, () => true)
  try {
    writeFileSync(path.join(w.dir, 'plugin-auth.json'), JSON.stringify(Object.fromEntries(names.map((n, i) => [i ? `aws-quick#${i + 1}` : 'aws-quick', { type: 'api', key: w.key(n) }]))))
    writeFileSync(path.join(w.dir, 'logins.json'), JSON.stringify([{ agent: 'plugin:aws-quick', home: 'aws-quick#4', on: false }]))
    for (const name of ['a', 'b', 'c']) refusedUntilReset(await w.ask(name))
    assert.ok(w.probes.includes('c'))
    assert.ok(!w.probes.includes('off'))
  } finally { w.end() }
})

test('the log says how many accounts are out, still have quota, and could not be read', { timeout: 30_000 }, async () => {
  const names = ['a', 'b', 'c', 'good', 'unread']
  const w = await world(names, (name) => name !== 'good', {
    probe: (name) => name === 'unread' ? new Response('{}', { status: 500 }) : usageReply(name !== 'good'),
  })
  try {
    for (const name of ['a', 'b']) assert.equal((await w.ask(name)).status, 429)
    const summary = () => w.logs.filter((l) => /looked up/.test(l))
    for (let i = 0; i < 200 && !summary().length; i++) await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(summary(), ['[quota] looked up 3 more accounts: 1 out of quota, 1 with quota left, 1 could not be read'])
  } finally { w.end() }
})

// The gateway shows the client the answer of the account it asked last. On
// 2027-01-01 that was a refused sign-in, behind 85 accounts that were out until
// the morning: the client read "HTTP 403" and nothing about the wait.
const pad = (n) => String(n).padStart(2, '0')
const clock = (seconds) => { const d = new Date(seconds * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` }
const saidIn = (r) => JSON.parse(r.body).error

for (const text of [false, true]) {
  test(`a refused sign-in also says when the used-up accounts are back (${text ? 'text' : 'native'} path)`, { timeout: 30_000 }, async () => {
    const w = await world(['a', 'b', 'c', 'locked'], () => true, { refused: ['locked'] })
    try {
      for (const name of ['a', 'b', 'c']) refusedUntilReset(await w.ask(name))
      const r = await w.ask('locked', { text })
      assert.equal(r.status, 403, r.body)
      const { message } = saidIn(r)
      // Ahead of the vendor's long text, which clients cut off.
      const said = message.match(/^3 other accounts are used up; the first is back at about (\d{4}-\d\d-\d\d \d\d:\d\d)\. This account: /)
      assert.ok(said, message)
      assert.ok([RESET - 60, RESET, RESET + 60].map(clock).includes(said[1]), `${said[1]} is not about ${clock(RESET)}`)
      assert.match(message, /CreateTokenWithIAM/)
      // The gateway sorts a failure by its words: with any of these a refused
      // sign-in would be put down as an account that is back by itself.
      assert.doesNotMatch(message, /quota|usage.?limit|limit.?reached|limit.{0,24}resets|allowance|balance|credit|billing|rate.?limit|try again|resets? in|额度|用量|套餐|上限/i)
    } finally { w.end() }
  })
}

// An account whose usage could not be read rests for a quarter of an hour. That
// is when it is asked again, not when the vendor gives it quota.
test('a refused sign-in names the time the vendor gave, not when an unread account is asked again', { timeout: 30_000 }, async () => {
  const w = await world(['unread', 'a', 'b', 'locked'], () => true, {
    refused: ['locked'],
    probe: (name) => name === 'unread' ? new Response('{}', { status: 500 }) : usageReply(true),
  })
  try {
    assert.equal((await w.ask('unread')).status, 429)
    assert.match(saidIn(await w.ask('locked')).message, /^HTTP 403/)
    for (const name of ['a', 'b']) refusedUntilReset(await w.ask(name))
    const { message } = saidIn(await w.ask('locked'))
    const said = message.match(/^3 other accounts are used up; the first is back at about (\d{4}-\d\d-\d\d \d\d:\d\d)\. /)
    assert.ok(said, message)
    assert.ok([RESET - 60, RESET, RESET + 60].map(clock).includes(said[1]), `${said[1]} is not about ${clock(RESET)}`)
  } finally { w.end() }
})

test('a refused sign-in says nothing of the others while one of them has quota left, or none is known to be out', { timeout: 30_000 }, async () => {
  const w = await world(['a', 'b', 'good', 'locked'], (name) => name !== 'good', { refused: ['locked'] })
  try {
    assert.match(saidIn(await w.ask('locked')).message, /^HTTP 403/)
    for (const name of ['a', 'b']) refusedUntilReset(await w.ask(name))
    assert.equal((await w.ask('good')).status, 200)
    for (let i = 0; i < 200 && !w.logs.some((l) => /looked up/.test(l)); i++) await new Promise((r) => setTimeout(r, 10))
    assert.match(saidIn(await w.ask('locked')).message, /^HTTP 403/)
  } finally { w.end() }
})
