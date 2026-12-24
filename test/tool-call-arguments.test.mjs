import test from 'node:test'
import assert from 'node:assert/strict'
import { createHonestJsonParser, createToolCallParser } from '../lib/tools.mjs'

function run(answer, make = () => createHonestJsonParser({ isKnownTool: () => true })) {
  const parser = make()
  const a = parser.push(answer)
  const b = parser.end()
  return { text: a.text + b.text, calls: [...a.calls, ...b.calls.filter((c) => !a.calls.includes(c))] }
}
const one = (command) => JSON.stringify({ status: 'need_tool', calls: [{ name: 'Bash', input: { command } }] })

test('a free-form string input is passed on, not replaced by an empty object', () => {
  const patch = '*** Begin Patch\n*** End Patch'
  const call = { name: 'apply_patch', input: patch }
  assert.deepEqual(run(`\`\`\`json\n${JSON.stringify({ status: 'need_tool', calls: [call] })}\n\`\`\``).calls[0].arguments, { input: patch })
  assert.deepEqual(run(`<tool_call>${JSON.stringify(call)}</tool_call>`).calls[0].arguments, { input: patch })
  assert.deepEqual(run(`<tool_call>${JSON.stringify(call)}</tool_call>`, createToolCallParser).calls[0].arguments, { input: patch })
  assert.deepEqual(run(`<tool_call>{"name":"Bash","arguments":"42"}</tool_call>`).calls[0].arguments, { input: '42' })
})

test('two bare objects in a row are two calls', () => {
  const got = run(`${one('ls')}\n${one('pwd')}`)
  assert.deepEqual(got.calls.map((c) => c.arguments.command), ['ls', 'pwd'])
  assert.equal(got.text.trim(), '')
})

test('prose behind a bare object is kept', () => {
  const got = run(`${one('ls')}\nAfter that I will edit {the file}.`)
  assert.equal(got.calls.length, 1)
  assert.equal(got.text.trim(), 'After that I will edit {the file}.')
  const plain = run(`${one('ls')}\nAfter that I will edit the file.`)
  assert.equal(plain.text.trim(), 'After that I will edit the file.')
  assert.equal(run('{"status":"done","text":"ok"}\nOne more note.').text, 'ok\nOne more note.')
})

test('a bare reply that is no call stays as it was written', () => {
  for (const s of ['{"a":1}\n{"b":2}', '{"a":1} is the config.', '{ not json\nat all', `{"a":1}\n${one('ls')} was the old shape }`]) {
    const got = run(s)
    assert.equal(got.text, s)
    assert.deepEqual(got.calls, [])
  }
})
