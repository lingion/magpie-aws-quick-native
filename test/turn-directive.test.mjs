// Regression checks for the first-step directive that rides in the user turn.
//
// The device tools live in a Quick skill that is not loaded when a turn
// starts, so Quick has to be told to load it. With a large tool catalog Quick
// does not follow that instruction when it sits only in the application
// instruction channel (it reads that channel together with the client's
// instruction file as untrusted project data), and then calls no client tool
// at all. The same instruction in the text of the turn Quick receives as the
// user's message is followed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { turnText, turnDirective, primeText, TURN_DIRECTIVE_HEAD } from '../lib/native.mjs'
import { frameBytes, byteLen, setInstructions, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

test('the turn Quick receives tells it to load the quickway skill before any device tool', () => {
  const text = turnText([{ role: 'user', content: '请优化 README' }], { maxBytes: 20 * 1024 })

  assert.ok(text.includes('请优化 README'), 'the user request is in the turn')
  assert.ok(text.includes('load_skill'), 'the turn names the skill loader')
  assert.ok(text.includes('"quickway"'), 'the turn names the skill')
  assert.ok(text.startsWith(TURN_DIRECTIVE_HEAD) === false, 'the turn starts with the user request')
  assert.ok(text.indexOf('load_skill') > text.indexOf('请优化 README'), 'the directive follows the request')
})

test('the directive names the skill loader with the exact skill name', () => {
  const directive = turnDirective()

  assert.ok(directive.startsWith(TURN_DIRECTIVE_HEAD))
  assert.ok(directive.includes('load_skill'))
  assert.ok(directive.includes('skill_name "quickway"'))
})

test('the directive names the callable form and forbids calling the device offline', () => {
  const directive = turnDirective()

  // The old directive said "the exact names listed in the tool routing
  // instructions"; those are wire names that Quick cannot call without the
  // device prefix, and a failed call was read as the device being offline.
  assert.match(directive, /exact callable names the skill lists for this device/)
  assert.doesNotMatch(directive, /using the exact names listed in the tool routing/)
  assert.match(directive, /do not say that the device, the computer, the CLI or any tool is offline/)
  assert.match(directive, /a "no connector id" failure only means the tool name was wrong/)
  assert.match(directive, /for any other tool error, quote it and carry on/)
})

test('a turn with nothing to say still carries the directive', () => {
  const text = turnText([], { maxBytes: 20 * 1024 })

  assert.ok(text.includes('load_skill'))
  assert.ok(text.includes('(empty)'))
})

test('the priming turn asks for the skill alone and names the loader and the skill', () => {
  const text = primeText()

  assert.ok(text.includes('load_skill'))
  assert.ok(text.includes('quickway'))
  assert.ok(text.length < 200, 'the priming turn stays short')
})

test('a very long conversation with the directive still fits the upstream frame', () => {
  const convo = [
    { role: 'user', content: `第一条请求\n${'背景 '.repeat(6000)}` },
    { role: 'assistant', content: '好的' },
    { role: 'user', content: `请优化 README\n${'细节 '.repeat(6000)}` },
  ]
  const routing = 'R'.repeat(28 * 1024)
  const lead = turnDirective()
  const cap = Math.max(8 * 1024, UPSTREAM_TEXT_LIMIT - byteLen(routing) - byteLen(lead) - 4096)
  const text = turnText(convo, { maxBytes: cap, lead })
  const payload = { text, outpostId: 'outpost' }
  // The real path clips the instruction channel to what is left of the frame.
  setInstructions(payload, 'S'.repeat(150 * 1024), routing, 'thread-1')

  assert.ok(text.includes('请优化 README'), 'the current request survives')
  assert.ok(text.includes('load_skill'), 'the directive survives')
  assert.ok(payload.custom_prompt.startsWith(routing), 'the tool routing still comes first')
  assert.ok(frameBytes('thread-1', payload) <= UPSTREAM_TEXT_LIMIT, 'the frame stays under the upstream limit')
})
