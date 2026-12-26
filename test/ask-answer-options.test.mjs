// The answer of a question dialog reaches the thread together with the options
// the dialog offered. A client's answer names only the label that was picked
// ("all three"), which says nothing to a thread that no longer holds the turn
// in which the choice was written.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createAskMemo, restoreAsked } from '../lib/ask.mjs'

const call = (name, args, id = 'call_quickask_0123456789abcdef0123') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const turn = (c, result) => [
  { role: 'user', content: 'go' },
  { role: 'assistant', content: 'Three things are left.', tool_calls: [c] },
  { role: 'tool', tool_call_id: c.id, content: result },
]
const answerOf = (c, result) => restoreAsked(turn(c, result), createAskMemo()).messages.at(-1)

const NEXT = {
  question: 'What next?',
  header: 'Next',
  multiSelect: false,
  options: [
    { label: 'Rerun the import', description: 'Run the failed import once more' },
    { label: 'Trace the theme', description: 'Find why the dark theme was not applied' },
    { label: 'All three', description: 'Do each of them, in this order' },
  ],
}

test('the answer of a dialog names every option it offered, label and description', () => {
  const m = answerOf(call('AskUserQuestion', { questions: [NEXT] }), 'Your questions have been answered: "What next?"="All three". You can now continue with these answers in mind.')
  assert.equal(m.role, 'user')
  assert.match(m.content, /^Shown in the question dialog:\ndecision_1: What next\?/)
  for (const o of NEXT.options) {
    assert.ok(m.content.includes(o.label), `label "${o.label}" is in the message`)
    assert.ok(m.content.includes(o.description), `description of "${o.label}" is in the message`)
  }
  // What the client said stays as it was, after the options.
  assert.ok(m.content.indexOf('Rerun the import') < m.content.indexOf('What the dialog returned:'))
  assert.match(m.content, /What the dialog returned:\nYour questions have been answered: "What next\?"="All three"\./)
})

test('each question of a dialog keeps its own options', () => {
  const other = { question: 'Which store?', options: [{ label: 'Redis', description: 'In memory' }, { label: 'SQLite', description: 'On disk' }] }
  const m = answerOf(call('request_user_input', { questions: [NEXT, other] }), '{"answers":{"a":{"answers":["All three"]},"b":{"answers":["SQLite"]}}}')
  const first = m.content.indexOf('decision_1: What next?')
  const second = m.content.indexOf('decision_2: Which store?')
  assert.ok(first >= 0 && second > first)
  // An option stands under its own question.
  assert.ok(m.content.indexOf('Trace the theme') > first && m.content.indexOf('Trace the theme') < second)
  assert.ok(m.content.indexOf('On disk') > second)
})

test('options given as plain strings, and a description that repeats the label, are listed once', () => {
  const plain = answerOf(call('ask_question', { questions: [{ question: 'Which store?', options: ['Redis', 'SQLite'], is_multi_select: false }] }), 'Redis')
  assert.match(plain.content, /decision_1: Which store\?\n {2}- Redis\n {2}- SQLite\n/)
  const same = answerOf(call('AskUserQuestion', { questions: [{ question: 'Which store?', options: [{ label: 'Redis', description: 'Redis' }, { label: 'SQLite', description: '' }] }] }), 'Redis')
  assert.match(same.content, /decision_1: Which store\?\n {2}- Redis\n {2}- SQLite\n/)
})

test('a dialog that was a form lists the options of the form', () => {
  const html = '<form><fieldset><legend>Which store?</legend><label><input type="radio" name="decision_1" value="Redis"> Redis — Fast &amp; in memory</label><label><input type="radio" name="decision_1" value="SQLite"> SQLite — On disk</label></fieldset></form>'
  const m = answerOf(call('ask', { html }), 'decision_1=SQLite')
  assert.ok(m.content.includes('Redis') && m.content.includes('Fast & in memory') && m.content.includes('On disk'), m.content)
})

test('a question without options reads as before', () => {
  const m = answerOf(call('AskUserQuestion', { questions: [{ question: 'Which port?' }] }), '8080')
  assert.equal(m.content, 'Shown in the question dialog:\ndecision_1: Which port?\n\nWhat the dialog returned:\n8080')
})

test('a dialog the client could not show says nothing about options', () => {
  const m = answerOf(call('request_user_input', { questions: [NEXT] }), 'request_user_input can only be used by the root thread')
  assert.match(m.content, /could not show the question dialog/)
  assert.doesNotMatch(m.content, /Rerun the import/)
})
