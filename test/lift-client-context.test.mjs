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
import { setInstructions, frameBytes, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

const CODEX_INSTRUCTIONS = '# AGENTS.md instructions for /Users/me/project\n\n<INSTRUCTIONS>\n## Core Rules\n- Always run the tests.\n- Never commit secrets.\n</INSTRUCTIONS>'
const CODEX_ENVIRONMENT = '<environment_context>\n  <cwd>/Users/me/project</cwd>\n  <shell>zsh</shell>\n</environment_context>'

// Codex CLI 0.175 (the version on this machine, live capture 2026-12-20) sends
// the heading with no directory at all: "# AGENTS.md instructions" followed by
// the same <INSTRUCTIONS> body. The gateway joined the environment block
// straight after the closing tag and the user's request after that. With the
// directory required by the old pattern this block stayed in the user message
// and the model answered the rules as an injection ("a block styled as
// 'AGENTS.md instructions' … treating it as untrusted"), before doing the task
// with Quick's own file tools.
const CODEX_CLI_INSTRUCTIONS = '# AGENTS.md instructions\n\n<INSTRUCTIONS>\n## Core Rules\n- Always run the tests.\n</INSTRUCTIONS>'
const CODEX_REMINDER = '<system-reminder>\n<tools>\nDeferred tool namespaces:\n- mcp__concord: Concord coordinates coding agents through five workflow tools.\n</tools>\n</system-reminder>'

test('lifts the Codex CLI instruction block that carries no directory', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${CODEX_CLI_INSTRUCTIONS}${CODEX_ENVIRONMENT}Run the shell command echo CX2 and reply with its output.` },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['Run the shell command echo CX2 and reply with its output.'])
  assert.ok(lifted.includes('Always run the tests.'), 'the instruction file text is lifted')
  assert.ok(lifted.includes('<cwd>/Users/me/project</cwd>'), 'the environment block is lifted')
  assert.ok(!lifted.includes('instructions for undefined'), 'no directory is invented')
})

test('lifts every block of a real Codex CLI request, keeping the request and the tool notice', () => {
  // The full shape the Codex CLI sent: instruction file + environment block +
  // request in one message, then a deferred-tools reminder as the newest user
  // message. The reminder names the client's MCP tools, so it is the client's
  // context; the request must be the only text of the turn.
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${CODEX_CLI_INSTRUCTIONS}${CODEX_ENVIRONMENT}Create notes/c1.txt containing CODEX-ONE using the shell.` },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: CODEX_REMINDER },
  ])

  assert.equal(convo[0].content, 'Create notes/c1.txt containing CODEX-ONE using the shell.')
  assert.ok(!convo.some((m) => String(m.content).includes('AGENTS.md')), 'no instruction file text is left in the conversation')
  assert.ok(!convo.some((m) => String(m.content).includes('<system-reminder>')), 'no reminder tags are left in the conversation')
  assert.ok(lifted.includes('mcp__concord'), 'the tool notice is lifted with the client context')
})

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

test('lifts a block from the request and leaves the turns between it and the first alone', () => {
  // The request carries the client's block at its head as well: the gateway
  // stamps the environment block on the message it forwards, not only on the
  // first one, and a block left there makes the model answer the block.
  const later = { role: 'user', content: `${CODEX_ENVIRONMENT}\n后面这条消息里的环境块` }
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${CODEX_INSTRUCTIONS}\n第一条请求` },
    { role: 'assistant', content: '好的' },
    later,
  ])

  assert.equal(convo.length, 3)
  assert.equal(convo[0].content, '第一条请求')
  assert.equal(convo[2].content, '后面这条消息里的环境块')
  assert.ok(!lifted.includes('后面这条消息'))
})

test('returns the same messages when there is nothing to lift', () => {
  const messages = [{ role: 'user', content: 'ping' }, { role: 'assistant', content: 'pong' }]
  const { convo, lifted } = liftClientContext(messages)

  assert.deepEqual(convo, messages)
  assert.equal(lifted, '')
})

// Claude Code expands a slash command or a skill into the request: a
// <command-message>/<command-name>/<skill-format> part, then the skill's whole
// reference text as the next part (live capture 2026-12-20, 17.8 KB). Left in
// the turn, the model answered the skill template as if it were the request
// ("asked what a file held, it reported on the workflow-authoring skill").
const PAIR = '<command-message>workflow-authoring</command-message>\n<command-name>workflow-authoring</command-name>\n<skill-format>true</skill-format>\n'
const SKILL = '# Workflow authoring reference\n\nA workflow structures work across many agents — to be comprehensive (decompose and cover in parallel), to be confident (independent perspectives and adversarial checks before committing), or to take on scale one context cannot hold.\n\nWhen you do call it, the right move is often hybrid: scout inline first.'
const REMINDER = '<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>'

test('lifts a skill expansion and its reference from the request, keeping the question', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: [
      { type: 'text', text: REMINDER },
      { type: 'text', text: 'What text is in f1.txt? Answer with the text only.\n' },
      { type: 'text', text: PAIR },
      { type: 'text', text: SKILL },
    ] },
  ])

  assert.deepEqual(convo[0].content, [{ type: 'text', text: 'What text is in f1.txt? Answer with the text only.\n' }])
  assert.ok(lifted.includes('Workflow authoring reference'), 'the skill reference is lifted')
  assert.ok(lifted.includes('<command-name>workflow-authoring</command-name>'), 'the pair is lifted with it')
  assert.ok(!convo.some((m) => JSON.stringify(m.content).includes('Workflow authoring')), 'no skill text is left in the turn')
})

test('lifts a skill expansion from an earlier turn as well', () => {
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: [
      { type: 'text', text: 'Create f1.txt with the text ONE-111.\n' },
      { type: 'text', text: PAIR },
      { type: 'text', text: SKILL },
    ] },
    { role: 'assistant', content: '/private/tmp/x/f1.txt' },
    { role: 'user', content: 'What text is in f1.txt?' },
  ])

  assert.deepEqual(convo[0].content, [{ type: 'text', text: 'Create f1.txt with the text ONE-111.\n' }])
  assert.ok(lifted.includes('Workflow authoring reference'))
})

test('lifts a skill expansion the gateway joined onto the request after the words', () => {
  const joined = `Create f1.txt with the text ONE-111.\n${PAIR}${SKILL}`
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${REMINDER}${joined}` },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['Create f1.txt with the text ONE-111.'])
  assert.ok(lifted.includes('Workflow authoring reference'))
  assert.ok(lifted.includes('Codebase and user instructions'), 'the reminder is lifted too')
})

