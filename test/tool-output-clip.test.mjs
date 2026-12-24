import test from 'node:test'
import assert from 'node:assert/strict'
import { rewriteMessagesForHonestJson } from '../lib/tools.mjs'

const call = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'Bash', arguments: '{}' } }] }
const render = (content) => rewriteMessagesForHonestJson([{ role: 'tool', tool_call_id: 'c1', content }], [call])[0].content

test('a long tool output keeps its end and says how much was left out', () => {
  const out = render('START\n' + 'x'.repeat(30000) + '\nFAILED: 3 tests')
  assert.match(out, /START/)
  assert.match(out, /FAILED: 3 tests/)
  const said = /output truncated: (\d+) characters in all, (\d+) from the middle/.exec(out)
  assert.equal(Number(said?.[1]), 30022)
  assert.equal(30022 - Number(said[2]), (out.match(/x/g).length + 'START\n'.length + '\nFAILED: 3 tests'.length))
  assert.ok(out.length < 12400, `${out.length} characters`)
})

test('a tool output within the limit is passed on whole', () => {
  const body = 'y'.repeat(12000)
  assert.ok(render(body).includes(body))
  assert.ok(!render(body).includes('truncated'))
})

test('clipping never splits a surrogate pair', () => {
  assert.ok(render('a' + '😀'.repeat(20000)).isWellFormed())
})

test('a long background task result keeps its end too', () => {
  const content = `<system-reminder><task-notification><task-id>t</task-id><result>${'x'.repeat(30000)}\nVERDICT: broken</result></task-notification></system-reminder>`
  const [m] = rewriteMessagesForHonestJson([{ role: 'user', content }])
  assert.match(m.content, /VERDICT: broken/)
  assert.match(m.content, /output truncated/)
})
