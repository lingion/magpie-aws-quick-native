// The event dump (AWS_QUICK_EVENT_DUMP) records the course of events for
// reading a live failure back. Its frames carry what the client's Bash and
// Read touched, so nothing out of a call, a result or an answer may reach the
// file, whatever it looks like: only protocol fields are written out.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dumpValue, dumpFrame, appendDump } from '../lib/scrub.mjs'

// Made-up values. Most have no shape a rule could know.
const SECRETS = {
  'a plain word': 'hunterplain',
  'a phrase': 'correct horse battery staple',
  'a short value': 'zq9x',
  'a line after its name': 'password:\nhunterplain',
  'a Chinese label': '密码是 hunterplain',
  'a positional command secret': 'redis-cli -a hunterplain ping',
  'nested JSON': JSON.stringify({ a: { password: JSON.stringify({ v: 'hunterplain' }) } }),
  'a key in base64': 'aHVudGVycGxhaW4=',
  'an address': 'postgres://admin:hunterplain@db.test/app',
}
const TYPES = ['tool_start', 'tool_arguments', 'tool_result', 'permission_request', 'message_complete', 'text_delta', 'something_new']
const FIELDS = ['arguments', 'input', 'output', 'result', 'content', 'params', 'request_body', 'text', 'delta', 'error', 'message', 'unknown_field']

const absent = (out, value) => {
  for (const word of value.split(/[^\w=]+/).filter((w) => /hunter|horse|staple|zq9x|aHVu/.test(w))) assert.ok(!out.includes(word), `"${word}" survived: ${out}`)
}

for (const [what, value] of Object.entries(SECRETS)) {
  test(`not written: ${what}`, () => {
    for (const type of TYPES) {
      for (const field of FIELDS) {
        const shapes = [value, { command: value }, JSON.stringify({ command: value }), [value], [{ type: 'text', name: value, text: value, id: value }], { env: { [value]: 1 } }]
        for (const v of shapes) absent(dumpFrame('thread-12345', { type, payload: { [field]: v } }), value)
      }
    }
    absent(dumpValue({ type: 'PERMISSION_REPLY', event: { request_body: { command: value }, params: value }, reply: { params: value } }), value)
  })
}

// A parameter's own name comes from the tool's schema and is kept.
test('a number or a name inside a call is not written either', () => {
  const out = dumpFrame('t', { type: 'tool_start', payload: { arguments: { pin: 48213377, name: 'hunterplain', id: 'hunterplain', status: 'hunterplain' } } })
  assert.ok(!out.includes('48213377'))
  assert.ok(!out.includes('hunterplain'))
})

test('the protocol fields that tell the course of events stay readable', () => {
  const start = JSON.parse(dumpFrame('thread-12345', { type: 'tool_start', payload: { tool_name: 'Bash', tool_call_id: 'call_1', arguments: '{"command":"ls -la","timeout":5}' } }))
  assert.equal(start.type, 'tool_start')
  assert.equal(start.thread, 'thread-1')
  assert.deepEqual(start.keys, ['tool_name', 'tool_call_id', 'arguments'])
  assert.deepEqual(start.event, { tool_name: 'Bash', tool_call_id: 'call_1', arguments: { command: '<6 chars>', timeout: '<number>' } })
  const ask = JSON.parse(dumpValue({
    at: 1, type: 'PERMISSION_REPLY', thread: 'thread-1',
    event: { request_id: 'r1', connectorId: 'c1', available_scopes: ['ALLOW_ONCE'], request_body: { command: 'ls' } },
    reply: { type: 'tool_approval', scope: 'ALLOW_ONCE', params: '{"command":"ls"}' },
  }))
  assert.equal(ask.event.request_id, 'r1')
  assert.deepEqual(ask.event.available_scopes, ['ALLOW_ONCE'])
  assert.deepEqual(ask.event.request_body, { command: '<2 chars>' })
  assert.deepEqual(ask.reply, { type: 'tool_approval', scope: 'ALLOW_ONCE', params: { command: '<2 chars>' } })
})

test('streamed text is recorded by its length', () => {
  assert.equal(JSON.parse(dumpFrame('t', { type: 'text_delta', payload: { delta: 'abcde' } })).chars, 5)
})