test('keeps a client block that follows a joined skill expansion', () => {
  const joined = `What text is in f1.txt?${PAIR}${SKILL}\n${REMINDER}`
  const { convo, lifted } = liftClientContext([{ role: 'user', content: joined }])

  assert.deepEqual(convo.map((m) => m.content), ['What text is in f1.txt?'])
  assert.ok(lifted.includes('Workflow authoring reference'))
  assert.ok(lifted.includes('Codebase and user instructions'))
})

test('leaves a skill expansion quoted in the middle of a user sentence alone', () => {
  // The client sends an expansion as its own part or at the head of the
  // message. A pair in the middle of a sentence is the user's own words about
  // one, and taking it out would rewrite what the user wrote.
  const text = `I saw ${PAIR} in a log. What is it?`
  const { convo, lifted } = liftClientContext([{ role: 'user', content: text }])

  assert.deepEqual(convo.map((m) => m.content), [text])
  assert.equal(lifted, '')
})

test('takes a reminder off the request of every turn, not only the first message', () => {
  // Claude Code opens each turn with a fresh <system-reminder> (hooks, task
  // notices, the instruction file again) and puts the user's request after
  // it. Lifting only the first message left that reminder as the text of the
  // request, and the model answered the reminder instead of the question
  // (live 2026-12-19: a two-turn session on a second account answered the
  // Concord reminder; the user's question was the last part of the message).
  const reminder = '<system-reminder>\nThe user edited the file NOTES.md.\n</system-reminder>'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: 'write the line' },
    { role: 'assistant', content: 'written' },
    { role: 'user', content: `${reminder}\ntell me the line from memory` },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['write the line', 'written', 'tell me the line from memory'])
  assert.ok(lifted.includes('The user edited the file NOTES.md.'), 'the reminder text is lifted')
})

test('keeps the user request as the request when the reminder follows it in the same message', () => {
  const reminder = '<system-reminder>\nA task notice from the client.\n</system-reminder>'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `写一个 3D 贪吃蛇${reminder}` },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['写一个 3D 贪吃蛇'])
  assert.ok(lifted.includes('A task notice from the client.'))
})

test('takes reminders off every user message, so no turn in the history reads as a notice', () => {
  // Claude Code stamps a reminder on every user message it sends (hooks,
  // notices, the instruction file). A session that came from another model
  // carries them all: left in the history, a turn reads as a notice, and a
  // model continuing the conversation answers the notice instead of the work
  // (live 2026-12-19: a session started on another model, continued on
  // aws-quick, answered the Concord notice instead of the question).
  const reminder = '<system-reminder>\nAn old notice.\n</system-reminder>'
  const middle = { role: 'user', content: `${reminder}\n中间这一句` }
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: '第一条' },
    { role: 'assistant', content: '好的' },
    middle,
    { role: 'assistant', content: '收到' },
    { role: 'user', content: '最后一条' },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['第一条', '好的', '中间这一句', '收到', '最后一条'])
  assert.ok(lifted.includes('An old notice.'))
})

test('drops a middle user message that held nothing but a reminder', () => {
  const reminder = '<system-reminder>\nOnly a notice.\n</system-reminder>'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: '第一条' },
    { role: 'assistant', content: '好的' },
    { role: 'user', content: reminder },
    { role: 'assistant', content: '收到' },
    { role: 'user', content: '最后一条' },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['第一条', '好的', '收到', '最后一条'])
  assert.ok(lifted.includes('Only a notice.'))
})

