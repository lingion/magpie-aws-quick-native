/**
 * A conversation handed to a new Quick thread goes there as one work log: what
 * the user asked, what the model said, what its tools returned, then the next
 * step. Only the user's own messages used to travel, so an answer such as "3"
 * reached a thread that did not know the question, and a request with calls
 * already made started from nothing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge, workLog } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { byteLen, escapedBytes, frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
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
  texts() { return this.userMessages().map((p) => String(p?.text ?? '')) }
  results() { return this.frames.filter((f) => f.type === 'tool_result').map((f) => f.payload) }
}

function harness() {
  FakeSocket.open = []
  const calls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => { calls.push({ url, body: init?.body ? JSON.parse(init.body) : null }); return { status: 200 } }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  return { bridge, logs, restore, calls }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const user = (content) => ({ role: 'user', content })
const said = (content, tool_calls) => ({ role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) })
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const result = (id, content) => ({ role: 'tool', tool_call_id: id, content })

test('an answer to a question travels with the question', () => {
  const text = workLog([user('修课程颜色'), said('先修哪一个？\n1. 透明主题\n2. 空预览\n3. 两个都修'), user('3')])
  assert.ok(text.indexOf('修课程颜色') < text.indexOf('3. 两个都修'))
  assert.match(text, /<\/log>\n\nMy new message:\n3$/)
})

test('calls and results after the last request are in the log, and the work goes on from there', () => {
  const text = workLog([
    user('旧请求'), said('做完了'), user('修 mod13'),
    said('', [call('c1', 'Read', { file_path: '/p/mod13.mjs' })]), result('c1', 'export const timeout = 1781'),
  ])
  const at = ['旧请求', '做完了', 'user: 修 mod13', 'mod13.mjs', 'timeout = 1781', '</log>'].map((s) => text.indexOf(s))
  assert.ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1])), JSON.stringify(at))
  assert.match(text, /Continue from the end of the log\.$/)
  assert.ok(!text.includes('My new message'))
})

test('a history too long for the frame keeps its opening and one unbroken run of the newest messages', () => {
  const convo = [user('OPENING TASK')]
  for (let i = 0; i < 60; i++) convo.push(said(`reply-${i} ${'x'.repeat(900)}`), user(`request-${i} ${'y'.repeat(900)}`))
  const text = workLog(convo, { maxBytes: 20_000 })
  assert.ok(byteLen(text) <= 20_000)
  assert.ok(text.includes('OPENING TASK'))
  assert.match(text, /\[\d+ message\(s\) left out here\]/)
  assert.equal(text.match(/left out here/g).length, 1)
  const kept = [...text.matchAll(/reply-(\d+) /g)].map((m) => Number(m[1]))
  assert.ok(kept.length > 3)
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 60 - kept.length + i))
  assert.match(text, /My new message:\nrequest-59 /)
})

test('the newest tool result is kept when it alone is larger than the frame', () => {
  const text = workLog([user('读日志'), said('', [call('c1', 'Read', { file_path: '/p/a.log' })]), result('c1', `FIRST ${'z'.repeat(200_000)} LAST`)], { maxBytes: 30_000 })
  assert.ok(byteLen(text) <= 30_000)
  for (const s of ['读日志', 'a.log', 'FIRST', 'LAST']) assert.ok(text.includes(s), s)
})

test('text that grows when escaped still fits', () => {
  const convo = [user('go')]
  for (let i = 0; i < 40; i++) convo.push(said(`${i} ${'"\\\n'.repeat(500)}`), user(`next ${i}`))
  const text = workLog(convo, { maxBytes: 24_000, measure: escapedBytes })
  assert.ok(escapedBytes(text) <= 24_000, String(escapedBytes(text)))
  assert.ok(text.endsWith('next 39'))
})

test('a first message is sent as it is', () => {
  assert.equal(workLog([user('你好')]), '你好')
})

test('a new thread gets the whole conversation in one message after the priming turn', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const noisy = 'a "quoted\\path"\n'.repeat(400)
    const messages = [{ role: 'system', content: `CLIENT RULES ${'r'.repeat(40_000)}` }, user('OPENING TASK')]
    for (let i = 0; i < 30; i++) {
      messages.push(said('', [call(`c${i}`, 'Read', { file_path: `/p/${i}.txt` })]), result(`c${i}`, `out-${i} ${noisy}`), said(`reply-${i}`), user(`request-${i}`))
    }
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages }, { sessionKey: 'sess-log' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const sent = await until(() => ws.userMessages()[1], 'the request')
    for (const s of ['OPENING TASK', 'out-29', 'reply-28', 'My new message:\nrequest-29']) assert.ok(sent.text.includes(s), s)
    assert.ok(sent.custom_prompt.includes('CLIENT RULES'), 'the client instructions are still there')
    assert.match(sent.custom_prompt, /device/i)
    assert.ok(frameBytes(tid, sent) <= UPSTREAM_TEXT_LIMIT)
    assert.ok(!h.logs?.some((l) => l.includes('turn text clipped')))
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await (await pending).json()).choices[0].message.content, 'done')
    assert.equal(ws.userMessages().length, 2, 'nothing else was written to the thread')
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('a history that fits is handed over uncut', () => {
  const long = Array.from({ length: 900 }, (_, i) => `line ${i}`).join('\n')
  const text = workLog([user(`TASK ${long}`), said('', [call('c1', 'Read', { file_path: '/a' })]), result('c1', long), said(`REPORT ${long}`), user('next')], { maxBytes: 45_000, measure: escapedBytes })
  assert.equal(text.split(long).length - 1, 3)
  assert.ok(escapedBytes(text) <= 45_000)
})

test('several unanswered results share the room and all of them are there', () => {
  const calls = Array.from({ length: 6 }, (_, i) => call(`c${i}`, 'Read', { file_path: `/p/${i}` }))
  const text = workLog([user('compare them'), said('', calls), ...calls.map((c, i) => result(c.id, `HEAD-${i} ${'"q"\n'.repeat(5000)} TAIL-${i}`))], { maxBytes: 30_000, measure: escapedBytes })
  assert.ok(escapedBytes(text) <= 30_000)
  assert.ok(escapedBytes(text) > 25_000)
  for (let i = 0; i < 6; i++) for (const s of [`HEAD-${i}`, `TAIL-${i}`]) assert.ok(text.includes(s), s)
})

// Seeds 1 to 399, in bands: all of them in one test run past Bun's 5 seconds per test.
const pieces = ['plain words ', '"\\\n\t', '中文，', '😀']
for (let first = 1; first < 400; first += 10) {
  const last = Math.min(first + 9, 399)
  test(`every size and shape of history stays inside its limit (seeds ${first}-${last})`, () => {
    for (let seed = first; seed <= last; seed++) {
      let n = seed
      const rnd = (m) => { n = (n * 48271) % 2147483647; return n % m }
      const body = () => pieces[rnd(4)].repeat(rnd(rnd(3) ? 200 : 6000))
      const convo = [user(body())]
      for (let i = rnd(30); i > 0; i--) {
        if (rnd(3)) { const c = call(`c${i}`, 'Read', { p: body().slice(0, 300) }); convo.push(said(body(), [c]), result(c.id, body())) } else convo.push(said(body()), user(body()))
      }
      if (rnd(2)) {
        const calls = Array.from({ length: 1 + rnd(rnd(4) ? 5 : 80) }, (_, i) => call(`z${i}`, 'Read', {}))
        convo.push(said('', calls), ...calls.map((c) => result(c.id, body())))
      }
      const maxBytes = 8192 + rnd(40_000)
      const size = escapedBytes(workLog(convo, { maxBytes, measure: escapedBytes }))
      assert.ok(size <= maxBytes, `seed ${seed}: ${size} > ${maxBytes}`)
    }
  })
}

test('the client instruction file is not squeezed out by the log', { timeout: 60_000 }, async () => {
  const h = harness()
  try {
    const rules = Array.from({ length: 640 }, (_, i) => `- rule ${i}: keep "names" short here`).join('\n')
    const opening = `<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# claudeMd\nContents of /p/CLAUDE.md (project instructions, checked into the codebase):\n\n${rules}\n</system-reminder>`
    const messages = [{ role: 'system', content: `You are a coding agent. ${'base '.repeat(4000)}` }, { role: 'user', content: [{ type: 'text', text: opening }, { type: 'text', text: 'OPENING TASK' }] }]
    for (let i = 0; i < 40; i++) messages.push(said(`reply-${i} ${'x'.repeat(1500)}`), user(`request-${i}`))
    const pending = h.bridge.handle({ model: 'smart', stream: false, tools: Array.from({ length: 60 }, (_, i) => tool(`Tool${i}`)), messages }, { sessionKey: 'sess-rules' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    const tid = (await until(() => ws.userMessages()[0], 'the priming turn')).thread_id
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const sent = await until(() => ws.userMessages()[1], 'the request')
    const kept = sent.custom_prompt.match(/- rule \d+:/g).length
    assert.equal(kept, 640)
    assert.ok(sent.text.includes('request-39'))
    assert.ok(sent.text.includes('reply-39'))
    assert.ok(frameBytes(tid, sent) <= UPSTREAM_TEXT_LIMIT)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await pending
  } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

test('megabytes of results are cut without measuring all of them closely', { timeout: 60_000 }, () => {
  const calls = Array.from({ length: 50 }, (_, i) => call(`c${i}`, 'Read', {}))
  let measured = 0
  const measure = (s) => { measured += String(s).length; return escapedBytes(s) }
  const text = workLog([user('go'), said('', calls), ...calls.map((c) => result(c.id, 'x'.repeat(1_000_000)))], { maxBytes: 50_000, measure })
  assert.ok(escapedBytes(text) <= 50_000)
  assert.ok(measured < 40_000_000, String(measured))
})
