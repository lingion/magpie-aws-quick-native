// The hand-over between two accounts through the real entry: the gateway loads
// one account only, and the conversation's thread belongs to the other, whose
// bridge does not exist yet (the state right after a restart).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AwsQuickNativePlugin } from '../index.mjs'
import { createSessionStore, sessionRecord, sessionKeyScope, accountFingerprint } from '../lib/sessions.mjs'
import { createSessionStore as createOAuthStore } from '../lib/oauth.mjs'

const tick = () => new Promise((r) => setTimeout(r, 1))
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}

function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => {
    const n = Buffer.from(name)
    const v = Buffer.from(value)
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7, v.length >> 8, v.length & 255]), v])
  }
  const headers = Buffer.concat([header(':event-type', 'rawOutputEvent'), header(':message-type', 'event')])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}

class FakeSocket {
  static open = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.frames = []
    FakeSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}


// One request through the plugin's own entry, sent to `asked`, for a thread of
// `holder`. `host` writes the files the host keeps about its accounts.
async function send({ host, holderSession = {}, options = {}, dropHolder = false, fetchImpl, unreadable = false, loadHolder = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'awsq-entry-peer-'))
  const n = ++send.n
  const [asked, holder] = [`peer-entry-asked-${n}`, `peer-entry-holder-${n}`]
  const accounts = createOAuthStore({ dir })
  for (const [key, ws, extra] of [[asked, 'asked.example', {}], [holder, 'holder.example', holderSession]]) {
    if (key === holder && dropHolder) continue
    accounts.set(key, {
      jwt: 'test-jwt', ws_host: ws, tenant_url: 'https://tenant.example', actor_arn: '', provider: 'social',
      usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', ...extra,
    })
  }
  const work = path.join(dir, 'host', 'plugin-work')
  mkdirSync(work, { recursive: true })
  host?.(path.join(dir, 'host'), { asked, holder })
  const file = path.join(dir, 'native-threads.json')
  const recordKey = `sess:${sessionKeyScope()}:conv-1`
  createSessionStore({ file }).set(recordKey, sessionRecord({
    threadId: '11111111-2222-3333-4444-555555555555', account: accountFingerprint(`aws-quick-native|${holder}`), replyKey: '', replyText: 'first answer', callIds: [],
  }))
  await until(() => createSessionStore({ file }).has(recordKey), 'the record on disk')
  const logs = []
  // The sign-in list is unreadable for the look-up of the holding account only:
  // a directory stands where the file was from the line logged just before it
  // (the last one of the asked account's own attempt) to the next one. That
  // holds under Node and Bun, and when run as root.
  const signIns = path.join(dir, 'oauth-sessions.json')
  let hidden = false
  let failedReads = 0
  const log = (l) => {
    logs.push(l)
    if (hidden) {
      rmdirSync(signIns)
      renameSync(`${signIns}.aside`, signIns)
      hidden = false
    } else if (unreadable && !failedReads && l.includes('[native] continuation:')) {
      renameSync(signIns, `${signIns}.aside`)
      mkdirSync(signIns)
      hidden = true
      failedReads++
    }
  }
  const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket }
  FakeSocket.open = []
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  try {
    const hooks = await AwsQuickNativePlugin({ directory: work }, { sessionDir: dir, identityKey: asked, log, fetchImpl, ...options })
    const made = await hooks.auth.loader(async () => ({ type: 'api', key: asked, metadata: { mode: 'oauth' } }))
    const load = async (key) => (await AwsQuickNativePlugin({ directory: work }, { sessionDir: dir, identityKey: key, log })).auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
    if (loadHolder) await load(holder)
    const pending = made.fetch('https://quick.aws.com/magpie-aws-quick/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'conv-1' },
      body: JSON.stringify({
        model: 'smart', stream: false,
        tools: [{ type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object', properties: {} } } }],
        messages: [
          { role: 'system', content: 'You are a test client.' },
          { role: 'user', content: 'first' }, { role: 'assistant', content: 'first answer' }, { role: 'user', content: 'go on' },
        ],
      }),
    })
    let done = false
    const pump = (async () => {
      while (!done) {
        for (const ws of FakeSocket.open) {
          const turns = ws.userMessages()
          for (let i = ws.answered ?? 0; i < turns.length; i++) {
            ws.answered = i + 1
            ws.emit({ type: 'thinking_delta', thread_id: turns[i].thread_id, payload: { delta: 'calling load_skill for quickway' } })
            ws.emit({ type: 'text_delta', thread_id: turns[i].thread_id, payload: { delta: 'done' } })
            ws.emit({ type: 'message_complete', thread_id: turns[i].thread_id, payload: {} })
          }
        }
        await tick()
      }
    })()
    const res = await pending.finally(() => { done = true })
    await pump
    return { status: res.status, failedReads, body: await res.json(), logs: logs.join('\n'), used: [...new Set(FakeSocket.open.map((ws) => new URL(String(ws.url)).host))] }
  } finally {
    Object.assign(globalThis, real)
    rmSync(dir, { recursive: true, force: true })
  }
}
send.n = 0

