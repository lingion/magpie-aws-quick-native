// Claude Code hands over a message the user typed while the model was working
// inside a wrapper of its own: a line saying the user sent a new message, the
// user's words, and a closing paragraph. That paragraph has a sentence that
// explains how the client works and names it, and then asks the model to
// address the message as it continues the turn.
//
// The sentence that names the client is the part that goes wrong upstream:
// Quick reads the name as a request for its coding agent connector and stamps
// the turn with a routing mark and a skill event, and the model then spends
// part of its answer talking about them (live 2026-12-25 on the installed
// build: three of three wrapped messages got a remark about "[ACP_ROUTE: ...]"
// and routing noise after the answer; three of three without that sentence,
// and five of five bare messages, got none). The request to carry on is worth
// keeping: of three bare messages that did not ask for it, one stopped and
// asked whether to go on.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createSessionStore } from '../lib/sessions.mjs'
import { liftClientContext } from '../lib/native.mjs'
import { harness, answerTurns, until, tool } from './helpers/quick-harness.mjs'

const wireOf = (name) => `quickway__${createHash('sha256').update(name).digest('hex').slice(0, 16)}_${name.slice(-18)}`
const message = async (req) => (await (await req).json()).choices[0].message
const textOf = (c) => typeof c === 'string' ? c : c.map((p) => typeof p === 'string' ? p : p.text ?? '').join('')

const HEADER = 'The user sent a new message while you were working:'
const HOW = 'This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn.'
const CARRY_ON = 'Address the message above as you continue this turn.'
const midTurn = (words, { reminder = '' } = {}) => `${HEADER}\n${reminder}${words}\n\n${HOW} ${CARRY_ON}`

const lastUser = (messages) => {
  const { convo } = liftClientContext(messages)
  return textOf(convo.filter((m) => m.role === 'user').at(-1).content)
}
const base = [
  { role: 'system', content: 'You are a coding agent.' },
  { role: 'user', content: 'read the files a, b and c, one at a time' },
  { role: 'assistant', content: 'Reading a.' },
]

test('the sentence that names the client is taken off a mid-turn message; the words and the request to carry on stay', () => {
  const words = 'also tell me what 17 plus 25 is'
  const text = lastUser([...base, { role: 'user', content: midTurn(words, { reminder: '<system-reminder>\nAn MCP server did not start.\n</system-reminder>\n\n\n' }) }])
  assert.ok(text.includes(words), 'the user\'s words are kept')
  assert.ok(text.startsWith(HEADER), 'the line that says a new message arrived is kept')
  assert.ok(text.trimEnd().endsWith(CARRY_ON), 'the request to carry on with the turn is kept')
  assert.ok(!text.includes('Claude Code'), `the client is no longer named: ${JSON.stringify(text)}`)
  assert.ok(!text.includes('surfaces messages'), 'the sentence about how the client works is gone')
})

test('the same holds when the message comes as content parts', () => {
  const words = 'also tell me what 17 plus 25 is'
  const text = lastUser([...base, { role: 'user', content: [{ type: 'text', text: midTurn(words) }] }])
  assert.ok(text.includes(words))
  assert.ok(text.trimEnd().endsWith(CARRY_ON))
  assert.ok(!text.includes('Claude Code'), `the client is no longer named: ${JSON.stringify(text)}`)
})

test('a message of the user\'s own that quotes the sentence is left as written', () => {
  const quoted = `my log shows this line and I do not know what it means:\n\n${HOW} ${CARRY_ON}\n\nwhere does it come from?`
  assert.equal(lastUser([...base, { role: 'user', content: quoted }]), quoted)
  const ending = `what does this mean?\n\n${HOW} ${CARRY_ON}`
  assert.equal(lastUser([...base, { role: 'user', content: ending }]), ending, 'without the client\'s opening line it is the user\'s own text')
})

test('a message full of opening lines and no closing paragraph is read quickly and left as written', () => {
  const text = `${HEADER}\n`.repeat(20_000) + 'what is this?'
  const t0 = performance.now()
  const out = lastUser([...base, { role: 'user', content: text }])
  const took = performance.now() - t0
  assert.equal(out, text)
  assert.ok(took < 1500, `${text.length} bytes took ${Math.round(took)} ms`)
})

test('the mid-turn message goes upstream without the client\'s name', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const head = [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'read the files a, b and c, one at a time' }]
    const opts = { sessionKey: 'window-1' }
    const tools = [tool('Read')]
    const first = h.bridge.handle({ model: 'smart', stream: false, tools, messages: head }, opts)
    const { ws, tid } = await answerTurns(h, { untilText: 'read the files a, b and c' })
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'call-a', tool_name: wireOf('Read'), arguments: { file_path: '/a' } } })
    const called = await message(first)
    const from = ws.frames.length
    const sent = (type) => ws.frames.slice(from).filter((f) => f.type === type)
    const second = h.bridge.handle({
      model: 'smart', stream: false, tools,
      messages: [...head, called, { role: 'tool', tool_call_id: 'call-a', content: 'first line of a' }, { role: 'user', content: midTurn('also tell me what 17 plus 25 is') }],
    }, opts)
    await until(() => sent('tool_result').find((f) => f.payload.tool_call_id === 'call-a'), 'the result of the open call')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Done with a.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const asked = await until(() => sent('user_message')[0], 'the user\'s message')
    assert.ok(asked.payload.text.includes('17 plus 25'))
    assert.ok(asked.payload.text.includes(CARRY_ON))
    assert.ok(!asked.payload.text.includes('Claude Code'), `the client is no longer named: ${JSON.stringify(asked.payload.text)}`)
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'It is 42.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await message(second)).content, 'It is 42.')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})
