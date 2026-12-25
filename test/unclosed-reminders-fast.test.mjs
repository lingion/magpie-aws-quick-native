// A reminder is found by its opening tag and read on to its closing tag. Where
// no closing tag follows, that read went to the end of the text and failed,
// once for every opening tag that stood there: a message with thousands of
// them held the whole gateway for seconds (measured 2026-12-25: 144 KB took
// 1.8 s, and the time grew with the square of the count). No client writes
// such a message on purpose; a file or a log pasted into one can.
import test from 'node:test'
import assert from 'node:assert/strict'
import { liftClientContext } from '../lib/native.mjs'

const textOf = (m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join(''))
const lift = (content) => liftClientContext([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }, { role: 'user', content }])
const timed = (content) => {
  const started = Date.now()
  const out = lift(content)
  return { out, ms: Date.now() - started }
}

test('a message of reminders that never close is read in a moment', () => {
  const content = `${'<system-reminder>\n'.repeat(20000)}the request`
  const { out, ms } = timed(content)
  assert.ok(ms < 1500, `${content.length} bytes took ${ms} ms`)
  // Nothing closed, so nothing is a reminder: the text stays as it was sent.
  assert.equal(textOf(out.convo[2]), content)
  assert.equal(out.lifted, '')
})

test('reminders that never close behind one that does are read in a moment too', () => {
  const tail = `${'<system-reminder>\n'.repeat(20000)}the request`
  const { out, ms } = timed(`<system-reminder>a rule</system-reminder>\n${tail}`)
  assert.ok(ms < 1500, `${tail.length} bytes took ${ms} ms`)
  // The closed one is the client's context; the rest is the user's text.
  assert.equal(out.lifted, 'a rule')
  assert.equal(textOf(out.convo[2]), tail)
})

test('blanks behind the last reminder go with it, as before', () => {
  const out = lift('<system-reminder>a rule</system-reminder> \t\nthe request')
  assert.equal(out.lifted, 'a rule')
  assert.equal(textOf(out.convo[2]), 'the request')
})
