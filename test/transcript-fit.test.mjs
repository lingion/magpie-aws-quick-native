// What a clipped transcript keeps: small tool results whole, a marker wherever
// messages were left out, and no character cut in half.
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderTranscript, renderDelta, capMiddle, byteLen } from '../lib/translate.mjs'

const MAX = 56_000
const call = { role: 'assistant', content: 'reading', tool_calls: [{ id: 'c9', function: { name: 'exec', arguments: '{}' } }] }
const long = () => {
  const out = [{ role: 'user', content: 'task' }]
  for (let i = 0; i < 40; i++) out.push({ role: 'assistant', content: `step ${i} ${'x'.repeat(2000)}` }, { role: 'user', content: `next ${i}` })
  return out
}

test('a small tool result survives when the conversation text alone is too long', () => {
  const text = renderTranscript([...long(), call, { role: 'tool', tool_call_id: 'c9', content: 'exit code 1' }], '', { maxBytes: MAX })
  assert.ok(text.includes('exit code 1'))
  assert.ok(byteLen(text) <= MAX)
})

test('a large newest tool result keeps its beginning and end when the text alone is too long', () => {
  const content = `FIRST LINE\n${'line of file\n'.repeat(3000)}LAST LINE`
  const text = renderTranscript([...long(), call, { role: 'tool', tool_call_id: 'c9', content }], '', { maxBytes: MAX })
  assert.ok(text.includes('FIRST LINE') && text.includes('LAST LINE'))
  assert.ok(byteLen(text) <= MAX)
})

test('the biggest results are shrunk and the small ones stay whole', () => {
  const messages = [{ role: 'user', content: 'go' }, call,
    { role: 'tool', tool_call_id: 'a', content: 'ok-small' },
    { role: 'tool', tool_call_id: 'b', content: 'y'.repeat(100_000) },
    { role: 'user', content: 'q'.repeat(MAX) }]
  const text = renderTranscript(messages, '', { maxBytes: MAX })
  assert.ok(text.includes('ok-small'))
})

test('the model is told how many earlier messages were left out', () => {
  for (const messages of [
    [{ role: 'assistant', content: 'A'.repeat(50_000) }, { role: 'user', content: 'B'.repeat(20_000) }, { role: 'user', content: 'go' }],
    [{ role: 'user', content: `ORIGINAL TASK ${'y'.repeat(60_000)}` }, { role: 'user', content: 'go' }],
  ]) {
    const stats = {}
    const text = renderTranscript(messages, '', { maxBytes: MAX, stats, collectDropped: true })
    assert.ok(stats.droppedBlocks.length > 0)
    assert.ok(text.includes(`[${stats.droppedBlocks.length} earlier message(s) omitted]`), text.slice(0, 80))
    assert.ok(byteLen(text) <= MAX)
  }
})

test('a follow-up turn that leaves messages out says so once', () => {
  const delta = [{ role: 'user', content: 'a'.repeat(40_000) }, { role: 'user', content: 'b'.repeat(40_000) }, { role: 'user', content: 'go' }]
  const text = renderDelta(delta, { maxBytes: 20_000 })
  assert.equal(text.match(/earlier message\(s\) omitted/g)?.length, 1)
})

test('clipping never leaves half an emoji behind', () => {
  for (let n = 600; n < 640; n++) assert.ok(capMiddle(`a${'😀'.repeat(2000)}`, n).isWellFormed(), `cap ${n}`)
})
