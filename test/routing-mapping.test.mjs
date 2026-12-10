// Regression checks for the tool name mapping in the routing instructions.
//
// The client tools reach Quick under wire names (quickway__<hash>_<slug>). Quick
// can only call a client tool when it knows which wire name stands for which
// client tool. The old mapping line repeated the wire name twice and prefixed
// the device name; with a real Claude Code session (214 to 222 tools) that was
// 35 KB, over the routing budget, so the whole mapping was dropped. A real
// session then has no way to tell which wire name is Read or Edit.
import test from 'node:test'
import assert from 'node:assert/strict'
import { routingText, ROUTING_BUDGET } from '../lib/native.mjs'

const device = { outpostId: 'outpost-1', deviceName: 'Magpie Native abc' }

// Names as long as the longest real one (a Figma tool name).
const long = 'mcp__figma-console-mcp__figma_get_component_for_development_deep'
const catalog = (n) => Array.from({ length: n }, (_, i) => ({
  name: i % 2 ? `${long}_${i}` : `Tool${i}`,
  description: `does thing ${i}`,
  parameters: { type: 'object', properties: {} },
}))

test('a catalog of 250 tools maps every client tool to its wire name', () => {
  const tools = catalog(250)
  const text = routingText(device, tools)

  for (const t of tools) {
    const line = text.split('\n').find((l) => l.includes(` ${t.name}: `))
    assert.ok(line, `the mapping lists ${t.name}`)
    assert.match(line, /: quickway__[0-9a-f]{16}_\S+$/, `the line for ${t.name} carries exactly one wire name`)
  }
})

test('the mapping for 250 tools stays inside the routing budget', () => {
  const text = routingText(device, catalog(250))

  assert.ok(Buffer.byteLength(text) <= ROUTING_BUDGET, `routing is ${Buffer.byteLength(text)} bytes`)
})

test('the routing still names the skill loading step', () => {
  const text = routingText(device, catalog(250))

  assert.ok(text.includes('load_skill'))
  assert.ok(text.includes('"quickway"'))
})
