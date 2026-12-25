// The sentence in which a client names the assistant after itself.
//
// Antigravity opens its instructions with "You are Antigravity, a powerful
// agentic AI coding assistant designed by the Google Deepmind team ...". Sent
// on as it is, that tells Quick's model to be another company's assistant, and
// the model answers the user with a refusal to take on the identity instead of
// with the work (live 2026-12-25: "我是 AWS Quick,不是 Antigravity,也不会代入
// 那个身份"; of 92 turns since 2026-12-21 in which it suspected an injection,
// 32 named a change of identity). What the sentence is there to say is which
// application the user works in, so that is what is sent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setInstructions } from '../lib/translate.mjs'
import { createSessionStore } from '../lib/oauth.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AwsQuickNativePlugin } from '../index.mjs'
import { harness } from './helpers/quick-harness.mjs'

// The two forms the application ships (its language server holds both).
const CODING = 'You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.'
const GENERIC = 'You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.'
const REST = 'You are pair programming with a USER to solve their coding task. The task may require creating a new codebase.\nThe USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.'
const sent = (system, opts) => {
  const payload = { text: 'hi' }
  setInstructions(payload, system, '', 'thread-1', opts)
  return payload.custom_prompt
}

for (const [name, line] of [['coding', CODING], ['generic', GENERIC]]) {
  test(`Antigravity's ${name} opening is sent as a statement about the application`, () => {
    const out = sent(`<identity>\n${line}\n${REST}\n</identity>\n\n<tool_calling>\nUse absolute paths.\n</tool_calling>`)
    assert.doesNotMatch(out, /You are Antigravity/)
    assert.doesNotMatch(out, /designed by the Google Deepmind team/)
    // Which application it is stays known, and so does everything after it.
    assert.match(out, /Antigravity/)
    assert.ok(out.includes(REST))
    assert.ok(out.includes('<tool_calling>\nUse absolute paths.\n</tool_calling>'))
    assert.ok(out.startsWith('<identity>\n'))
  })
}

test('the opening is found behind the client context that is put in front of it', () => {
  const head = '# Context supplied by the client application\nAGENTS.md says: run the tests.\n# End of client context'
  const out = sent(`${head}\n\n${CODING}\n${REST}`, { head })
  assert.ok(out.startsWith(head))
  assert.doesNotMatch(out, /You are Antigravity/)
  assert.ok(out.includes(REST))
})

test('no other sentence is touched', () => {
  for (const text of [
    // A swarm's agent is told its name and its task.
    '<swarm_worker>\nYou are decode-audit, one agent of a swarm.\n</swarm_worker>',
    // Roles a user writes for an agent of their own.
    'You are a senior reviewer. Be strict.',
    'You are Antigravity\'s reviewer for this repository.',
    // The sentence quoted inside other text is somebody's material.
    'The file prompt.txt begins: "You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding."',
    // Other clients, which word it their own way.
    'You are Claude Code, Anthropic\'s official CLI for Claude.',
    'You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI on a user\'s computer.',
  ]) assert.equal(sent(text), text)
})

test('the frame the model receives does not name it Antigravity', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'client-identity-'))
  const h = harness('unused', undefined)
  t.after(() => { h.restore(); rmSync(dir, { recursive: true, force: true }) })
  const Base = globalThis.WebSocket
  globalThis.WebSocket = class extends Base {
    send(data) {
      const before = this.userMessages().length
      super.send(data)
      const m = this.userMessages()[before]
      if (!m) return
      setTimeout(() => {
        this.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
        this.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        this.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }, 5)
    }
  }
  const key = 'acct-identity'
  createSessionStore({ dir }).set(key, {
    jwt: 'j', ws_host: 'ws.example', tenant_url: 'https://t.example', actor_arn: '', provider: 'social',
    usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
  const hooks = await AwsQuickNativePlugin({}, { sessionDir: dir, identityKey: key, log: () => {} })
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
  const res = await loaded.fetch('https://q.example/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'smart', stream: false,
      tools: [{ type: 'function', function: { name: 'view_file', description: 'View a file', parameters: { type: 'object', properties: {} } } }],
      messages: [
        { role: 'system', content: `<identity>\n${CODING}\n${REST}\n</identity>` },
        { role: 'user', content: '<USER_REQUEST>\nlist the files\n</USER_REQUEST>' },
      ],
    }),
  })
  assert.equal(res.status, 200)
  const frames = h.sockets().flatMap((s) => s.userMessages())
  assert.ok(frames.length > 0)
  const all = JSON.stringify(frames)
  assert.ok(all.includes('pair programming with a USER'), 'the client instructions were not sent at all')
  assert.doesNotMatch(all, /You are Antigravity/)
})
