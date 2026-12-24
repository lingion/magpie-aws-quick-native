// The JSON-mode prompt is rebuilt only when there are preferences to add to it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { handleChatCompletions } from '../lib/handler.mjs'
import { installFakes, fakeOutpost, userMessage } from './helpers/fake-quick-socket.mjs'

/** How often one request reads a tool's schema, and the instruction text it sent. */
async function send(identity, system) {
  const restore = installFakes()
  let reads = 0
  const parameters = { type: 'object', get properties() { reads++; return { path: { type: 'string' } } } }
  try {
    const body = {
      model: 'smart',
      tools: [{ type: 'function', function: { name: 'Read', parameters } }],
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: 'hello' }],
    }
    const pending = handleChatCompletions({ body, outpostMgr: { ensure: async () => fakeOutpost() }, options: { identity } })
    const { ws, m } = await userMessage(1)
    ws.say(m.thread_id, 'ok')
    assert.equal((await pending).status, 200)
    return { reads, frame: JSON.stringify(m) }
  } finally {
    restore()
  }
}

test('without preferences the prompt is built once', async () => {
  const bare = await send('prompt-bare')
  const withPrefs = await send('prompt-prefs', 'Contents of /work/CLAUDE.md:\n\nAlways answer in French.\n')
  assert.match(withPrefs.frame, /Always answer in French/)
  assert.ok(bare.reads < withPrefs.reads, `schema reads: ${bare.reads} without preferences, ${withPrefs.reads} with`)
})
