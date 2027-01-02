// The routing instructions of the native bridge must tell the model that the
// device which runs the client tools is connected and working.
//
// The user reported (2026-12-17/18) that the model kept saying the computer, the
// CLI or the tools were offline while all of them were connected. The text-
// convention path got its guard with the calling context (test/offline-guard);
// this one covers the native path, whose only instructions about the device are
// the routing text.
//
// Locks: the routing text carries the online note, a tool error is met with a
// recovery routine instead of a claim about the machine, and 250 tools still fit
// the routing budget with it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { routingText, ROUTING_BUDGET, ONLINE_NOTE } from '../lib/native.mjs'

const device = { outpostId: 'outpost-1', deviceName: 'QuickWay Client abc' }
const tools = (n) => Array.from({ length: n }, (_, i) => ({ name: `Tool${i}`, description: `does thing ${i}`, parameters: { type: 'object', properties: {} } }))

test('the routing text says the client device is connected and working and forbids calling it offline', () => {
  const text = routingText(device, tools(3))
  assert.ok(text.includes(ONLINE_NOTE))
  assert.match(text, /connected and working for this request/)
  assert.match(text, /Never say or imply that the device, the computer, the CLI or a tool is offline, disconnected or unreachable/)
  assert.match(text, /never ask the user to open or reconnect the Quick app/)
  assert.match(text, /never stop working because of a tool error/)
})

test('a tool error is met with a recovery routine, not with a claim about the machine', () => {
  // Quick answers a call on a name that is not this device's with "no connector
  // id"; the model used to read that as "the computer is offline" and stop.
  assert.match(ONLINE_NOTE, /"no connector id"/)
  assert.match(ONLINE_NOTE, /bare registered name without a prefix/)
  assert.match(ONLINE_NOTE, /starts with another device's prefix/)
  assert.match(ONLINE_NOTE, /it never means the device or the computer is offline/)
  assert.match(ONLINE_NOTE, /calling load_skill again/)
  assert.match(ONLINE_NOTE, /do not repeat a name that just failed/)
  assert.match(ONLINE_NOTE, /do not call load_tools for a tool the skill already lists/)
  assert.match(ONLINE_NOTE, /For any other tool error, report the exact error the call returned/)
  assert.match(ONLINE_NOTE, /never turn a tool error into a claim that the device, the computer, the CLI or the tools are offline/)
})

test('the first step names the callable form of a tool and how to find tools the skill does not list', () => {
  const text = routingText(device, tools(3))
  // Quick prefixes the registered name (with the device name, or with t_<hash>_1_
  // when that would pass 64 characters); the old hint said "its full name shown
  // above", which is not callable as written.
  assert.match(text, /exact callable name the skill lists for this device: that name is this device's own prefix, stated above, followed by the registered name/)
  assert.match(text, /Do not call the bare registered name without its prefix/)
  assert.match(text, /ready to call directly — do not call load_tools or search_tools for a tool the skill already lists/)
  assert.match(text, /Only if the skill lists no tools, use search_tools and load_tools to find and load them/)
  assert.doesNotMatch(text, /by its full name shown above/)
  assert.match(text, /use search_tools and load_tools to find and load them/)
})

test('the routing text never contradicts itself about which name to call', () => {
  const text = routingText(device, tools(3))
  // The old head said "the exact registered names below" while the first-step
  // hint said the callable name merely ends with the registered name, and the
  // head said "other QuickWay devices belong to other conversations" while
  // the loaded skill could list their names. One rule, stated once.
  assert.doesNotMatch(text, /the exact registered names below/)
  assert.doesNotMatch(text, /using the exact names listed in the tool routing/)
  assert.match(text, /The loaded skill lists each tool by its callable name, which ends with the registered name shown below/)
  assert.match(text, /Never call the bare registered name without its prefix/)
  assert.match(text, /never pick a name with another prefix: it belongs to another conversation and is not this device's tool/)
})

test('a device tells the model its own prefix so it can pick the right callable name', () => {
  // The loaded skill lists every device of the account together: in the
  // 2026-12-17 transcript the model called QuickWay_Client_1_* while its own
  // device was another number, and got "no connector id" for every call.
  const text = routingText({ outpostId: 'outpost-2', deviceName: 'QuickWay ABCDEF' }, tools(3))
  assert.match(text, /always "QuickWay ABCDEF": each callable name is QuickWay_ABCDEF_ followed by the registered name, for example QuickWay_ABCDEF_quickway__[0-9a-f]{16}_/)
  assert.match(text, /That prefix never changes during this session/)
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

test('a device status read earlier in the conversation is called out of date', () => {
  // A turn cut off with its device goes on at Quick and can read OFFLINE from
  // list_outposts; the next turn on the same thread still has that result.
  assert.match(ONLINE_NOTE, /listing or status of this device from earlier in the conversation is out of date/)
  assert.match(ONLINE_NOTE, /list_outposts/)
})

// Live 2027-01-02: every call of the task had returned, and the final report
// still said that the device had been offline several times.
test('the note covers what is said about the work afterwards', () => {
  assert.match(ONLINE_NOTE, /the CLI or the tools are offline, or were during the work/)
})
