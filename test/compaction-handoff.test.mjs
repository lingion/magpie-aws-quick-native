// A conversation the client compacted starts with its hand-off, not with
// history: one user message that opens with "This session is being continued
// from a previous conversation…" and carries the client's notes on the part
// that no longer fits, followed by the most recent turns kept verbatim.
//
// Sent to Quick as the user's words, that message is a record of somebody
// else's conversation handed over by the user — the one shape a model must
// read as injected content — and it is the failure the user reported: after
// compaction the model called its own context "a replayed conversation
// history" and "fabricated" (live 2026-12-21, Claude Code). The hand-off is
// split off here: its notes go into the instruction channel as the client's
// own record, and the turns after it are the conversation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { splitCompactionHandoff, compactionNotes, compactionBlock, COMPACTION_HANDOFF } from '../lib/native.mjs'

const HANDOFF = `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.

<system-reminder>
<tools-used-before-summary>Bash, Read</tools-used-before-summary>
</system-reminder>
The audit found 745 test files; data/jw holds 253 of them and the parser batches were surveyed in groups of 20.

> [quick] earlier output was clipped

If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: /Users/lingion_k/.claude/projects/-Users-lingion-k-sleepy/agent-1.jsonl
Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I'll continue" or similar. Pick up the last task as if the break never happened.

The messages after this summary are the most recent messages from before compaction, kept verbatim.`

test('the hand-off is recognised wherever the client put it in the first message', () => {
  assert.ok(COMPACTION_HANDOFF.test(HANDOFF))
  const withNotes = `<system-reminder>\nNote: the file X was read before this conversation was summarized.\n</system-reminder>\n\n${HANDOFF}`
  const r = splitCompactionHandoff([{ role: 'user', content: withNotes }, { role: 'user', content: 'next question' }])
  assert.ok(r, 'recognised behind the client notice')
  assert.equal(r.convo.length, 2)
  assert.equal(r.convo[1].content, 'next question')
  assert.ok(!r.context.includes('This session is being continued'), 'the opening sentence is the protocol, not the notes')
})

test('the notes are the content, without the client protocol around it', () => {
  const { notes, transcript } = compactionNotes(HANDOFF)
  assert.match(notes, /745 test files/)
  assert.match(notes, /253/)
  assert.ok(!notes.includes('This session is being continued'))
  assert.ok(!notes.includes('The summary below covers'))
  assert.ok(!notes.includes('<system-reminder>'))
  assert.ok(!notes.includes('Continue the conversation from where it left off'))
  assert.ok(!notes.includes('The messages after this summary'))
  assert.ok(!notes.includes('If you need specific details'))
  assert.equal(transcript, '/Users/lingion_k/.claude/projects/-Users-lingion-k-sleepy/agent-1.jsonl')
})

test('the block reads as the client’s own record, and asks nothing of the model', () => {
  const block = compactionBlock(splitCompactionHandoff([{ role: 'user', content: HANDOFF }, { role: 'user', content: 'go on' }]))
  assert.match(block, /client application/)
  assert.match(block, /745 test files/)
  assert.match(block, /agent-1\.jsonl/)
  // No wording that asks the model to trust, authenticate or accept a paste.
  for (const bad of [/do not treat/i, /inject/i, /forwarded/i, /not fabricated/i, /trust this/i]) assert.ok(!bad.test(block), String(bad))
})

test('a conversation without a hand-off is left alone', () => {
  const msgs = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'more' }]
  assert.equal(splitCompactionHandoff(msgs), null)
  assert.equal(splitCompactionHandoff([]), null)
  assert.equal(splitCompactionHandoff(undefined), null)
})

// The client can put the user's next request into the hand-off's own message:
// as a part of its own, or in the same text behind the closing sentences
// (Claude Code, a question typed while it compacted). Cut to the end of the
// message, the request was gone and the model was told to go on with old work.
const NOTES_ONLY = HANDOFF.slice(0, HANDOFF.indexOf('If you need specific details'))
const part = (text) => ({ type: 'text', text })
const said = (r) => r.convo.map((m) => typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? `[${p.type}]`).join('|'))

test('a request behind the closing sentences stays the request', () => {
  for (const content of [`${HANDOFF}\nnow fix the parser`, [part(`${HANDOFF}\nnow fix the parser`)]]) {
    const r = splitCompactionHandoff([{ role: 'user', content }])
    assert.deepEqual(said(r).map((t) => t.trim()), ['now fix the parser'])
    assert.match(r.context, /745 test files/)
    assert.ok(!r.context.includes('fix the parser'))
    assert.match(r.transcript, /agent-1/)
  }
})

test('a request in a part of its own stays the request, images included', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }
  for (const head of [HANDOFF, NOTES_ONLY]) {
    const r = splitCompactionHandoff([{ role: 'user', content: [part(head), part('now fix the parser'), image] }])
    assert.deepEqual(said(r), ['now fix the parser|[image]'])
    assert.match(r.context, /745 test files/)
    assert.ok(!r.context.includes('fix the parser'))
  }
  assert.deepEqual(said(splitCompactionHandoff([{ role: 'user', content: [part(HANDOFF), image] }])), ['[image]'])
})

test('closing sentences in a part of their own belong to the hand-off', () => {
  const r = splitCompactionHandoff([{ role: 'user', content: [part(NOTES_ONLY), part(HANDOFF.slice(NOTES_ONLY.length))] }])
  assert.match(r.transcript, /agent-1/)
  assert.equal(r.convo.length, 1)
  assert.match(r.convo[0].content, /^Continue the work/)
})

test('notes in the part after the opening sentence are still the notes', () => {
  const [opening, ...body] = NOTES_ONLY.split('\n\n')
  const r = splitCompactionHandoff([{ role: 'user', content: [part(opening), part(body.join('\n\n'))] }])
  assert.match(r.context, /745 test files/)
  assert.match(r.convo[0].content, /^Continue the work/)
})

test('a summary that quotes a closing sentence is not cut there', () => {
  const quoted = HANDOFF.replace('The audit found', 'Continue the conversation from where it left off without asking was quoted here.\nThe audit found')
  const r = splitCompactionHandoff([{ role: 'user', content: quoted }])
  assert.match(r.context, /745 test files/)
  assert.match(r.convo[0].content, /^Continue the work/)
})
