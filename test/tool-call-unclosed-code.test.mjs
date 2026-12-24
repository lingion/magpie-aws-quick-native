// Code that Markdown has already ended, or never opened, must not hide a real call.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHonestJsonParser, createToolCallParser } from '../lib/tools.mjs'

const TAG = '<tool_call>{"name":"shell","arguments":{"cmd":"ls"}}</tool_call>'
const OBJ = '{"status":"need_tool","calls":[{"name":"shell","input":{"cmd":"ls"}}]}'
const PARSERS = { json: () => createHonestJsonParser({ isKnownTool: () => true }), tag: createToolCallParser }

function run(make, answer, size) {
  const parser = make()
  let text = ''
  const calls = []
  for (let i = 0; i < answer.length; i += size) {
    const r = parser.push(answer.slice(i, i + size))
    text += r.text
    calls.push(...r.calls)
  }
  const end = parser.end()
  return { text: text + end.text, calls: [...calls, ...end.calls.filter((c) => !calls.includes(c))] }
}

// The same result fed whole, in pieces and one character at a time.
function check(make, answer, calls, text) {
  for (const size of [1, 7, 10000]) {
    const got = run(make, answer, size)
    assert.equal(got.calls.length, calls, `${JSON.stringify(answer)} in chunks of ${size}`)
    if (text !== undefined) assert.equal(got.text, text, `${JSON.stringify(answer)} in chunks of ${size}`)
  }
}

const ENDED = {
  'a quoted fence left open, after a blank line': ['> ```\n> npm test\n\nNow I run it.\n', TAG],
  'a quoted fence left open, on the next line': ['> ```\n> npm test\n', TAG],
  'a doubly quoted fence left open': ['> > ```\n> > npm test\n> Back one level.\n> ', TAG],
  'a fence on a list item left open': ['- ```\n  npm test\n\nNow I run it.\n', TAG],
  'a fence inside a list item left open': ['1. Run:\n\n   ```\n   npm test\n\nNow I run it.\n', TAG],
  'a quoted fence closed without the quote mark': ['> ```\n> npm test\n```\n', TAG],
}

const STILL_OPEN = {
  'a quoted fence': `> \`\`\`\n> ${TAG}\n> \`\`\`\nDone.`,
  'a quoted fence with a bare quote line': `> \`\`\`\n> a\n>\n> ${TAG}\n> \`\`\`\nDone.`,
  'a list fence with a blank line in it': `- \`\`\`\n  a\n\n  ${TAG}\n  \`\`\`\nDone.`,
  'a fence at the margin with a blank line in it': `- item\n\`\`\`\na\n\nb\n${TAG}\n\`\`\`\nDone.`,
  'an unquoted fence holding quoted lines': `\`\`\`\n> a\n\n${TAG}\n\`\`\`\nDone.`,
}

for (const [kind, make] of Object.entries(PARSERS)) {
  for (const [where, [before, call]] of Object.entries(ENDED)) {
    test(`${kind} parser: a call after ${where} is run`, () => check(make, `${before}${call}\n`, 1))
  }
  for (const [where, answer] of Object.entries(STILL_OPEN)) {
    test(`${kind} parser: a call shown inside ${where} stays text`, () => check(make, answer, 0, answer))
  }
}

test('json parser: a json block after a quoted fence left open is run', () => {
  check(PARSERS.json, `> \`\`\`\n> npm test\n\`\`\`json\n${OBJ}\n\`\`\``, 1)
})

// A run of backticks opens a span only when a run of the same length closes it.
const UNPAIRED = {
  'one backtick on the same line': ['Press the ` key. ', '\n'],
  'one backtick at the end of the reply': ['Press the ` key. ', ''],
  'two backticks closed by none of that length': ['Type `` then ` here. ', '\n'],
  'a backtick paired only on a later line': ['Press the ` key. ', '\nThen run `ls`.\n'],
  'one backtick on the line before': ['Press the ` key.\nNow: ', ' done\n'],
}

const SPANS = {
  'a span around the whole block': `Write \`${TAG}\` in the docs.`,
  'a span that closes further along the line': `Write \`${TAG} like so\` in the docs.`,
  'a span around the bare tag': 'Wrap it in `<tool_call>` tags.',
  'a span opened after an unpaired run of another length': `Type \`\` or \`${TAG}\` here.`,
  'a span around a block written over several lines': 'Write `<tool_call>\n{"name":"shell","arguments":{"cmd":"ls"}}\n</tool_call>` there.',
  'a span at the very end of the reply': `\`${TAG}\``,
}

for (const [kind, make] of Object.entries(PARSERS)) {
  for (const [where, [before, after]] of Object.entries(UNPAIRED)) {
    test(`${kind} parser: a call after ${where} is run`, () => check(make, `${before}${TAG}${after}`, 1))
  }
  for (const [where, answer] of Object.entries(SPANS)) {
    test(`${kind} parser: ${where} stays text`, () => check(make, answer, 0, answer))
  }
  test(`${kind} parser: an unpaired backtick does not hide a call whose arguments hold one`, () => {
    check(make, 'Press the ` key. <tool_call>{"name":"shell","arguments":{"cmd":"echo `date`"}}</tool_call>\n', 1)
  })
}

test('tag parser: the call is returned as soon as its line ends', () => {
  const parser = createToolCallParser()
  assert.equal(parser.push(`Press the \` key. ${TAG}\n`).calls.length, 1)
})

test('json parser: a need_tool object after an unpaired backtick is run', () => {
  check(PARSERS.json, `Press the \` key. ${OBJ}\n`, 1)
  check(PARSERS.json, `Press the \` key. ${OBJ}`, 1)
})

// A call held behind an unpaired backtick must not be read again for every chunk.
for (const [kind, make] of Object.entries(PARSERS)) {
  test(`${kind} parser: a large call held after an unpaired backtick does not stall the stream`, () => {
    const call = `<tool_call>{"name":"write","arguments":{"content":"${'x'.repeat(300_000)}"}}</tool_call>\n`
    const time = (head) => {
      const started = performance.now()
      assert.equal(run(make, head + call, 40).calls.length, 1)
      return performance.now() - started
    }
    const plain = time('Now I write it. ')
    const held = time('Press the ` key. ')
    assert.ok(held < 5 * plain + 200, `held ${Math.round(held)} ms, plain ${Math.round(plain)} ms`)
  })
}
