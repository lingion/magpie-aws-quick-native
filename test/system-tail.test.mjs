// A long client system text (Claude Code sends about 96 KB) is clipped to the
// room left in Quick's 60 KB frame. The clip kept the HEAD of the text and
// dropped the tail, which is where Claude Code puts its working rules and the
// user's own appended instructions; the model then saw sentences that stopped
// mid-clause and treated the rest of its session as suspect. The tail must
// survive, the cut must be stated, and the lifted client instruction file
// (AGENTS.md / CLAUDE.md) must still be there.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setInstructions, frameBytes, byteLen, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

const routing = 'R'.repeat(24 * 1024)
const bigSystem = () => `${'HEAD-RULES '.repeat(4000)}\nMIDDLE\n${'TAIL-RULES '.repeat(3000)}\nLAST-RULE: never claim the machine is offline.`

test('an oversized system text keeps its tail and states the cut', () => {
  const payload = { text: 'hello', outpostId: 'outpost' }
  const system = bigSystem()
  const clipped = setInstructions(payload, system, routing, 'thread-1')

  assert.ok(clipped > 0, 'the system text was clipped')
  assert.match(payload.custom_prompt, /LAST-RULE: never claim the machine is offline/, 'the tail survives')
  assert.match(payload.custom_prompt, /truncated|omitted/i, 'the cut is stated')
  assert.ok(frameBytes('thread-1', payload) <= UPSTREAM_TEXT_LIMIT, 'the frame stays under the upstream limit')
  assert.ok(payload.custom_prompt.startsWith(routing), 'the tool routing still comes first')
})

test('a system text that fits is passed through unchanged', () => {
  const payload = { text: 'hello', outpostId: 'outpost' }
  const system = 'short instructions'
  assert.equal(setInstructions(payload, system, routing, 'thread-1'), 0)
  assert.ok(payload.custom_prompt.endsWith(system))
  assert.ok(!/truncated|omitted/i.test(payload.custom_prompt))
})

test('the head of the system text is kept when there is room for both ends', () => {
  const payload = { text: 'hello', outpostId: 'outpost' }
  setInstructions(payload, bigSystem(), 'routing', 'thread-1')
  assert.match(payload.custom_prompt, /HEAD-RULES/, 'the opening rules survive when room allows')
  assert.match(payload.custom_prompt, /TAIL-RULES/, 'and so does the tail')
})

test('a clipped system text never exceeds the frame on its own', () => {
  const payload = { text: 'x'.repeat(20 * 1024), outpostId: 'outpost' }
  setInstructions(payload, 'S'.repeat(200 * 1024), 'R'.repeat(20 * 1024), 'thread-2')
  assert.ok(frameBytes('thread-2', payload) <= UPSTREAM_TEXT_LIMIT, `${frameBytes('thread-2', payload)} bytes`)
  assert.ok(byteLen(payload.custom_prompt) < 200 * 1024)
})
