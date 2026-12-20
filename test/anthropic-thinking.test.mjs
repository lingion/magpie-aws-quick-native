// Thinking has to survive the Anthropic shim in both directions.
//
// Live 2026-12-20, Claude Code 2.1.346 against the isolated server: every turn
// streamed zero thinking blocks even though Quick sent thinking_delta events.
// Two drops caused it, one on each side of the shim:
//   - request: Claude Code sends its level in output_config.effort and the
//     translation to Chat Completions did not carry it, so the bridge ran the
//     server default and Quick produced no reasoning;
//   - response: the bridge streams reasoning as `reasoning_content`, the shim
//     read only `content`, so Claude Code received no thinking block at all.
// A thinking block in an assistant message is also the model's own reasoning
// from an earlier turn and must be sent back as reasoning_content, or the
// history reads as one whose reasoning was stripped.
import test from 'node:test'
import assert from 'node:assert/strict'
import { toOpenAI, handleMessages } from '../lib/anthropic.mjs'

const sse = (frames) => new Response(
  frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n',
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
)

const readAll = async (res) => {
  const text = await res.text()
  return text.split('\n\n').filter(Boolean).map((frame) => {
    const line = frame.split('\n').find((l) => l.startsWith('data: '))
    return JSON.parse(line.slice(6))
  })
}

test('output_config.effort reaches the bridge', () => {
  const oa = toOpenAI({
    model: 'aws-quick/advanced',
    output_config: { effort: 'xhigh' },
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.deepEqual(oa.output_config, { effort: 'xhigh' })
})

test('an assistant thinking block is sent back as reasoning_content', () => {
  const oa = toOpenAI({
    model: 'aws-quick/advanced',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'I should list the tests first.' }, { type: 'text', text: 'On it.' }] },
      { role: 'user', content: 'second' },
    ],
  })
  const a = oa.messages.find((m) => m.role === 'assistant')
  assert.equal(a.content, 'On it.')
  assert.equal(a.reasoning_content, 'I should list the tests first.')
})

test('streamed reasoning becomes a thinking block before the text', async () => {
  const upstream = async () => sse([
    { choices: [{ delta: { role: 'assistant', reasoning_content: 'Reading ' } }] },
    { choices: [{ delta: { reasoning_content: 'the layout first.' } }] },
    { choices: [{ delta: { content: 'Done.' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ])
  const frames = await readAll(await handleMessages(
    { model: 'aws-quick/advanced', stream: true, messages: [{ role: 'user', content: 'go' }] },
    upstream,
  ))
  const starts = frames.filter((f) => f.type === 'content_block_start')
  assert.deepEqual(starts.map((f) => f.content_block.type), ['thinking', 'text'])
  assert.deepEqual(starts.map((f) => f.index), [0, 1])
  const thinking = frames
    .filter((f) => f.type === 'content_block_delta' && f.delta.type === 'thinking_delta')
    .map((f) => f.delta.thinking)
    .join('')
  assert.equal(thinking, 'Reading the layout first.')
  const text = frames
    .filter((f) => f.type === 'content_block_delta' && f.delta.type === 'text_delta')
    .map((f) => f.delta.text)
    .join('')
  assert.equal(text, 'Done.')
})

test('a non-streamed reply carries its reasoning as a thinking block', async () => {
  const upstream = async () => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', reasoning_content: 'Weighing the options.', content: 'Answer.' }, finish_reason: 'stop' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const res = await handleMessages(
    { model: 'aws-quick/advanced', messages: [{ role: 'user', content: 'go' }] },
    upstream,
  )
  const body = await res.json()
  assert.deepEqual(body.content.map((b) => b.type), ['thinking', 'text'])
  assert.equal(body.content[0].thinking, 'Weighing the options.')
  assert.equal(body.content[1].text, 'Answer.')
})
