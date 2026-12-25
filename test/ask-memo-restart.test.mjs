// What a choice dialog stood for is still known after the plugin host restarts.
//
// A <decision> block at the end of an answer goes out as a call of the
// client's question dialog, and the next request is turned back into what the
// thread itself said. That mapping lived in memory only. The host restarted
// between the dialog and its answer (live 2026-12-25, Antigravity, four cases
// out of four), the request came back as something the thread never said, no
// thread matched it, and the whole conversation was handed to a new thread,
// which refused it as pasted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, readdirSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createAskMemo, prepareAsk, restoreAsked } from '../lib/ask.mjs'
import { AwsQuickNativePlugin } from '../index.mjs'
import { createSessionStore } from '../lib/oauth.mjs'
import { harness } from './helpers/quick-harness.mjs'

const keep = setInterval(() => {}, 1000)
test.after(() => clearInterval(keep))

const str = { type: 'string' }
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const fn = (name, parameters) => ({ type: 'function', function: { name, description: name, parameters } })
const READ = fn('Read', obj({ file_path: str }))
const ASK = fn('ask_question', obj({
  questions: { type: 'array', minItems: 1, items: obj({ question: str, options: { type: 'array', minItems: 2, items: str }, is_multi_select: { type: 'boolean' } }, ['question', 'options']) },
}))
// Written the way a model writes it, not the way this module would write it
// back from the call: one line, and a sentence after the block.
const RAW = 'Two ways to store it.\n\n<decision question="Which store?"><option description="Fast">Redis</option><option description="On disk">SQLite</option></decision>\n\nI will wait for your pick.'
const user = (content) => ({ role: 'user', content })

function sse(text) {
  const f = (delta, fin = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'smart', choices: [{ index: 0, delta, finish_reason: fin }] })}\n\n`
  return new Response(`${f({ role: 'assistant', content: '' })}${f({ content: text })}${f({}, 'stop')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}
/** One answer through the conversion: the assistant message the client keeps. */
async function answer(memo, text = RAW, tools = [READ, ASK]) {
  const res = await prepareAsk({ model: 'smart', stream: true, tools, messages: [user('go')] }, { memo }).convert(sse(text))
  const deltas = (await res.text()).split('\n\n').filter((l) => l.startsWith('data: {')).flatMap((l) => JSON.parse(l.slice(6)).choices.map((c) => c.delta))
  const calls = deltas.flatMap((d) => d.tool_calls ?? []).map(({ index: _, ...c }) => c)
  return { role: 'assistant', content: deltas.map((d) => d.content ?? '').join(''), ...(calls.length ? { tool_calls: calls } : {}) }
}
/** The next request of that conversation, as the client sends it. */
const next = (said) => [user('go'), said, { role: 'tool', tool_call_id: said.tool_calls[0].id, content: 'A1: Redis' }]
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-memo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('the answer behind a dialog is restored after a restart', async (t) => {
  const file = join(scratch(t), 'ask-memo.json')
  const said = await answer(createAskMemo({ file }))
  assert.equal(said.tool_calls.length, 1)
  assert.notEqual(said.content, RAW)
  // A new host process: nothing in memory, the same file.
  const back = restoreAsked(next(said), createAskMemo({ file })).messages
  assert.equal(back[1].content, RAW)
  assert.equal(back[1].tool_calls, undefined)
  assert.equal(back[2].role, 'user')
})

test('a host that was already running learns what another host showed', async (t) => {
  const file = join(scratch(t), 'ask-memo.json')
  const other = createAskMemo({ file })
  // It has read the file before the dialog was shown.
  assert.equal(restoreAsked([user('go')], other).changed, false)
  const said = await answer(createAskMemo({ file }))
  assert.equal(restoreAsked(next(said), other).messages[1].content, RAW)
})

