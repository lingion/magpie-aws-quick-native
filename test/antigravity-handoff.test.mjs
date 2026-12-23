// Antigravity's compaction hand-off.
//
// After compacting, Antigravity sends one user message: a <CONTEXT_SUMMARY>
// block and nothing else (live 2026-12-23). The block was lifted into the
// instruction channel as client context, the conversation was left with no
// message at all, and the model answered "请问需要我做什么?".
//
// Locks: the summary travels as session notes, and the request that reaches
// the model always has a user turn, the same one on every later request.
import test from 'node:test'
import assert from 'node:assert/strict'
import { splitCompactionHandoff, liftClientContext, compactionBlock } from '../lib/native.mjs'

const NOTES = 'The following is a summary of the conversation history that has been truncated to fit within the context window:\n\n# User Requests\n1. fix the parser\n\n<summary>\n## 1. Task Overview\nParser half done.\n</summary>'
const SUMMARY = `<CONTEXT_SUMMARY>\n${NOTES}\n</CONTEXT_SUMMARY>`
const user = (content) => ({ role: 'user', content })
const assistant = (content) => ({ role: 'assistant', content })
const prepare = (messages) => {
  const handoff = splitCompactionHandoff(messages)
  const { convo, lifted } = liftClientContext(handoff ? handoff.convo : messages)
  return { handoff, lifted, convo }
}

test('a summary alone becomes session notes and a request to continue', () => {
  const { handoff, convo } = prepare([user(SUMMARY)])
  assert.match(compactionBlock(handoff), /fix the parser[\s\S]*Parser half done/)
  assert.ok(!compactionBlock(handoff).includes('CONTEXT_SUMMARY'))
  assert.equal(convo.length, 1)
  assert.equal(convo[0].role, 'user')
  assert.match(convo[0].content, /continue/i)
})

test('content parts are read like plain text', () => {
  const { handoff, convo } = prepare([user([{ type: 'text', text: SUMMARY }])])
  assert.match(handoff.context, /fix the parser/)
  assert.equal(convo.length, 1)
})

test('the next request starts with the same turns', () => {
  const first = prepare([user(SUMMARY)]).convo
  const next = prepare([user(SUMMARY), assistant('on it'), user('<USER_REQUEST>\nand the tests\n</USER_REQUEST>')]).convo
  assert.deepEqual(next.slice(0, 1), first)
  assert.equal(next.length, 3)
})

test('a request after the summary stays the request', () => {
  const merged = prepare([user(`${SUMMARY}\n<USER_REQUEST>\nand the tests\n</USER_REQUEST>`)]).convo
  assert.equal(merged.length, 1)
  assert.match(merged[0].content, /and the tests/)
  const apart = prepare([user(SUMMARY), user('and the tests')]).convo
  assert.deepEqual(apart, [user('and the tests')])
})

test('messages in front of the summary are kept', () => {
  const { convo } = prepare([user('hello'), assistant('hi'), user(SUMMARY), user('go')])
  assert.deepEqual(convo.map((m) => m.content), ['hello', 'hi', 'go'])
})

test('a question about the tag is not a hand-off', () => {
  assert.equal(splitCompactionHandoff([user('what does <CONTEXT_SUMMARY>x</CONTEXT_SUMMARY> mean?')]), null)
})

test('Claude Code: a hand-off with nothing behind it still has a request', () => {
  const text = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nnotes here'
  for (const head of ['', '<system-reminder>\na file was read\n</system-reminder>\n\n']) {
    const { convo } = prepare([user(head + text)])
    assert.equal(convo.length, 1)
    assert.match(convo[0].content, /continue/i)
  }
})

test('lifting never takes the only request away', () => {
  const only = user('<project_context>\nfix the parser\n</project_context>')
  const { convo, lifted } = liftClientContext([only])
  assert.deepEqual(convo, [only])
  assert.equal(lifted, '')
})

test('a first message that is all client context stays the same on every request', () => {
  const skill = user('<project_context>\nfix the parser\n</project_context>')
  const first = prepare([skill]).convo
  assert.deepEqual(first, [skill])
  assert.deepEqual(prepare([skill, assistant('on it'), user('and the tests')]).convo, [skill, assistant('on it'), user('and the tests')])
  assert.deepEqual(prepare([user('<project_context>\nrules\n</project_context>'), skill, assistant('on it'), user('go')]).convo.slice(0, 1), first)
})

test('a client notice in front of the summary does not hide it', () => {
  const { handoff, convo } = prepare([user(`<system-reminder>\nr\n</system-reminder>\n${SUMMARY}`)])
  assert.match(handoff.context, /Parser half done/)
  assert.deepEqual(convo.map((m) => m.content.slice(0, 17)), ['Continue the work'])
})

test('an unclosed summary block is read quickly', () => {
  const t = Date.now()
  splitCompactionHandoff([user(`<CONTEXT_SUMMARY>\n${'\n'.repeat(50_000)}x`)])
  assert.ok(Date.now() - t < 200, `${Date.now() - t} ms`)
})

test('a context block on a later turn is out of it on every request', () => {
  const X = '<project_context>\nrules\n</project_context>'
  for (const start of [[user('q')], [user(SUMMARY)]]) {
    const turns = [...start, assistant('x'), user(`${X}\nq2`)]
    const first = prepare(turns).convo
    const next = prepare([...turns, assistant('ans'), user('next')]).convo
    assert.deepEqual(next.slice(0, first.length), first)
  }
})