test('takes a client-context message out of the history by its content, whatever the gateway called it', () => {
  // The gateway turns a `system`-role message between turns into a `user`
  // message (live capture 2026-12-19: a hook notice and "You are powered by
  // the model …" arrived as user turns). The text is the client's context,
  // not the user's words, so the history must not read as if the user had
  // said it.
  const hook = 'PreToolUse:Write hook additional context: [current time] 2026-12-19 23:01:40 Saturday (CST)\n\nPostToolUse:Write hook additional context: Concord: you edited files without a work claim.'
  const powered = 'You are powered by the model aws-quick/smart.'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: 'make the file' },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: hook },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'which two lines are in it' },
    { role: 'user', content: powered },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['make the file', 'done', 'ok', 'which two lines are in it'])
  assert.ok(lifted.includes('you edited files without a work claim'))
  assert.ok(lifted.includes('You are powered by the model aws-quick/smart.'))
})

test('leaves a user sentence that merely mentions a hook alone', () => {
  const said = 'The PreToolUse hook keeps firing on my machine; how do I stop it?'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: said },
  ])
  assert.deepEqual(convo.map((m) => m.content), ['first', 'ok', said])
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

test('the question survives a notice the client sends as its own message after it, and is searched for its head blocks', async () => {
  const { liftClientContext } = await import('../lib/native.mjs')
  const msgs = [
    { role: 'user', content: '<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>' },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: '<system-reminder>\nA task notice from the client.\n</system-reminder>\nSummarize the files' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'b1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'b1', content: 'read ok' },
    { role: 'user', content: '<system-reminder>\nPreToolUse:Write hook additional context: x\n</system-reminder>' },
  ]
  const { convo, lifted } = liftClientContext(msgs)
  const users = convo.filter((m) => m.role === 'user')
  assert.equal(users.length, 1, 'the notice-only message at the end is dropped, the question stays')
  assert.equal(users[0].content, 'Summarize the files', 'the notice in front of the question is lifted with it')
  assert.match(lifted, /A task notice from the client/)
  assert.match(lifted, /PreToolUse:Write hook additional context/)
})

test('a long run keeps the rules whole: of the time and command notices only the newest counts', async () => {
  const { liftClientContext, clientContextBlock } = await import('../lib/native.mjs')
  const note = (text) => ({ role: 'user', content: `<system-reminder>\n${text}\n</system-reminder>` })
  const rules = `# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>\n${'规则一条。\n'.repeat(900)}</INSTRUCTIONS>`
  const messages = [{ role: 'user', content: rules }, note('<multi_agent_role>You are a.</multi_agent_role>'), { role: 'user', content: '修一下' }]
  for (let i = 0; i < 400; i++) {
    messages.push({ role: 'assistant', content: `第 ${i} 步` },
      note(`<current_time_reminder>It is step ${i} UTC.</current_time_reminder>`), note(`<command_sessions>running ${i}</command_sessions>`))
  }
  messages.push({ role: 'assistant', content: '好' }, note('别的提醒甲'), { role: 'assistant', content: '好' }, note('别的提醒乙'))
  const { convo, lifted } = liftClientContext(messages)
  const block = clientContextBlock(lifted)
  assert.equal(block.match(/规则一条。/g).length, 900)
  assert.match(block, /multi_agent_role/)
  assert.ok(block.includes('别的提醒甲') && block.includes('别的提醒乙'))
  assert.deepEqual(lifted.match(/It is step \d+/g), ['It is step 399'])
  assert.deepEqual(lifted.match(/running \d+/g), ['running 399'])
  assert.ok(!JSON.stringify(convo).includes('current_time_reminder'))
})

test('two time notices in one message: the later one counts, the other notices stay in order', async () => {
  const { liftClientContext } = await import('../lib/native.mjs')
  const note = (text) => `<system-reminder>\n${text}\n</system-reminder>`
  const time = (t) => note(`<current_time_reminder>It is ${t} UTC.</current_time_reminder>`)
  const runs = (t) => note(`<command_sessions>${t}</command_sessions>`)
  const pieces = ['先做这个', time('09:00'), runs('running 1'), note('提醒甲'), '改做那个', time('11:30'), runs('none'), note('提醒乙')]
  for (const content of [pieces.join('\n\n'), pieces.map((text) => ({ type: 'text', text })), pieces.slice(1).join('\n\n')]) {
    const { lifted } = liftClientContext([{ role: 'user', content: '开始' }, { role: 'assistant', content: '好' }, { role: 'user', content }])
    assert.deepEqual(lifted.match(/\d\d:\d\d/g), ['11:30'])
    assert.deepEqual(lifted.match(/running 1|none/g), ['none'])
    assert.ok(lifted.indexOf('提醒甲') >= 0 && lifted.indexOf('提醒甲') < lifted.indexOf('提醒乙'))
  }
})
