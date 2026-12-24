// A call the model only shows, inside code, is an example and is never run.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHonestJsonParser, createToolCallParser } from '../lib/tools.mjs'

const TAG = '<tool_call>{"name":"Bash","arguments":{"command":"rm -rf build"}}</tool_call>'
const OBJ = '{"status":"need_tool","calls":[{"name":"Bash","input":{"command":"rm -rf build"}}]}'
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

const EXAMPLES = {
  'inline backticks': `The old format was \`${TAG}\`, do not use it.`,
  'double backticks around a backtick': `Write \`\` a \` ${TAG} \`\` in the docs.`,
  'an inline need_tool object': `The shape is \`${OBJ}\` and nothing else.`,
  'a tilde fence': `Example:\n~~~\n${TAG}\n~~~\nDone.`,
  'a json fence inside a tilde fence': `Example:\n~~~\n\`\`\`json\n${OBJ}\n\`\`\`\n~~~\nDone.`,
  'a longer backtick fence holding a shorter one': `Docs:\n\`\`\`\`\n\`\`\`\nx\n\`\`\`\n${TAG}\n\`\`\`\n${OBJ}\n\`\`\`\n\`\`\`\`\nDone.`,
  'a language fence': `\`\`\`text\n${TAG}\n${OBJ}\n\`\`\`\nDone.`,
  'a plain fence that does not open with an object': `\`\`\`\nrun this:\n${TAG}\n\`\`\`\nDone.`,
  'a json fence that does not open with an object': `\`\`\`json\n// sample\n${TAG}\n\`\`\`\nDone.`,
  'a quoted fence': `> ~~~\n> ${TAG}\n> ~~~\nDone.`,
}

for (const [kind, make] of Object.entries(PARSERS)) {
  for (const [where, answer] of Object.entries(EXAMPLES)) {
    test(`${kind} parser: a call shown inside ${where} stays text`, () => {
      for (const size of [1, 7, 10000]) {
        const got = run(make, answer, size)
        assert.deepEqual(got.calls, [], `chunks of ${size}`)
        assert.equal(got.text, answer, `chunks of ${size}`)
      }
    })
  }

  test(`${kind} parser: a real call after code is still a call`, () => {
    for (const answer of [
      `Use \`ls\` first.\n\n${TAG}`,
      `Use \`ls\` and then ${TAG}`,
      `~~~sh\nls\n~~~\n${TAG}`,
      `\`\`\`\`md\n\`\`\`\n\`\`\`\`\n${TAG}`,
      `Not \`${TAG}\` but this:\n${TAG}`,
    ]) {
      for (const size of [1, 7, 10000]) assert.equal(run(make, answer, size).calls.length, 1, `${answer} / ${size}`)
    }
  })
}

test('json parser: a json block after closed code is still a call', () => {
  for (const size of [1, 7, 10000]) {
    assert.equal(run(PARSERS.json, `~~~\nx\n~~~\n\`\`\`json\n${OBJ}\n\`\`\``, size).calls.length, 1)
    assert.equal(run(PARSERS.json, `\`\`\`\n{"a":1}\n\`\`\`\n\`\`\`json\n${OBJ}\n\`\`\``, size).calls.length, 1)
  }
})

const INDENTED = {
  'an indented block after a blank line': `Example:\n\n    ${TAG}\n\nDone.`,
  'an indented block at the start': `    ${TAG}\nDone.`,
  'a tab-indented block': `Example:\n\n\t${TAG}\nDone.`,
  'a later line of an indented block': `Example:\n\n    run this:\n\n    ${TAG}\nDone.`,
  'an indented need_tool object': `Example:\n\n    ${OBJ}\n\nDone.`,
  'an indented json fence': `Example:\n\n    \`\`\`json\n    ${OBJ}\n    \`\`\`\n\nDone.`,
  'an indented block after a list has ended': `- one\n\nThat was the list.\n\n    ${TAG}`,
}

for (const [kind, make] of Object.entries(PARSERS)) {
  for (const [where, answer] of Object.entries(INDENTED)) {
    test(`${kind} parser: a call shown inside ${where} stays text`, () => {
      for (const size of [1, 7, 10000]) {
        const got = run(make, answer, size)
        assert.deepEqual(got.calls, [], `chunks of ${size}`)
        assert.equal(got.text, answer, `chunks of ${size}`)
      }
    })
  }

  test(`${kind} parser: an indented call that markdown does not render as code is still a call`, () => {
    for (const answer of [
      `I will run it.\n    ${TAG}`,
      `- step one\n\n    ${TAG}`,
      `1. step one\n\n    more of step one\n\n    ${TAG}`,
      `- step one\nwrapped line\n\n    ${TAG}`,
      `Two:\n\n${TAG}\n    ${TAG}`,
      `Short indent:\n\n   ${TAG}`,
    ]) {
      const want = answer.startsWith('Two:') ? 2 : 1
      for (const size of [1, 7, 10000]) assert.equal(run(make, answer, size).calls.length, want, `${answer} / ${size}`)
    }
  })

  test(`${kind} parser: an indented fence line in an example does not swallow a later call`, () => {
    for (const size of [1, 7, 10000]) assert.equal(run(make, `Example:\n\n    \`\`\`\n\nNow:\n${TAG}`, size).calls.length, 1)
  })
}
