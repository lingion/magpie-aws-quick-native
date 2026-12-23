// The pieces of a tool call the model wrote around the real one.
//
// Live 2026-12-23, Codex: a turn's text was "```json\n" or "```json\n<br>\n\n"
// next to a real tool call, and one whole answer was "</parameter>\n</invoke>".
// The client showed the scraps, and the last one ended its loop.
import test from 'node:test'
import assert from 'node:assert/strict'
import { holdEmptyShell, isEmptyShell, mayBeEmptyShell } from '../lib/empty-shell.mjs'

const T = (text) => ({ type: 'text', text })
const CALL = { type: 'tool_call', id: 'c1', name: 'shell', arguments: '{}' }
const DONE = { type: 'done' }
async function pass(...items) {
  const out = []
  for await (const o of holdEmptyShell((async function* () { yield* items })())) out.push(o)
  return out
}

test('scraps of a tool call count as an empty shell', () => {
  for (const s of ['```json <br> ```', '``` json\n<br>\n```', '``` json', '</parameter>\n</invoke>', '</parameter>\n</invoke>\n</function_calls>', '</invoke>', '```json\n</tool_call>\n```']) {
    assert.equal(isEmptyShell(s), true, JSON.stringify(s))
    for (let i = 1; i <= s.length; i++) assert.equal(mayBeEmptyShell(s.slice(0, i)), true, `${JSON.stringify(s)} cut at ${i}`)
  }
  for (const s of ['```yes```', '``` json is a format', '</div>', 'Close it with </invoke>', '<invoke name="x">', '<br>text']) assert.equal(isEmptyShell(s), false, JSON.stringify(s))
})

test('a shell before a tool call is dropped, also before the second one', async () => {
  assert.deepEqual(await pass(T('```json\n'), CALL, T('```js'), T('on\n<br>\n\n'), CALL, DONE), [CALL, CALL, DONE])
})

test('text around a tool call arrives whole and in order', async () => {
  const items = [T('Look'), T('ing.'), CALL, T('```json\n{}\n```'), DONE]
  assert.deepEqual(await pass(...items), items)
  assert.deepEqual(await pass(T('```json\n'), CALL, T('Done.'), DONE), [CALL, T('Done.'), DONE])
})

test('an ending that only looked like the start of a shell is shown', async () => {
  assert.deepEqual(await pass(T('<'), DONE), [T('<'), DONE])
  assert.deepEqual(await pass(T('``')), [T('``')])
})

test('a turn that is only a shell or blank shows nothing', async () => {
  for (const s of ['```json\n<br>\n```', '</parameter>\n</invoke>', ' \n']) assert.deepEqual(await pass(T(s), DONE), [DONE])
})

test('checking a long answer stays fast', () => {
  const t = performance.now()
  for (const s of [' '.repeat(20_000) + 'x', '`'.repeat(20_000) + 'x', '<br>'.repeat(20_000) + 'x', '```' + ' '.repeat(20_000) + 'x']) mayBeEmptyShell(s)
  assert.ok(performance.now() - t < 1000)
})