test('two hosts writing the same file keep each other\'s dialogs', async (t) => {
  const file = join(scratch(t), 'ask-memo.json')
  const a = createAskMemo({ file })
  const b = createAskMemo({ file })
  const first = await answer(a)
  const second = await answer(b, RAW.replace('Which store?', 'Which cache?'))
  const fresh = () => createAskMemo({ file })
  assert.equal(restoreAsked(next(first), fresh()).messages[1].content, RAW)
  assert.equal(restoreAsked(next(second), fresh()).messages[1].content, RAW.replace('Which store?', 'Which cache?'))
})

test('the file is private, whole at every moment, and bounded', async (t) => {
  const dir = scratch(t)
  const file = join(dir, 'ask-memo.json')
  const memo = createAskMemo({ file, maxBytes: 6000 })
  let last
  for (let i = 0; i < 12; i++) last = await answer(memo, RAW.replace('Which store?', `Which store ${i}? ${'x'.repeat(400)}`))
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(statSync(file).size <= 6000, `file is ${statSync(file).size} bytes`)
  assert.doesNotThrow(() => JSON.parse(readFileSync(file, 'utf8')))
  assert.deepEqual(readdirSync(dir), ['ask-memo.json'])
  // The newest dialog is the one that stays.
  assert.match(restoreAsked(next(last), createAskMemo({ file })).messages[1].content, /Which store 11\?/)
})

test('an entry past its age is not restored from the file', async (t) => {
  const file = join(scratch(t), 'ask-memo.json')
  let clock = 1_000_000
  const said = await answer(createAskMemo({ file, ttlMs: 1000, now: () => clock }))
  // Within its age it is there, so what follows is the age and nothing else.
  assert.equal(restoreAsked(next(said), createAskMemo({ file, ttlMs: 1000, now: () => clock })).messages[1].content, RAW)
  clock += 5000
  const back = restoreAsked(next(said), createAskMemo({ file, ttlMs: 1000, now: () => clock })).messages
  assert.notEqual(back[1].content, RAW)
})

test('a file that cannot be read for a moment is not replaced by one host\'s own dialogs', async (t) => {
  const file = join(scratch(t), 'ask-memo.json')
  const first = await answer(createAskMemo({ file }))
  // The other host cannot read it just now (the mode stands in for any I/O error).
  chmodSync(file, 0o000)
  t.after(() => { try { chmodSync(file, 0o600) } catch {} })
  const other = createAskMemo({ file })
  other.set('own-dialog', true)
  await new Promise((r) => setTimeout(r, 20))
  chmodSync(file, 0o600)
  assert.equal(restoreAsked(next(first), createAskMemo({ file })).messages[1].content, RAW)
  // Once it can be read again that host takes it in and writes its own beside it.
  assert.equal(restoreAsked(next(first), other).messages[1].content, RAW)
  await new Promise((r) => setTimeout(r, 20))
  const later = createAskMemo({ file })
  assert.equal(later.get('own-dialog'), true)
  assert.equal(restoreAsked(next(first), later).messages[1].content, RAW)
})

test('a dialog too large for the file is still answered by the host that showed it', async (t) => {
  const file = join(scratch(t), 'ask-memo.json')
  const memo = createAskMemo({ file, maxBytes: 600 })
  const big = { raw: 'x'.repeat(2000), shown: 'x' }
  memo.set('first', big)
  memo.set('second', { raw: 'y'.repeat(2000), shown: 'y' })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(memo.get('first'), big)
  assert.ok(statSync(file).size <= 2000 + 600)
})

test('a damaged or unwritable file never breaks an answer', async (t) => {
  const dir = scratch(t)
  const file = join(dir, 'ask-memo.json')
  writeFileSync(file, '{"v":1,"entries":[["broken"')
  const memo = createAskMemo({ file })
  const said = await answer(memo)
  assert.equal(restoreAsked(next(said), createAskMemo({ file })).messages[1].content, RAW)
  // A path that cannot be written: a file where the folder should be.
  const blocked = createAskMemo({ file: join(file, 'nested', 'ask-memo.json') })
  const again = await answer(blocked)
  assert.equal(restoreAsked(next(again), blocked).messages[1].content, RAW)
})

