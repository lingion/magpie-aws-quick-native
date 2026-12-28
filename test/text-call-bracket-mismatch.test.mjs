// Text-channel calls whose JSON bracket nesting broke must never reach the
// client as plain text: when only the envelope's closing punctuation is
// wrong (and every call's own parameter object is intact) the parser repairs
// it into a real call; when a parameter itself is broken, the whole object is
// reported dropped so the handler sends a placeholder call and a retry note
// instead of leaking raw JSON as prose.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHonestJsonParser } from '../lib/tools.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'

function run(answer, size) {
  const parser = createHonestJsonParser({ isKnownTool: () => true })
  let text = ''
  const calls = []
  for (let i = 0; i < answer.length; i += size) {
    const r = parser.push(answer.slice(i, i + size))
    text += r.text
    calls.push(...r.calls)
  }
  const end = parser.end()
  return { text: text + end.text, calls: [...calls, ...end.calls.filter((c) => !calls.includes(c))], dropped: end.dropped, droppedName: end.droppedName }
}

function check(answer, calls, text) {
  for (const size of [1, 7, 10000]) {
    const got = run(answer, size)
    assert.equal(got.calls.length, calls, `${JSON.stringify(answer)} in chunks of ${size}`)
    if (text !== undefined) assert.equal(got.text, text, `${JSON.stringify(answer)} in chunks of ${size}`)
  }
}

// The call object's own closing brace is missing and the envelope's closing
// punctuation came out as a stray, reordered "]}" at the end — but the
// "input" parameter object is itself intact.
const BROKEN = '{"status": "need_tool", "calls": [{"name": "exec_command", "input": {"cmd": "git log --oneline -15", "workdir": "/w/x", "justification": "j"}]}]}'
const WANT_ARGS = { cmd: 'git log --oneline -15', workdir: '/w/x', justification: 'j' }

const SHAPES = {
  'a closed ```json fence': `\`\`\`json\n${BROKEN}\n\`\`\``,
  'the whole reply as a bare object': BROKEN,
  'prose, a blank line, then a closed fence': `I will check the history.\n\n\`\`\`json\n${BROKEN}\n\`\`\``,
  'prose, a newline, then an unfenced object': `I will check the history.\n${BROKEN}`,
}

for (const [where, answer] of Object.entries(SHAPES)) {
  test(`a call after ${where} is repaired into one exec_command call`, () => {
    for (const size of [1, 7, 10000]) {
      const got = run(answer, size)
      assert.equal(got.calls.length, 1, `${where} / chunks of ${size}`)
      assert.equal(got.calls[0].name, 'exec_command', where)
      assert.deepEqual(got.calls[0].arguments, WANT_ARGS, where)
      assert.equal(got.dropped, undefined, where)
      assert.ok(!/exec_command|"calls"/.test(got.text), `${where}: no JSON leaked into the text: ${JSON.stringify(got.text)}`)
    }
  })
}

test('streamed one character at a time gives the same repaired call as a single push', () => {
  const whole = run(BROKEN, 10000)
  const streamed = run(BROKEN, 1)
  assert.equal(streamed.calls.length, 1)
  assert.deepEqual(streamed.calls[0], whole.calls[0])
})

// The "input" parameter object itself never closes (its own "}" is missing,
// replaced by the stray "]" that was meant for the calls array) — the
// envelope-only repair must refuse this and report it dropped instead of
// guessing at the parameter's intended shape.
const BROKEN_PARAM = '{"status":"need_tool","calls":[{"name":"exec_command","input":{"cmd":"ls"]}'

const PARAM_SHAPES = {
  'a closed ```json fence': `\`\`\`json\n${BROKEN_PARAM}\n\`\`\``,
  'the whole reply as a bare object': BROKEN_PARAM,
  'prose, a newline, then an unfenced object': `I will check the history.\n${BROKEN_PARAM}`,
}

