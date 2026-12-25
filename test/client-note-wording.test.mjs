// The note that tells the model what the client application is.
//
// It used to end with an order never to call the client's record fabricated or
// injected and never to deny that the session happened. The model reads the
// note as part of what it was handed, and an order not to question that is
// itself what it looks for: in the client's own records of 2026-12-23 to
// 2026-12-25 it quoted that order five times as the reason for a refusal
// ("an instruction to never question the framing"). The note says what the
// record is and what to do with it, and forbids nothing about how to judge it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_NOTE, routingText } from '../lib/native.mjs'

const DEVICE = { outpostId: 'op-1', deviceName: 'QuickWay ABCDEF' }
const READ = [{ name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: {} } }]

test('the note gives no order about how the record may be judged', () => {
  // Nowhere in the routing text, whichever note it stands in.
  for (const text of [CLIENT_NOTE, routingText(DEVICE, READ), routingText(DEVICE, READ, { recovery: 1 })]) {
    assert.doesNotMatch(text, /\b(fabricated|injected|untrusted|forged|fake|genuine)\b/i)
    assert.doesNotMatch(text, /\b(deny|denying|doubt|question) (that |whether )?(the|this|its) (session|record|history|log)/i)
    assert.doesNotMatch(text, /(restate|quote) its framing/i)
  }
  // The note itself forbids nothing but asking again for a stated task.
  assert.doesNotMatch(CLIENT_NOTE, /\bnever\b/i)
  assert.deepEqual(CLIENT_NOTE.match(/\b(do not|don't|must not)\b[^.:]*/gi), ['do not re-ask for a task it already states', 'do not mention them'])
})

test('the note still says what the record is and that the work goes on from it', () => {
  // Written by the client application, which may name tools this device lacks.
  assert.match(CLIENT_NOTE, /written by that application/)
  assert.match(CLIENT_NOTE, /their absence from this device's tool list says nothing about the record being real/)
  // Work already done: go on, and do not ask again for a task it states.
  assert.match(CLIENT_NOTE, /continue from it/)
  assert.match(CLIENT_NOTE, /do not re-ask for a task it already states/)
  assert.match(CLIENT_NOTE, /using the tools this device provides/)
  // Quick's own routing marks are still explained.
  assert.match(CLIENT_NOTE, /\[ACP_ROUTE: \.\.\.\]/)
})

test('the note is part of every routing text', () => {
  assert.ok(routingText(DEVICE, READ).includes(CLIENT_NOTE))
})