test('without a file nothing is written', async (t) => {
  const dir = scratch(t)
  const memo = createAskMemo()
  const said = await answer(memo)
  assert.equal(restoreAsked(next(said), memo).messages[1].content, RAW)
  assert.deepEqual(readdirSync(dir), [])
})

test('the plugin keeps the dialog record in its store folder', { timeout: 60_000 }, async (t) => {
  const key = 'acct-ask-memo'
  const h = harness('unused', undefined)
  const Base = globalThis.WebSocket
  globalThis.WebSocket = class extends Base {
    send(data) {
      const before = this.userMessages().length
      super.send(data)
      const m = this.userMessages()[before]
      if (!m) return
      setTimeout(() => {
        const done = (type, payload) => this.emit({ type, thread_id: m.thread_id, payload })
        done('thinking_delta', { delta: 'calling load_skill for quickway' })
        done('text_delta', { delta: String(m.text || '').includes('go') ? RAW : 'ok' })
        done('message_complete', {})
      }, 5)
    }
  }
  const dir = scratch(t)
  t.after(() => { for (const s of h.sockets()) if (s.readyState === 1) s.close(); h.restore() })
  createSessionStore({ dir }).set(key, {
    jwt: 'j', ws_host: 'ws.example', tenant_url: 'https://t.example', actor_arn: '', provider: 'social',
    usable_until: Math.floor(Date.now() / 1000) + 3600, device_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  })
  const hooks = await AwsQuickNativePlugin({}, { sessionDir: dir, identityKey: key, log: () => {} })
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key, metadata: { mode: 'oauth' } }))
  const res = await loaded.fetch('https://q.example/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'smart', stream: false, tools: [READ, ASK], messages: [user('go')] }),
  })
  const said = (await res.json()).choices[0].message
  assert.equal(said.tool_calls?.[0]?.function?.name, 'ask_question')
  assert.ok(existsSync(join(dir, 'ask-memo.json')), 'no dialog record in the store folder')
  assert.equal(restoreAsked(next(said), createAskMemo({ file: join(dir, 'ask-memo.json') })).messages[1].content, RAW)
})

/** One life of the plugin host on `dir`: a process of its own, as the real one is. */
function host(dir, body, reply) {
  const child = fileURLToPath(new URL('./helpers/ask-restart-child.mjs', import.meta.url))
  const r = spawnSync(process.execPath, [child, dir, JSON.stringify(body)], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ASK_CHILD_REPLY: reply } })
  assert.equal(r.status, 0, `host exited with ${r.status}: ${String(r.stderr).slice(-600)}`)
  return JSON.parse(r.stdout.trim().split('\n').at(-1))
}

test('after a host restart the answer to a dialog goes on in the same thread', { timeout: 150_000 }, async (t) => {
  const dir = scratch(t)
  const first = host(dir, { model: 'smart', stream: false, tools: [READ, ASK], messages: [user('go')] }, RAW)
  const said = first.message
  assert.equal(said?.tool_calls?.[0]?.function?.name, 'ask_question')
  const thread = first.turns.at(-1).thread
  // The host is gone. A new one gets the dialog's answer.
  const second = host(dir, { model: 'smart', stream: false, tools: [READ, ASK], messages: next(said) }, 'Redis it is.')
  assert.equal(second.status, 200)
  assert.equal(second.message?.content, 'Redis it is.')
  // The same thread, and only the new message: no earlier turn is retold.
  assert.deepEqual(second.turns.map((x) => x.thread), [thread])
  assert.match(second.turns[0].text, /A1: Redis/)
  assert.doesNotMatch(second.turns[0].text, /Two ways to store it|<log>/)
  assert.ok(second.logs.some((l) => /continuation: exact=yes/.test(l)), second.logs.filter((l) => /continuation/.test(l)).join(' | '))
})
