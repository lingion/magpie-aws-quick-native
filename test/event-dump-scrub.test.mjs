// The event dump (AWS_QUICK_EVENT_DUMP) writes whole tool frames so a live
// failure can be read back, and those frames carry what the client's Bash and
// Read touched: tokens, keys, credentials. Nothing secret may reach the file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { scrub, dumpValue, dumpFrame } from '../lib/scrub.mjs'

const secrets = {
  'an OpenAI-shaped key': 'sk-proj-abcdefghijklmnopqrstuvwxyz012345',
  'an AWS key id': 'AKIAIOSFODNN7EXAMPLE',
  'a GitHub token': 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  'a bearer header': 'Bearer abcdefghijklmnopqrstuvwxyz.0123456789',
  'a JSON web token': 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl',
}

for (const [what, value] of Object.entries(secrets)) {
  test(`${what} is not written to the dump`, () => {
    const out = dumpValue({ tool_arguments: { command: `curl -H 'x: ${value}' https://example.test` } })
    assert.ok(!out.includes(value), `the value survived: ${out}`)
    assert.ok(out.includes('<redacted>'))
  })
}

test('a named credential field is cut', () => {
  const out = scrub(JSON.stringify({ api_key: 'abcd1234efgh5678', password: 'hunter2hunter2' }))
  assert.ok(!out.includes('abcd1234efgh5678'))
  assert.ok(!out.includes('hunter2hunter2'))
})

test('ordinary tool output is kept, only capped', () => {
  const text = 'a'.repeat(5000)
  assert.equal(dumpValue({ result: text }).length, 2000)
  assert.equal(dumpValue({ ok: 'README-OK' }), '{"ok":"README-OK"}')
})

// Every value below is made up. HIDE marks what must not reach the file; none
// of them has a shape of its own, so only the name next to it gives it away.
const HIDE = 'correct horse/battery+staple'
const WORD = 'hunter2-plain'
const hidden = (what, value, secret) => test(`hidden: ${what}`, () => {
  const out = dumpValue(value)
  for (const part of secret.split(/[ /+]/)) assert.ok(!out.includes(part), `"${part}" survived: ${out}`)
})

// Call arguments often travel as a JSON string inside the frame, and a request
// body inside a command is a JSON string inside that.
const wrap = (v, times) => { let out = v; for (let i = 0; i < times; i++) out = JSON.stringify(out); return out }
for (const depth of [1, 2, 3]) {
  hidden(`a password in arguments encoded ${depth} time(s)`, { arguments: wrap({ password: HIDE }, depth) }, HIDE)
  hidden(`a password in a body encoded ${depth} time(s) inside a command`, { arguments: { command: `curl -d ${wrap({ user: 'a', password: HIDE }, depth)} https://example.test` } }, HIDE)
  hidden(`encoded arguments cut off in the middle, depth ${depth}`, { arguments: wrap({ a: 1, password: HIDE }, depth).slice(0, -4) }, HIDE.slice(0, -4))
}
hidden('a value with an escaped quote in it', { arguments: `x ${JSON.stringify({ password: `ab"${WORD}` })}` }, WORD)
hidden('a short password', { arguments: '{"password":"zq9"}' }, 'zq9')
hidden('a numeric password', { password: 48213377 }, '48213377')
hidden('everything under a credentials field', { credentials: { user: 'root', list: [WORD] } }, WORD)
for (const name of ['accessToken', 'clientSecret', 'AWS_SECRET_ACCESS_KEY', 'DB_PASSWORD', 'x-api-key', 'privateKey', 'Set-Cookie', 'auth']) {
  hidden(`the field ${name}`, { [name]: HIDE }, HIDE)
  hidden(`${name} in a quoted assignment`, { command: `export ${name}="${HIDE}"` }, HIDE)
  hidden(`${name} in a config line`, { result: `host: a\n${name}: ${HIDE}\nport: 1` }, HIDE)
}
hidden('a name and value pair', { env: [{ name: 'API_TOKEN', value: HIDE }] }, HIDE)
hidden('a list of command words', { argv: ['login', '--password', HIDE] }, HIDE)
hidden('a command option', { command: `tool --db-password ${WORD} --verbose` }, WORD)
hidden('a quoted command option', { command: `tool --token '${HIDE}'` }, HIDE)
hidden('curl user and password', { command: `curl -u admin:${WORD} https://example.test` }, WORD)
hidden('a password in an address', { command: `psql postgres://admin:${WORD}@db.test/app` }, WORD)
hidden('a basic authorization header', { command: 'curl -H "Authorization: Basic YWRtaW46aHVudGVyMg=="' }, 'YWRtaW46aHVudGVyMg')
hidden('a netrc line', { result: `machine a.test login me password ${WORD}` }, WORD)
hidden('an XML element', { result: `<password>${HIDE}</password>` }, HIDE)
hidden('a private key', { result: '-----BEGIN RSA PRIVATE KEY-----\nMIIEabcdef\nzzTOPzz\n-----END RSA PRIVATE KEY-----' }, 'MIIEabcdef zzTOPzz')
hidden('a private key cut off before its end', { result: '-----BEGIN PRIVATE KEY-----\nMIIEabcdef\nzzTOP' }, 'MIIEabcdef zzTOP')

test('text around a hidden value stays readable', () => {
  const out = dumpValue({ tool_name: 'Bash', arguments: JSON.stringify({ command: 'ls -la /srv', password: HIDE, timeout: 5 }) })
  for (const kept of ['Bash', 'ls -la /srv', 'timeout']) assert.ok(out.includes(kept), out)
})

test('counts of tokens and ordinary errors are not hidden', () => {
  for (const v of [{ usage: { input_tokens: 1234, max_tokens: 99 } }, { error: 'invalid token provided', status: 401 }, { cwd: '/a', command: 'PWD=/srv ls' }]) {
    assert.equal(dumpValue(v), JSON.stringify(v))
  }
})

test('a frame of streamed text is recorded by length: a secret split over frames has no shape to find', () => {
  const lines = ['sk-pr', 'oj-abcdefgh', 'ijklmnopqrst'].map((delta) => dumpFrame('thread-12345', { type: 'text_delta', payload: { delta } }))
  for (const [i, part] of ['sk-pr', 'oj-abcdefgh', 'ijklmnopqrst'].entries()) {
    assert.ok(!lines[i].includes(part), lines[i])
    assert.equal(JSON.parse(lines[i]).chars, part.length)
  }
  assert.ok(!dumpFrame('t', { type: 'tool_arguments', payload: { delta: WORD } }).includes(WORD))
})

test('the text of a whole message is cleaned before it is cut to a preview', () => {
  const text = `${'a'.repeat(185)} ghp_abcdefghijklmnopqrstuvwxyz0123456789`
  const out = dumpFrame('t', { type: 'message_complete', payload: { text } })
  assert.ok(!out.includes('ghp_'), out)
  assert.ok(out.includes('aaaa'))
})

test('a large result is cleaned quickly', () => {
  for (const unit of ['a', 'token', '"', '\\', 'token=', '{"a":', 'eyJ', '://a:', '--token ', '-----BEGIN PRIVATE KEY-----', 'mysql ', '<token>', 'password: ']) {
    const t = Date.now()
    dumpValue({ result: unit.repeat(Math.ceil(300_000 / unit.length)) })
    assert.ok(Date.now() - t < 1500, `${unit}: ${Date.now() - t} ms`)
  }
})

test('what cannot be read is not written raw', () => {
  const loop = { password: WORD }
  loop.self = loop
  assert.ok(!dumpValue(loop).includes(WORD))
})
