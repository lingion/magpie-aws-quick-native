import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHonestJsonPrompt } from '../lib/tools.mjs'
import { setInstructions } from '../lib/translate.mjs'

const tool = (i) => ({
  name: `mcp__server__tool_${i}`,
  description: 'Does a thing with the thing. '.repeat(6),
  parameters: { type: 'object', properties: Object.fromEntries(Array.from({ length: 8 }, (_, j) => [`param_${j}`, { type: 'string' }])), required: ['param_0'] },
})
const used = (name) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'c', function: { name, arguments: '{}' } }] })
const described = (prompt, name) => prompt.includes(`\n- ${name}: `)

test('with more tools than fit, every one is named and the used ones stay described', () => {
  const tools = Array.from({ length: 150 }, (_, i) => tool(i))
  const convo = [used('mcp__server__tool_90'), used('mcp__server__tool_149')]
  const payload = { text: 'hi'.repeat(100) }
  setInstructions(payload, buildHonestJsonPrompt(tools, '', convo), 'custom', 'tid', { head: 'guard' })
  // the room that is left beside a full turn
  const full = { text: 'x'.repeat(27_000) }
  setInstructions(full, buildHonestJsonPrompt(tools, '', convo), 'custom', 'tid', { head: 'guard' })
  for (const p of [payload.custom_prompt, full.custom_prompt]) {
    assert.ok(described(p, 'mcp__server__tool_90'))
    assert.ok(described(p, 'mcp__server__tool_149'))
    for (const t of tools) assert.match(p, new RegExp(`${t.name}(?![0-9])`), t.name)
  }
  assert.match(payload.custom_prompt, /not described here/i)
})

test('tools that fit are all described', () => {
  const tools = Array.from({ length: 30 }, (_, i) => tool(i))
  const prompt = buildHonestJsonPrompt(tools, '', [])
  for (const t of tools) assert.ok(described(prompt, t.name))
  assert.doesNotMatch(prompt, /not described here/i)
})

test('a large schema still names every parameter with its type', () => {
  const properties = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, { type: 'string', enum: ['a'.repeat(60), 'b'.repeat(60)] }]))
  properties.count = { type: 'integer' }
  const prompt = buildHonestJsonPrompt([{ name: 'Big', description: 'd', parameters: { type: 'object', properties, required: ['p0'] } }], '', [])
  const line = prompt.split('\n').find((l) => l.startsWith('- Big'))
  assert.match(line, /p0!/)
  assert.match(line, /p19\?/)
  assert.match(line, /count\?: integer/)
})
