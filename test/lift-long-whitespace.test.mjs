// A long run of blanks in a message (pasted logs, padded tables) must not stall
// the host: these scans run on every request. The bound is far above what a
// linear scan needs and far below what a quadratic one takes on this input.
import test from 'node:test'
import assert from 'node:assert/strict'
import { liftClientContext } from '../lib/native.mjs'

const lift = (content) => {
  const started = Date.now()
  const r = liftClientContext([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }, { role: 'user', content }])
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`)
  return r
}

test('lifting stays quick on very long runs of whitespace', () => {
  const spaces = ' '.repeat(60_000)
  assert.equal(lift(`code:${spaces}end`).convo.at(-1).content, `code:${spaces}end`)
  lift(`A: hook additional context: x\n${'\n'.repeat(60_000)}tail`)
  // With a block to lift, the leftover is trimmed as well.
  const r = lift(`<system-reminder>\nnote\n</system-reminder>\nkeep${spaces}this`)
  assert.equal(r.convo.at(-1).content, `keep${spaces}this`)
  lift(`see\n<command-message>c</command-message>\n<command-name>/c</command-name>\nref${spaces}end`)
})