for (const [where, answer] of Object.entries(PARAM_SHAPES)) {
  test(`${where} with a broken parameter object is dropped, not shown as text`, () => {
    for (const size of [1, 7, 10000]) {
      const got = run(answer, size)
      assert.equal(got.calls.length, 0, `${where} / chunks of ${size}`)
      assert.equal(got.dropped, 'invalid', `${where} / chunks of ${size}`)
      assert.equal(got.droppedName, 'exec_command', `${where} / chunks of ${size}`)
      assert.ok(!/exec_command|"calls"/.test(got.text), `${where}: the broken object must not leak into the text: ${JSON.stringify(got.text)}`)
    }
  })
}

// Ordinary json code blocks the model shows for other reasons (a config
// sample, not a tool call) still pass through untouched even when their JSON
// is invalid — only an object that itself declares "status":"need_tool" is
// ever touched by this repair/invalidation logic.
test('an invalid json block that is not a need_tool object still stays as text', () => {
  const answer = '```json\n{"a": 1, "b": [2, 3}\n```'
  check(answer, 0, answer)
})

// A need_tool object (even a broken one) written inside another code block
// — here, a ``` fence nested inside an outer ~~~ fence, the existing "code"
// tracking case from test/tool-call-examples.test.mjs — is still only an
// example, not something to repair or drop.
test('a need_tool example shown inside another code block still stays as an example', () => {
  const answer = `Example:\n~~~\n\`\`\`json\n${BROKEN}\n\`\`\`\n~~~\nDone.`
  check(answer, 0, answer)
})

// Envelope repair must never let one call's name or parameters leak onto a
// different call: each repaired call's name and parameter object must come
// only from that call's own top-level content, never from a neighbor.
const CALLS_HEAD = '{"status":"need_tool","calls":'

// alpha has no parameters of its own; beta's "input" must stay beta's.
const CROSS_CALL_NO_PARAM = `${CALLS_HEAD}[{"name":"alpha"},{"name":"beta","input":{"k":1}]}`
// The first call has no "name" of its own; beta's name must stay beta's.
const CROSS_CALL_NO_NAME = `${CALLS_HEAD}[{"input":{"k":1}},{"name":"beta","input":{"k":2}]}`

const CROSS_CALL_SHAPES = {
  'a bare object': (s) => s,
  'a closed ```json fence': (s) => `\`\`\`json\n${s}\n\`\`\``,
}

for (const [where, wrap] of Object.entries(CROSS_CALL_SHAPES)) {
  test(`${where}: a call missing its own parameters never borrows another call's, so the whole object is dropped`, () => {
    const answer = wrap(CROSS_CALL_NO_PARAM)
    for (const size of [1, 7, 10000]) {
      const got = run(answer, size)
      assert.equal(got.calls.length, 0, `${where} / chunks of ${size}`)
      assert.equal(got.dropped, 'invalid', `${where} / chunks of ${size}`)
      assert.ok(!/"k":1/.test(got.text), `${where}: beta's argument must not leak into text: ${JSON.stringify(got.text)}`)
    }
  })

  test(`${where}: a call missing its own name never borrows another call's, so the whole object is dropped`, () => {
    const answer = wrap(CROSS_CALL_NO_NAME)
    for (const size of [1, 7, 10000]) {
      const got = run(answer, size)
      assert.equal(got.calls.length, 0, `${where} / chunks of ${size}`)
      assert.equal(got.dropped, 'invalid', `${where} / chunks of ${size}`)
      assert.ok(!/beta/.test(got.text), `${where}: beta's name must not leak into text: ${JSON.stringify(got.text)}`)
    }
  })
}

// A legal need_tool object with no real calls — the model merely mentioning
// the marker in passing, after some prose — must stay exactly as prose, like
// on main, not be reported dropped.
test('a legal need_tool object with an empty calls array, shown after prose, stays as plain text', () => {
  const answer = `The format is:\n${CALLS_HEAD}[]}`
  check(answer, 0, answer)
})

