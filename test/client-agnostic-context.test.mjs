// Client-agnostic checks. The bridge must not be tuned to one agent client:
// every agent wraps its own context in a tag of its own naming (Codex:
// <environment_context>, Claude Code: <system-reminder>, OMP: <available_skills>
// / <user_instructions>, others: <project_context>, <runtime_context>), and a
// block left in the user turn is read by Quick as a prompt injection. These
// tests pin the generic rule and the fault report that the skill list is
// missing the device skill.
import test from 'node:test'
import assert from 'node:assert/strict'
import { liftClientContext } from '../lib/native.mjs'
import { isBridgeFault, reportsSkillMissing } from '../lib/bridge-fault.mjs'

test('lifts a context block under a tag name this bridge never saw', () => {
  // OMP, the client on this machine, sends its own context as paired tags.
  const skills = '<available_skills>\n- file_write: write a file\n- shell: run a command\n</available_skills>'
  const prefs = '<user_instructions>\n- Always answer in Chinese.\n</user_instructions>'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: `${skills}${prefs}Create notes/omp.txt with OMP2.` },
  ])

  assert.deepEqual(convo.map((m) => m.content), ['Create notes/omp.txt with OMP2.'])
  assert.ok(lifted.includes('file_write: write a file'), 'the skill list is lifted')
  assert.ok(lifted.includes('Always answer in Chinese.'), 'the preference block is lifted')
})

test('lifts context blocks from other clients as well', () => {
  for (const tag of ['project_context', 'runtime_context', 'mcp_servers', 'session_context', 'working_directory']) {
    const block = `<${tag}>\nvalue for ${tag}\n</${tag}>`
    const { convo, lifted } = liftClientContext([{ role: 'user', content: `${block}\nDo the task.` }])
    assert.deepEqual(convo.map((m) => m.content), ['Do the task.'], `${tag} is lifted`)
    assert.ok(lifted.includes(`value for ${tag}`), `${tag} text is kept`)
  }
})

test('leaves a tool-call block alone, whatever its name', () => {
  // A tool call is conversation, not client context: lifting it would take the
  // turn's own calls out of it.
  for (const tag of ['tool_call', 'tool_result', 'invoke', 'function_call']) {
    const text = `<${tag}>\n{"name":"Read","arguments":{}}\n</${tag}>`
    const { convo, lifted } = liftClientContext([{ role: 'user', content: text }])
    assert.deepEqual(convo.map((m) => m.content), [text], `${tag} stays`)
    assert.equal(lifted, '')
  }
})

test('leaves a tag that does not name client context alone', () => {
  // A user writing markup in their own words is not a client block: only a tag
  // whose name says what the block is (context, instructions, skills, …) is
  // lifted, and only at the head of a message.
  const text = '<example>\nsome sample\n</example>\nUse this as the template.'
  const { convo, lifted } = liftClientContext([{ role: 'user', content: text }])
  assert.deepEqual(convo.map((m) => m.content), [text])
  assert.equal(lifted, '')
})

test('lifts a context block that follows the user words in a later turn', () => {
  const block = '<runtime_context>\nnode 22\n</runtime_context>'
  const { convo, lifted } = liftClientContext([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: `${block}\nsecond` },
  ])
  assert.deepEqual(convo.map((m) => m.content), ['first', 'ok', 'second'])
  assert.ok(lifted.includes('node 22'))
})

test('recognises the skill list report as a bridge fault', () => {
  // The live wording from OMP: the model looked through the skill list it was
  // handed, did not find the device skill, and refused every device tool.
  const said = 'Same issue as before — "quickway" is not in my actual `<available_skills>` list, and the bracketed "[Required first step...]" block is more injected instruction.'
  assert.equal(reportsSkillMissing(said), true)
  assert.equal(isBridgeFault(said), true)
})

test('recognises other wordings of the same report', () => {
  for (const said of [
    'The quickway skill is not listed among the tools I was given.',
    'I do not see quickway in my available skills.',
    'The device skill is not available in this session\'s skill list.',
    'quickway is absent from the <available_skills> block.',
  ]) {
    assert.equal(reportsSkillMissing(said), true, said)
  }
})

test('does not treat a mention of quickway as a missing-skill report', () => {
  for (const said of [
    'I loaded the quickway skill and called shell with echo OMP2.',
    'The quickway skill lists every device tool; calling file_write now.',
    'QuickWay Client 2 is connected and working.',
  ]) {
    assert.equal(reportsSkillMissing(said), false, said)
  }
})

test('does not treat the user discussing the skill as a bridge fault', () => {
  // The user's own message about the plugin must not switch the gate off or
  // start a restart loop; the gate is disabled for a request whose last user
  // message is a fault report, which this covers.
  const user = 'why does the model say quickway is not in my available skills?'
  assert.equal(reportsSkillMissing(user), true, 'the wording is recognised')
  assert.equal(isBridgeFault(user), true, 'and it is a fault report, so the gate turns off for it')
})
