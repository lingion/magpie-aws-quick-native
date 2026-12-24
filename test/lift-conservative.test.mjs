// Text leaves the user's message only when it is unmistakably a block the
// client wrapped. Anything quoted, partial or ambiguous stays where it is, so
// the user's own words are never moved out of the turn.
import test from 'node:test'
import assert from 'node:assert/strict'
import { liftClientContext } from '../lib/native.mjs'

const before = [{ role: 'user', content: 'set up the project' }, { role: 'assistant', content: 'Done.' }]
const after = (content) => liftClientContext([...before, { role: 'user', content }])
const part = (text) => ({ type: 'text', text })
const PAIR = '<command-message>deploy</command-message>\n<command-name>/deploy</command-name>'
const SKILL = 'Deploy to staging: run the deploy script and report the result.'
const REMINDER = '<system-reminder>\nA notice from the client.\n</system-reminder>'
const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }

test('a slash command without arguments stays the request of the turn', () => {
  for (const content of [[part(PAIR), part(SKILL)], PAIR, [part(PAIR)]]) {
    const { convo, lifted } = after(content)
    assert.equal(convo.length, 3, 'the request is still there')
    assert.deepEqual(convo[2].content, content)
    assert.equal(lifted, '')
  }
})

test('a reminder beside a bare slash command is lifted, the command and its reference stay', () => {
  const { convo, lifted } = after([part(REMINDER), part(PAIR), part(SKILL)])
  assert.deepEqual(convo[2].content, [part(PAIR), part(SKILL)])
  assert.match(lifted, /A notice from the client/)
  assert.ok(!lifted.includes('Deploy to staging'))
  const joined = after(`look${REMINDER}`)
  assert.equal(joined.convo[2].content, 'look')
})

test('a bare slash command stays the same once it is an older turn', () => {
  const messages = [{ role: 'user', content: [part(PAIR), part(SKILL)] }, { role: 'assistant', content: 'deployed' }, { role: 'user', content: 'thanks' }]
  const { convo } = liftClientContext(messages)
  assert.deepEqual(convo, messages)
})