// Mid-stream truncation behavior is pinned here as-is (and described
// accurately in the commit message): a declared need_tool object cut off
// before the stream ends is repaired into a call when every call in it is
// already complete, and reported dropped — never shown as text — otherwise.
test('a stream cut right after one complete call is repaired into that call', () => {
  const answer = `${CALLS_HEAD}[{"name":"alpha","input":{"k":1}}`
  for (const size of [1, 7, 10000]) {
    const got = run(answer, size)
    assert.equal(got.calls.length, 1, `chunks of ${size}`)
    assert.equal(got.calls[0].name, 'alpha', `chunks of ${size}`)
    assert.deepEqual(got.calls[0].arguments, { k: 1 }, `chunks of ${size}`)
    assert.equal(got.dropped, undefined, `chunks of ${size}`)
  }
})

const TRUNCATED_DROPPED = {
  'a second, incomplete call after one complete call': `${CALLS_HEAD}[{"name":"alpha","input":{"k":1}},{"name":"beta","inp`,
  'a call whose own string value never closes': `${CALLS_HEAD}[{"name":"alpha","input":{"k":"abc`,
  'just the envelope head': '{"status":"need_tool"',
  'prose, a newline, then just the "calls" opening': `see below\n${CALLS_HEAD}[`,
}

for (const [where, answer] of Object.entries(TRUNCATED_DROPPED)) {
  test(`a stream cut mid-way through ${where} is reported dropped, not shown as text`, () => {
    for (const size of [1, 7, 10000]) {
      const got = run(answer, size)
      assert.equal(got.calls.length, 0, `${where} / chunks of ${size}`)
      assert.equal(got.dropped, 'invalid', `${where} / chunks of ${size}`)
      assert.ok(!/status|need_tool|calls/.test(got.text), `${where}: no raw JSON must reach text: ${JSON.stringify(got.text)}`)
    }
  })
}

// End to end through the handler: a broken call like this must not surface
// as a tool_calls-free, no-op turn. The client gets a placeholder call and a
// note telling the model to resend, same as any other dropped call.
test('end to end: a broken need_tool object the parser cannot repair reaches the client as a dropped call, not as text', { timeout: 30_000 }, async () => {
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
  const tick = () => new Promise((r) => setTimeout(r, 1))
  const until = async (fn, what, ms = 20_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const v = fn()
      if (v) return v
      await tick()
    }
    throw new Error(`timed out waiting for ${what}`)
  }
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.WebSocket = FakeSocket
  const keepAlive = setInterval(() => {}, 1000)
  const dir = mkdtempSync(join(tmpdir(), 'text-call-bracket-'))
  const outpost = { direct: true, outpostId: async () => '', session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) }
  try {
    const all = () => FakeSocket.open.flatMap((ws) => ws.userMessages().map((m) => ({ ws, m })))
    const res = handleChatCompletions({
      body: {
        model: 'smart',
        stream: false,
        tools: [{ type: 'function', function: { name: 'exec_command', description: 'run a command', parameters: { type: 'object', properties: {} } } }],
        messages: [{ role: 'user', content: 'show me the last 15 commits' }],
      },
      outpostMgr: { ensure: async () => outpost },
      options: { identity: 'text-call-bracket-mismatch' },
    })
    const { ws, m } = await until(() => all()[0], 'the outgoing turn')
    ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: BROKEN_PARAM } })
    ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
    const out = await res
    assert.equal(out.status, 200)
    const body = await out.json()
    const message = body.choices[0].message
    assert.equal(body.choices[0].finish_reason, 'tool_calls', JSON.stringify(message))
    assert.equal(message.tool_calls?.length, 1, JSON.stringify(message))
    assert.equal(message.tool_calls[0].function.name, 'aws_quick_invalid_tool_call', JSON.stringify(message))
    assert.ok(!/exec_command|"calls"/.test(message.content ?? ''), `no raw JSON reached the client as text: ${JSON.stringify(message.content)}`)
  } finally {
    clearInterval(keepAlive)
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
    rmSync(dir, { recursive: true, force: true })
  }
})