// What the host keeps: its sign-ins by entry id, and which are switched on.
const listed = ({ removed, off } = {}) => (dir, { asked, holder }) => {
  writeFileSync(path.join(dir, 'plugin-auth.json'), JSON.stringify({
    'aws-quick': { type: 'api', key: asked },
    ...(removed ? {} : { 'aws-quick#2': { type: 'api', key: holder } }),
  }))
  writeFileSync(path.join(dir, 'logins.json'), JSON.stringify([
    { agent: 'plugin:aws-quick', home: 'aws-quick', on: true },
    { agent: 'plugin:other', home: 'aws-quick#2', on: false },
    ...(removed ? [] : [{ agent: 'plugin:aws-quick', home: 'aws-quick#2', on: !off }]),
  ]))
}

for (const [name, host] of [['with no list from the host', undefined], ['listed and switched on in the host', listed()]]) {
  test(`through index.mjs, a request for a thread of an account not loaded yet runs on that account, ${name}`, { timeout: 30_000 }, async () => {
    const r = await send({ host })
    assert.equal(r.status, 200, r.logs)
    assert.ok(String(r.body.id).startsWith('chatcmpl-native'), r.logs)
    assert.deepEqual(r.used, ['holder.example'])
    assert.match(r.logs, /passing the request to account .*session binding "quota"/)
    assert.equal(r.logs.split('\n').filter((l) => /session binding/.test(l)).length, 1, 'one line per hand-over')
  })
}

for (const [name, how] of [['removed', { removed: true }], ['switched off', { off: true }]]) {
  test(`an account the user has ${name} in the host is never used through another one`, { timeout: 30_000 }, async () => {
    const r = await send({ host: listed(how) })
    assert.equal(r.status, 200, r.logs)
    assert.deepEqual(r.used, ['asked.example'], r.logs)
  })
}

test('a holder whose sign-in was revoked leaves the conversation to the asked account', { timeout: 30_000 }, async () => {
  const r = await send({
    holderSession: { usable_until: 1, tokens: { refresh_token: 'spent', client_id: 'c', client_secret: 's' }, region: 'us-east-1' },
    // Only the identity service refuses; a device can be registered.
    fetchImpl: async (url) => (/\/token$/.test(String(url)) ? new Response('{"error":"invalid_grant"}', { status: 400 }) : new Response('{}', { status: 200 })),
  })
  assert.equal(r.status, 200, `${JSON.stringify(r.body)}\n${r.logs}`)
  assert.deepEqual(r.used, ['asked.example'], r.logs)
})

test('the sessionBinding option reaches the bridge', { timeout: 30_000 }, async () => {
  const r = await send({ dropHolder: true, options: { sessionBinding: 'never' } })
  assert.equal(r.status, 429, r.logs)
  assert.match(r.body.error.message, /session binding "never"/)
})

for (const loaded of [false, true]) {
  test(`a sign-in list that cannot be read for a moment does not count as signed out (holder ${loaded ? 'loaded' : 'not loaded'})`, { timeout: 60_000 }, async () => {
    const r = await send({ unreadable: true, loadHolder: loaded })
    assert.equal(r.failedReads, 1, r.logs)
    assert.equal(r.status, loaded ? 200 : 429, r.logs)
    assert.deepEqual(r.used, loaded ? ['holder.example'] : [])
  })
}