test('an upstream error stays readable, without what it quotes', () => {
  const read = (message) => JSON.parse(dumpFrame('t', { type: 'error', payload: { code: 'E_AUTH', status: 401, message } })).event
  assert.deepEqual(read('Failed to save permission decision. Please try again.'), { code: 'E_AUTH', status: 401, message: 'Failed to save permission decision. Please try again.' })
  assert.equal(read('invalid token provided').message, 'invalid token provided')
  for (const text of ['bad value "hunterplain" given', 'bad value "hunterplain', 'token=hunterplain', 'password: hunterplain', 'key sk-proj-abcdefghijhunterplain', 'at https://a:hunterplain@b.test', 'Authorization: Basic hunterplain', 'cannot use hunterplain2024']) {
    assert.ok(!read(text).message.includes('hunterplain'), read(text).message)
  }
  // Nothing marks these as input echoed back.
  for (const text of ['Command failed: redis-cli -a hunterplain ping', 'No such file or directory: /Users/me/hunterplain', 'Couldn\u2019t run \u201credis-cli -a hunterplain ping\u201d', 'Invalid password (hunterplain)', 'password hunterplain rejected', `Tool 'Bash' didn't run: "redis-cli -a hunterplain ping" was refused`, 'pin: 482133 hunterplain']) {
    const out = read(text).message
    for (const word of ['hunterplain', 'redis', '482133']) assert.ok(!out.includes(word), out)
  }
  const limit = "You've reached your usage limit. Check your profile for details."
  for (const text of [limit, "We couldn't complete the request because the service is busy.", 'ThrottlingException: Rate exceeded']) assert.equal(read(text).message, text)
  assert.equal(JSON.parse(dumpFrame('t', { type: 'error', payload: { error: { message: 'Too many requests', code: 'throttled' } } })).event.error.message, 'Too many requests')
})

test('a secret in a protocol field is not taken for an identifier', () => {
  for (const id of ['sk-proj-abcdefghijklmnopqrstuvwxyz012345', 'AKIAIOSFODNN7EXAMPLE', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'two words']) {
    assert.ok(!dumpFrame('t', { type: 'tool_start', payload: { request_id: id } }).includes(id))
  }
  assert.ok(!dumpFrame('t', { type: 'tool_start', payload: { access_token_id: 'hunterplain' } }).includes('hunterplain'))
})

test('a large frame is written quickly and stays short', () => {
  for (const unit of ['a', ' ', '"', '\\', 'token=', '{"a":', '[', 'eyJ', '://a:', '-----BEGIN PRIVATE KEY-----', 'password: ']) {
    const text = unit.repeat(Math.ceil(300_000 / unit.length))
    const t = Date.now()
    for (const type of ['tool_result', 'error']) assert.ok(dumpFrame('t', { type, payload: { message: text, arguments: text, request_id: text } }).length <= 2000)
    assert.ok(Date.now() - t < 500, `${unit}: ${Date.now() - t} ms`)
  }
  assert.ok(dumpValue({ event: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i])) }).length <= 2000)
})

test('odd values do not stop the dump', () => {
  const loop = { password: 'hunterplain' }
  loop.self = loop
  loop.event = loop
  const odd = { get bad() { throw new Error('hunterplain') } }
  for (const v of [loop, odd, null, undefined, 'hunterplain', 5n, { event: { big: 5n, bytes: Buffer.from('hunterplain') } }]) {
    assert.ok(!dumpValue(v).includes('hunterplain'))
  }
  assert.equal(typeof dumpFrame(undefined, undefined), 'string')
})

test('an error is recorded in every shape it comes in', () => {
  const top = JSON.parse(dumpFrame('t', { type: 'error', code: '403', message: 'Forbidden' }))
  assert.deepEqual([top.event.code, top.event.message], ['403', 'Forbidden'])
  assert.equal(JSON.parse(dumpFrame('t', { type: 'error', payload: 'Usage limit reached' })).event.message, 'Usage limit reached')
  assert.equal(JSON.parse(dumpFrame('t', { type: 'error', payload: { errors: [{ message: 'Rate exceeded' }] } })).event.errors[0].message, 'Rate exceeded')
  for (const type of ['guardrail_blocked', 'stream_truncated']) assert.equal(JSON.parse(dumpFrame('t', { type, payload: { reason: 'Blocked by policy' } })).event.reason, 'Blocked by policy')
})

test('the parameter names of a wrapped call are shown, its values are not', () => {
  const read = (args) => JSON.parse(dumpFrame('t', { type: 'tool_start', payload: { arguments: args } })).event.arguments
  assert.deepEqual(read({ params: { arguments: { command: 'ls', timeout: 5 } } }), { params: { arguments: { command: '<2 chars>', timeout: '<number>' } } })
  assert.deepEqual(read({ command: 'ls', base64: 'x', background: true, note: null }), { command: '<2 chars>', '<key 2>': '<1 chars>', background: '<boolean>', note: '<null>' })
})

test('a long permission reply stays readable to its end', () => {
  const params = Object.fromEntries(Array.from({ length: 38 }, (_, i) => [`parameter_${'abcdefghijklmnopqrstuvwxyz'[i % 26]}${'x'.repeat(i)}`.slice(0, 30), 'v']))
  const out = JSON.parse(dumpValue({ type: 'PERMISSION_REPLY', event: { request_id: 'r1', params, request_body: params, input: params }, reply: { params, askId: 'ask-1' } }))
  assert.equal(out.reply.askId, 'ask-1')
})

test('the dump file is readable by its owner only, an older one too', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'dump-')), 'events')
  writeFileSync(file, 'old\n', { mode: 0o644 })
  appendDump(file, 'line')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readFileSync(file, 'utf8'), 'old\nline\n')
})
