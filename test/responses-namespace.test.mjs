// The isolated test server must hand the plugin the tool list the Magpie
// gateway hands it in production: a namespace entry expanded into one flat
// function per subtool, and a namespaced call given its namespace back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { toOpenAI } from '../lib/responses.mjs'

test('expands a namespace entry into flat function tools', () => {
  const { oa, kinds } = toOpenAI({
    model: 'smart',
    input: 'ping',
    tools: [
      { type: 'function', name: 'exec_command', description: 'run', parameters: { type: 'object', properties: {} } },
      { type: 'namespace', name: 'multi_agent_v1', tools: [
        { type: 'function', name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: { message: { type: 'string', encrypted: true } } } },
        { type: 'custom', name: 'apply_patch', description: 'patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.*/' } },
        { type: 'function', name: 'a_really_long_subtool_name_that_pushes_the_flat_name_past_sixty_four_characters', description: 'long', parameters: { type: 'object' } },
      ] },
      { type: 'web_search' },
    ],
  })

  const names = oa.tools.map((t) => t.function.name)
  assert.deepEqual(names.slice(0, 2), ['exec_command', 'multi_agent_v1__spawn_agent'])
  assert.equal(names[2], 'multi_agent_v1__apply_patch')
  assert.equal(names.length, 4, 'web_search is not offered as a function tool')

  const spawn = oa.tools[1].function
  assert.equal(spawn.parameters.properties.message.encrypted, undefined, 'the encrypted mark is stripped')

  const patch = oa.tools[2].function
  assert.deepEqual(Object.keys(patch.parameters.properties), ['input'])
  assert.ok(patch.description.includes('grammar'), 'a custom subtool keeps its grammar note')

  const long = names[3]
  assert.equal(long.length, 64)
  assert.equal(long.slice(0, 55), 'multi_agent_v1__a_really_long_subtool_name_that_pushes_')
  assert.match(long.slice(56), /^[0-9a-f]{8}$/)

  assert.deepEqual(kinds.get('multi_agent_v1__spawn_agent'), { kind: 'function', name: 'spawn_agent', namespace: 'multi_agent_v1' })
  assert.deepEqual(kinds.get('multi_agent_v1__apply_patch'), { kind: 'custom', name: 'apply_patch', namespace: 'multi_agent_v1' })
})

test('joins the text parts of a user message with nothing between them, as the gateway does', () => {
  const { oa } = toOpenAI({
    model: 'smart',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '</INSTRUCTIONS>' }, { type: 'input_text', text: '<environment_context>' }] },
    ],
  })

  assert.equal(oa.messages[0].content, '</INSTRUCTIONS><environment_context>')
})

test('turns a namespaced call in the history back into its flat name', () => {
  const { oa } = toOpenAI({
    model: 'smart',
    input: [
      { type: 'message', role: 'user', content: 'ping' },
      { type: 'function_call', call_id: 'c1', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{"message":"hi"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ],
  })

  assert.equal(oa.messages[1].tool_calls[0].function.name, 'multi_agent_v1__spawn_agent')
})
