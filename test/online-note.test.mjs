// The routing instructions of the native bridge must tell the model that the
// device which runs the client tools is connected and working.
//
// The user reported (2026-12-17/18) that the model kept saying the computer, the
// CLI or the tools were offline while all of them were connected. The text-
// convention path got its guard with the calling context (test/offline-guard);
// this one covers the native path, whose only instructions about the device are
// the routing text.
//
// Locks: the routing text carries the online note, the note still allows
// reporting a real error, and 250 tools still fit the routing budget with it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { routingText, ROUTING_BUDGET, ONLINE_NOTE } from '../lib/native.mjs'

const device = { outpostId: 'outpost-1', deviceName: 'QuickWay Client abc' }
const tools = (n) => Array.from({ length: n }, (_, i) => ({ name: `Tool${i}`, description: `does thing ${i}`, parameters: { type: 'object', properties: {} } }))

test('the routing text says the client device is connected and working and forbids calling it offline', () => {
  const text = routingText(device, tools(3))
  assert.ok(text.includes(ONLINE_NOTE))
  assert.match(text, /connected and working for this request/)
  assert.match(text, /Do not tell the user that the device, their computer, the CLI or a tool is offline, disconnected or unavailable/)
})

test('a real error is still reported: only an error the call itself returned may be quoted', () => {
  assert.match(ONLINE_NOTE, /unless a tool call itself returned exactly that error, and then quote it/)
  assert.match(ONLINE_NOTE, /report the error it returned/)
})

test('the note comes after the skill-loading step and before the formatting note', () => {
  const text = routingText(device, tools(3))
  assert.ok(text.indexOf('load_skill') < text.indexOf(ONLINE_NOTE))
  assert.ok(text.indexOf(ONLINE_NOTE) < text.indexOf('Reply in plain text or Markdown'))
})

test('with the note, 250 tools still keep their whole mapping inside the budget', () => {
  const text = routingText(device, tools(250))
  assert.ok(Buffer.byteLength(text) <= ROUTING_BUDGET, `routing is ${Buffer.byteLength(text)} bytes`)
  assert.ok(text.includes('- Tool249: quickway__'), 'the mapping was not dropped for the note')
})
