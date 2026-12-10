// Regression checks for the working directory on every turn of a thread.
//
// The first turn of a thread carries a directive that tells the model to load
// the device skill. Later turns must not repeat that directive, but they still
// have to carry the working directory: a follow-up request such as "now add a
// line about tests" names no directory, and without the footer the model asked
// which directory was meant and called no tool.
import test from 'node:test'
import assert from 'node:assert/strict'
import { turnText, turnFooter } from '../lib/native.mjs'

test('a later turn has the directive removed but keeps the working directory', () => {
  const text = turnText([{ role: 'user', content: '再加一行说明怎么测试' }], { maxBytes: 20 * 1024, lead: false, cwd: '/private/tmp/aws-quick-real-test/claude' })

  assert.ok(!text.includes('load_skill'), 'the later turn does not ask for the skill again')
  assert.ok(text.includes('/private/tmp/aws-quick-real-test/claude'), 'the later turn still names the directory')
  assert.ok(text.indexOf('/private/tmp/aws-quick-real-test/claude') > text.indexOf('再加一行'), 'the directory follows the request')
})

test('the footer states that a path left out means the working directory', () => {
  const footer = turnFooter('/work/project')

  assert.ok(footer.includes('relative path'), 'the footer covers a relative path')
  assert.ok(footer.includes('/work/project'))
})
