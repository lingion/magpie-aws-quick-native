// Unit tests for packTurnText: putting the tool preamble and the turn body
// into one user_message frame.
//
// Locks: when the preamble does not leave the body a readable room, it is
// shed and the retighten pass must stay in that branch (it must never join
// the shed preamble back); an injected clip that overruns the budget by a few
// bytes still yields a frame under the limit with the body's head and tail;
// and scanning the preamble length up to the frame limit never exceeds it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { packTurnText, capMiddle, escapedBytes } from '../lib/translate.mjs'

const loudBody = (head, tail, times) => `${head} ${'a"b\\c\n'.repeat(times)} ${tail}`
// A clip that hands back its whole budget plus four bytes, standing in for a
// cut whose own bytes the budget arithmetic does not know about.
const overrunClip = (maxBytes) => (s, max, measure) => `${capMiddle(s, max, measure)}${'!'.repeat(maxBytes)}`

test('a shed preamble stays shed when the retighten pass runs on an overrunning clip', () => {
  const frameCap = 20_000
  const preamble = `PREAMBLE-MARK-1 ${'p'.repeat(8000)}`
  assert.ok(escapedBytes(preamble) > frameCap - 20_480, 'precondition: the preamble leaves the body under the min room')
  const body = loudBody('BODY-HEAD-1', 'BODY-TAIL-1', 4000)
  const out = packTurnText(preamble, body, frameCap, {
    clip: (s, max, measure) => `${capMiddle(s, max, measure)}XXXX`,
  })
  assert.equal(out.preambleKept, false)
  assert.ok(!out.text.includes('PREAMBLE-MARK-1'), 'the shed preamble came back through the retighten join')
  assert.ok(escapedBytes(out.text) <= frameCap, `the packed text is ${escapedBytes(out.text)} bytes against a cap of ${frameCap}`)
  assert.ok(out.text.includes('BODY-HEAD-1'), 'the body head was cut')
  assert.ok(out.text.includes('BODY-TAIL-1'), 'the body tail was cut')
})

test('a kept preamble survives an overrunning clip, with the body head and tail, under the limit', () => {
  const frameCap = 40_000
  const preamble = `PREAMBLE-MARK-2 ${'p'.repeat(20)}`
  const body = loudBody('BODY-HEAD-2', 'BODY-TAIL-2', 20_000)
  const out = packTurnText(preamble, body, frameCap, {
    clip: (s, max, measure) => `${capMiddle(s, max, measure)}XXXX`,
  })
  assert.equal(out.preambleKept, true)
  assert.ok(out.text.startsWith('PREAMBLE-MARK-2'), 'the kept preamble is missing')
  assert.ok(escapedBytes(out.text) <= frameCap, `the packed text is ${escapedBytes(out.text)} bytes against a cap of ${frameCap}`)
  assert.ok(out.text.includes('BODY-HEAD-2'), 'the body head was cut')
  assert.ok(out.text.includes('BODY-TAIL-2'), 'the body tail was cut')
})

test('a clip that ignores its budget entirely still leaves a frame under the limit, with the body tail', () => {
  const frameCap = 40_000
  const preamble = `PREAMBLE-MARK-3 ${'p'.repeat(20)}`
  const body = loudBody('BODY-HEAD-3', 'BODY-TAIL-3', 20_000)
  const out = packTurnText(preamble, body, frameCap, { clip: (s) => `${s}OVER` })
  assert.equal(out.preambleKept, false, 'a preamble that cannot fit is still reported as kept')
  assert.ok(!out.text.includes('PREAMBLE-MARK-3'), 'the shed preamble came back through the final squeeze')
  assert.ok(escapedBytes(out.text) <= frameCap, `the packed text is ${escapedBytes(out.text)} bytes against a cap of ${frameCap}`)
  assert.ok(out.text.includes('BODY-TAIL-3'), 'the body tail was cut out of the final squeeze')
})

test('sweeping the preamble length up to the frame limit never exceeds it and keeps the body tail', () => {
  const frameCap = 60_000
  const body = loudBody('BODY-HEAD-4', 'BODY-TAIL-4', 20_000)
  const lengths = [0, 100, 500, 5000, 20_000, 35_000, 39_500, 39_520, 40_000, 45_000, 50_000, 55_000, 58_000, 59_000, 59_500, 59_900]
  for (const n of lengths) {
    const preamble = n ? `PREAMBLE-${n} ${'p'.repeat(n)}` : ''
    const out = packTurnText(preamble, body, frameCap)
    const got = escapedBytes(out.text)
    assert.ok(got <= frameCap, `preamble length ${n}: the packed text is ${got} bytes against a cap of ${frameCap}`)
    assert.ok(out.text.includes('BODY-TAIL-4'), `preamble length ${n}: the body tail was cut`)
  }
})
