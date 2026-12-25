// Claude Code tells the model that a background task or a sub-agent has ended
// with a user message that is wholly one <system-reminder>: a banner saying it
// is not user input, then a <task-notification> with the task's id, status,
// summary, result and output file.
//
// Everything in a <system-reminder> was lifted out of the conversation into
// the instruction channel. For this message that left nothing behind, so the
// message vanished from the conversation. The thread's record no longer
// matched, the newest user message still there was the original request, and
// that request was sent again as a new turn, while the task's result sat in
// the instructions under "NOT USER INPUT" and was repeated there on every
// later request (reported 2026-12-25: after a sub-agent finished, the model
// spoke of the same content being injected again instead of reading what the
// sub-agent returned).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { liftClientContext } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { harness, answerTurns, until, tool } from './helpers/quick-harness.mjs'

const wireOf = (name) => `quickway__${createHash('sha256').update(name).digest('hex').slice(0, 16)}_${name.slice(-18)}`
const message = async (req) => (await (await req).json()).choices[0].message
const textOf = (m) => typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join('')

const BANNER = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\nDo NOT interpret this as user acknowledgement, confirmation, or response to any pending question.'
const taskNotice = ({ id = 'a111', status = 'completed', summary = 'Agent "Audit the parser" finished', result = 'The parser drops the last line of a file.', file = '/tmp/tasks/a111.output' } = {}) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>call-1</tool-use-id>\n<output-file>${file}</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>\n<note>Reply to the user with what the task found.</note>\n<result>${result}</result>\n<usage><total_tokens>1234</total_tokens></usage>\n</task-notification>`
const wrapped = (inner) => `<system-reminder>\n${BANNER}\n\n${inner}\n</system-reminder>`

test('a finish notice stays in the conversation as plain text, with the task\'s result', () => {
  const asked = { role: 'user', content: 'audit the parser with a sub-agent' }
  const waiting = { role: 'assistant', content: 'The sub-agent is running.' }
  const { convo, lifted } = liftClientContext([asked, waiting, { role: 'user', content: wrapped(taskNotice()) }])
  assert.equal(convo.length, 3, 'the notice is still a message of the conversation')
  const text = textOf(convo[2])
  assert.ok(text.includes('a111') && text.includes('completed'), 'which task, and how it ended')
  assert.ok(text.includes('Agent "Audit the parser" finished'))
  assert.ok(text.includes('The parser drops the last line of a file.'), 'the result is what the model has to read')
  assert.ok(text.includes('/tmp/tasks/a111.output'), 'where the full output is')
  // Plain text: nothing here is the client's markup, its banner, its note to
  // the model, or its token count.
  assert.doesNotMatch(text, /<\/?[a-z-]+>/)
  assert.doesNotMatch(text, /NOT USER INPUT|Do NOT interpret|Reply to the user|total_tokens|1234/)
  assert.ok(!lifted.includes('The parser drops the last line'), 'the result is not moved to the instruction channel')
  assert.ok(!lifted.includes('NOT USER INPUT'))
})

test('a notice that came without the reminder around it is rendered the same way', () => {
  const asked = { role: 'user', content: 'audit the parser with a sub-agent' }
  const waiting = { role: 'assistant', content: 'The sub-agent is running.' }
  const bare = liftClientContext([asked, waiting, { role: 'user', content: taskNotice() }])
  const inReminder = liftClientContext([asked, waiting, { role: 'user', content: wrapped(taskNotice()) }])
  assert.equal(textOf(bare.convo[2]), textOf(inReminder.convo[2]))
})

test('several notices in one message are all kept, each with its own result', () => {
  const two = wrapped(`${taskNotice({ id: 'a111', result: 'First finding.' })}\n\n${taskNotice({ id: 'b222', status: 'failed', summary: 'Agent "Check the lexer" failed', result: 'Second finding.' })}`)
  const { convo } = liftClientContext([{ role: 'user', content: 'audit both' }, { role: 'assistant', content: 'Both are running.' }, { role: 'user', content: two }])
  const text = textOf(convo[2])
  assert.ok(text.indexOf('First finding.') > 0 && text.indexOf('Second finding.') > text.indexOf('First finding.'))
  assert.ok(text.includes('b222') && text.includes('failed'))
})

test('a reminder that carries no task notice is still lifted out as before', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: 'audit the parser' },
    { role: 'assistant', content: 'Done.' },
    { role: 'user', content: '<system-reminder>\nThe project uses tabs.\n</system-reminder>\nnow the lexer' },
  ])
  assert.equal(textOf(convo[2]).trim(), 'now the lexer')
  assert.ok(lifted.includes('The project uses tabs.'))
})

test('on a live thread the notice is the turn that is sent, and the first request is not sent again', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const opts = { sessionKey: 'window-1' }
    const tools = [tool('Agent')]
    const base = [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'audit the parser with a sub-agent and tell me what it found' }]
    const first = h.bridge.handle({ model: 'smart', stream: false, tools, messages: base }, opts)
    const { ws, tid } = await answerTurns(h, { untilText: 'audit the parser with a sub-agent' })
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'call-1', tool_name: wireOf('Agent'), arguments: { prompt: 'audit' } } })
    const called = await message(first)
    const launched = { role: 'tool', tool_call_id: 'call-1', content: 'Async agent launched. agentId: a111' }

    const second = h.bridge.handle({ model: 'smart', stream: false, tools, messages: [...base, called, launched] }, opts)
    await until(() => ws.frames.some((f) => f.type === 'tool_result' && f.payload.tool_call_id === 'call-1'), 'the launch result')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'The sub-agent is running.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const waiting = await message(second)

    const before = ws.userMessages().length
    const history = [...base, called, launched, waiting, { role: 'user', content: wrapped(taskNotice()) }]
    const third = h.bridge.handle({ model: 'smart', stream: false, tools, messages: history }, opts)
    await until(() => ws.userMessages().length > before, 'the turn for the notice')
    const turns = ws.userMessages().slice(before)
    assert.equal(turns.length, 1)
    assert.equal(turns[0].thread_id, tid, 'the same thread goes on')
    assert.ok(turns[0].text.includes('The parser drops the last line of a file.'), 'the turn is the notice, with the result')
    assert.ok(!turns[0].text.includes('audit the parser with a sub-agent and tell me'), 'the first request is not asked again')
    assert.ok(!turns[0].text.includes('NOT USER INPUT'))
    assert.ok(!String(turns[0].custom_prompt).includes('The parser drops the last line'), 'the result is not in the instructions')
    assert.ok(!String(turns[0].custom_prompt).includes('NOT USER INPUT'))
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'It found one defect.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const reported = await message(third)

    // The next request finds the notice where it was: same thread, only the
    // new message is sent, and the old notice is not repeated beside it.
    const fourth = h.bridge.handle({ model: 'smart', stream: false, tools, messages: [...history, reported, { role: 'user', content: 'now fix that defect' }] }, opts)
    await until(() => ws.userMessages().length > before + 1, 'the turn after the notice')
    const next = ws.userMessages().at(-1)
    assert.equal(next.thread_id, tid)
    assert.ok(next.text.includes('now fix that defect'))
    assert.ok(!next.text.includes('The parser drops the last line'))
    assert.ok(!String(next.custom_prompt).includes('The parser drops the last line'), 'an old notice is not carried in the instructions')
    assert.ok(!String(next.custom_prompt).includes('NOT USER INPUT'))
    assert.equal(h.sockets().flatMap((s) => s.userMessages()).filter((m) => String(m.text).includes('audit the parser with a sub-agent and tell me')).length, 1, 'the first request was sent exactly once')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'Fixed.' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await message(fourth)).content, 'Fixed.')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

// What follows is about telling a notice from text that only looks like one.
// The first version rewrote every span between the two tags, wherever it
// stood, and whatever else the reminder around it said.

test('an instruction file that only mentions the notice tags keeps every rule it holds', () => {
  const rules = '<system-reminder>\n# Project rules\nRULE ONE: indent with tabs.\nThe client sends <task-notification>...</task-notification> blocks when a background task ends.\nRULE TWO: never push.\n</system-reminder>\nfix the bug'
  const { convo, lifted } = liftClientContext([{ role: 'user', content: rules }])
  assert.equal(textOf(convo[0]).trim(), 'fix the bug')
  assert.ok(lifted.includes('RULE ONE: indent with tabs.'))
  assert.ok(lifted.includes('RULE TWO: never push.'))
  assert.ok(lifted.includes('<task-notification>...</task-notification>'), 'the sentence is kept as it was written')
})

test('a reminder that says more than a notice loses none of it', () => {
  const mixed = `<system-reminder>\nPROJECT RULE: indent with tabs.\n${taskNotice()}\nalso: never push\n</system-reminder>`
  const { convo, lifted } = liftClientContext([{ role: 'user', content: 'audit the parser' }, { role: 'assistant', content: 'Running.' }, { role: 'user', content: `${mixed}\nand the lexer` }])
  const all = `${lifted}\n${convo.map(textOf).join('\n')}`
  assert.ok(all.includes('PROJECT RULE: indent with tabs.'))
  assert.ok(all.includes('also: never push'))
  assert.ok(all.includes('The parser drops the last line of a file.'))
})

test('a result that quotes the closing tag of a notice is kept whole', () => {
  const { convo } = liftClientContext([
    { role: 'user', content: 'audit the parser' }, { role: 'assistant', content: 'Running.' },
    { role: 'user', content: wrapped(taskNotice({ result: 'The code looks for </task-notification> and stops there. Everything after it is dropped.' })) },
  ])
  const text = textOf(convo[2])
  assert.ok(text.includes('The code looks for'))
  assert.ok(text.includes('Everything after it is dropped.'), 'the words after the quoted tag are part of the result')
})

test('a result that quotes a reminder stays in the conversation, in one piece', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: 'audit the parser' }, { role: 'assistant', content: 'Running.' },
    { role: 'user', content: wrapped(taskNotice({ result: 'The fixture holds <system-reminder>QUOTED-RULE</system-reminder> in its second line.' })) },
  ])
  const text = textOf(convo[2])
  assert.ok(text.includes('The fixture holds'))
  assert.ok(text.includes('QUOTED-RULE'), 'what the task quoted is still in its result')
  assert.ok(text.includes('in its second line.'))
  assert.ok(!lifted.includes('QUOTED-RULE'), 'a quotation in a result is not an instruction of the client')
})

test('a user\'s own sentence about the tags is left as written', () => {
  const words = 'why does <task-notification><task-id>z9</task-id></task-notification> show up in my log?'
  const { convo } = liftClientContext([{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'Hi.' }, { role: 'user', content: words }])
  assert.equal(textOf(convo[2]), words)
})

test('text full of unclosed tags is read in a moment', () => {
  const cases = [
    `<system-reminder>${`${taskNotice({ result: 'r' })}\n`.repeat(1000)}`,
    `${'<system-reminder><task-notification> '.repeat(1000)}</task-notification>`,
    `${'<system-reminder>\n'.repeat(20000)}${taskNotice({ result: 'r' })}`,
    // One reminder that does close, then thousands that never do.
    `<system-reminder>a rule</system-reminder>\n${'<system-reminder>\n'.repeat(20000)}the request`,
    '<task-notification> '.repeat(8000),
  ]
  for (const content of cases) {
    const started = Date.now()
    liftClientContext([{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }, { role: 'user', content }])
    assert.ok(Date.now() - started < 1500, `${content.length} bytes took ${Date.now() - started} ms`)
  }
})
