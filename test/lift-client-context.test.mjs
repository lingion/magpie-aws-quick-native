// Regression checks for the client's own instruction file reaching Quick as
// user text. Codex and Claude Code put AGENTS.md / CLAUDE.md and the
// environment block at the head of the first user message; Quick reads a user
// message that carries instruction-shaped text as a prompt injection and then
// refuses to call the client's tools. The bridge must move those blocks into
// the application instruction channel and leave only the user's request as
// conversation text.
import test from 'node:test'
import assert from 'node:assert/strict'
import { liftClientContext, composeSystemText, CLIENT_CONTEXT_HEAD } from '../lib/native.mjs'
import { setInstructions, frameBytes, UPSTREAM_TEXT_LIMIT } from 'magpie-aws-quick/lib/translate.mjs'

const CODEX_INSTRUCTIONS = '# AGENTS.md instructions for /Users/me/project\n\n<INSTRUCTIONS>\n## Core Rules\n- Always run the tests.\n- Never commit secrets.\n</INSTRUCTIONS>'
const CODEX_ENVIRONMENT = '<environment_context>\n  <cwd>/Users/me/project</cwd>\n  <shell>zsh</shell>\n</environment_context>'

test('removes the Codex instruction file and environment block from the first user message', () => {
  const first = `${CODEX_INSTRUCTIONS}\n${CODEX_ENVIRONMENT}\n请优化 README`
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: first },
    { role: 'user', content: '再说一句' },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['请优化 README', '再说一句'])
  assert.ok(lifted.includes('Always run the tests.'), 'the instruction file text is lifted')
  assert.ok(lifted.includes('<cwd>/Users/me/project</cwd>'), 'the environment block is lifted')
  assert.ok(!convo.some((m) => String(m.content).includes('AGENTS.md')), 'no instruction file text is left in the conversation')
})

test('removes the instruction parts when the message content is an array of text parts', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: [
      { type: 'input_text', text: CODEX_INSTRUCTIONS },
      { type: 'input_text', text: CODEX_ENVIRONMENT },
      { type: 'input_text', text: '请优化 README' },
    ] },
  ])

  assert.equal(convo.length, 1)
  assert.deepEqual(convo[0].content, [{ type: 'input_text', text: '请优化 README' }])
  assert.ok(lifted.includes('Never commit secrets.'))
})

test('drops the first user message when nothing but instruction blocks was in it', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${CODEX_INSTRUCTIONS}\n${CODEX_ENVIRONMENT}` },
    { role: 'user', content: '请优化 README' },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['请优化 README'])
  assert.ok(lifted.includes('AGENTS.md'))
})

test('removes the Claude Code system reminder that carries the project instruction file', () => {
  const reminder = '<system-reminder>\nContents of /Users/me/project/CLAUDE.md (project instructions, checked into the codebase):\n\n# CLAUDE.md\n- Use the dedicated tools.\n</system-reminder>'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${reminder}\n帮我看看这个文件` },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['帮我看看这个文件'])
  assert.ok(lifted.includes('Use the dedicated tools.'))
})

test('lifts the blocks when the gateway joined the text parts without a separator', () => {
  // The Magpie gateway concatenates the text parts of one message with
  // nothing between them, so a closing tag is followed straight away by the
  // next block or by the user's own words.
  const joined = `${CODEX_INSTRUCTIONS}${CODEX_ENVIRONMENT}请优化 README`
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: joined },
    { role: 'user', content: '再说一句' },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['请优化 README', '再说一句'])
  assert.ok(lifted.includes('Always run the tests.'), 'the instruction file text is lifted')
  assert.ok(lifted.includes('<cwd>/Users/me/project</cwd>'), 'the environment block is lifted')
  assert.ok(!convo.some((m) => String(m.content).includes('INSTRUCTIONS')), 'no instruction file text is left in the conversation')
})

test('lifts a system reminder that is followed straight away by the user request', () => {
  const reminder = '<system-reminder>\nContents of /Users/me/project/CLAUDE.md (project instructions, checked into the codebase):\n\n# CLAUDE.md\n- Use the dedicated tools.\n</system-reminder>'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${reminder}帮我看看这个文件` },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['帮我看看这个文件'])
  assert.ok(lifted.includes('Use the dedicated tools.'))
})

test('lifts the blocks from an array of parts joined without a separator', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: [
      { type: 'text', text: CODEX_INSTRUCTIONS },
      { type: 'text', text: CODEX_ENVIRONMENT },
      { type: 'text', text: '请优化 README' },
    ] },
  ])

  assert.deepEqual(convo[0].content, [{ type: 'text', text: '请优化 README' }])
  assert.ok(lifted.includes('Never commit secrets.'))
})

test('leaves a block that is not at the head of the message alone', () => {
  const text = `这是我的问题：\n${CODEX_ENVIRONMENT}\n请回答`
  const { convo, lifted } = liftClientContext([{ role: 'user', content: text }])

  assert.deepEqual(convo.map((m) => m.content), [text])
  assert.equal(lifted, '')
})

test('leaves later user messages and the rest of the conversation untouched', () => {
  const later = { role: 'user', content: `${CODEX_ENVIRONMENT}\n后面这条消息里的环境块不动` }
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${CODEX_INSTRUCTIONS}\n第一条请求` },
    { role: 'assistant', content: '好的' },
    later,
  ])

  assert.equal(convo.length, 3)
  assert.equal(convo[0].content, '第一条请求')
  assert.equal(convo[2], later)
  assert.ok(!lifted.includes('后面这条消息'))
})

test('returns the same messages when there is nothing to lift', () => {
  const messages = [{ role: 'user', content: 'ping' }, { role: 'assistant', content: 'pong' }]
  const { convo, lifted } = liftClientContext(messages)

  assert.deepEqual(convo, messages)
  assert.equal(lifted, '')
})

test('keeps a very long instruction file inside a frame that also carries a 150 KB system text', () => {
  const lifted = `HEAD-MARKER\n${'instruction '.repeat(2000)}\nTAIL-MARKER`
  const system = composeSystemText('S'.repeat(150 * 1024), lifted)
  const payload = { text: '请优化 README', outpostId: 'outpost' }
  const routing = 'R'.repeat(28 * 1024)

  setInstructions(payload, system, routing, 'thread-1')

  assert.ok(frameBytes('thread-1', payload) <= UPSTREAM_TEXT_LIMIT, 'the frame stays under the upstream limit')
  assert.ok(payload.custom_prompt.includes('HEAD-MARKER'), 'the head of the instruction file survives the clip')
  assert.ok(payload.custom_prompt.includes('TAIL-MARKER'), 'the tail of the instruction file survives the clip')
  assert.ok(payload.custom_prompt.startsWith(routing), 'the tool routing still comes first')
  assert.ok(payload.custom_prompt.includes(CLIENT_CONTEXT_HEAD), 'the lifted block is labelled')
})
