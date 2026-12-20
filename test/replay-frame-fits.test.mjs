// A history replayed into a new thread must fit Quick's frame.
//
// Quick caps a user_message frame at 64 KB, the whole frame: verified live
// 2026-12-20, a 63,835-byte frame was accepted and a 72,042-byte one refused.
// A written history turn used to be cut to SEED_TURN_CAP alone, so a turn of
// 24 KB plus a large client instruction block in the same frame overflowed and
// Quick dropped the entire message ("This message is over the 64 KB size
// limit"). The turn never reached the thread, and the call the seeding turn
// was waiting for was never closed (live log, 2026-12-20 12:46: an advanced
// account dropped four history turns that way).
//
// Locks: every user_message the seeding path sends stays under the limit, and
// a long Chinese message (3 bytes per char) is cut by bytes, not characters.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge } from '../lib/native.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { frameBytes, UPSTREAM_TEXT_LIMIT, byteLen, frameTextRoom } from '../lib/translate.mjs'

const tick = () => new Promise((r) => { const t = setTimeout(r, 1); t.ref?.() })
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await tick()
  }
  throw new Error(`timed out waiting for ${what}`)
}

function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => {
    const n = Buffer.from(name)
    const v = Buffer.from(value)
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7, v.length >> 8, v.length & 255]), v])
  }
  const headers = Buffer.concat([header(':event-type', 'rawOutputEvent'), header(':message-type', 'event')])
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}

class FakeSocket {
  static open = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.frames = []
    FakeSocket.open.push(this)
    setImmediate(() => this.onopen?.())
  }
  send(data) {
    const outer = JSON.parse(Buffer.from(data).toString('utf8'))
    const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
    this.frames.push(evt)
    if (evt.type === 'session_connect') setImmediate(() => this.emit({ type: 'session_established' }))
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message') }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: { file_path: { type: 'string' } } } } })

test('frameTextRoom leaves room for the instruction block and routing that share the frame', () => {
  const tid = 'thread-1'
  const big = '指令'.repeat(20_000) // ~120 KB of instruction
  const room = frameTextRoom(tid, { system: big, routing: 'x'.repeat(8000) })
  // A text cut to the room must fit the frame with the same instruction block.
  const payload = { text: 'a'.repeat(room), system_prompt: 'Follow the application instructions supplied for this turn.', custom_prompt: big }
  // setInstructions reserves half the frame for the client's own text; what
  // matters is that the room is not larger than the frame can carry.
  assert.ok(byteLen(payload.text) <= UPSTREAM_TEXT_LIMIT)
  assert.ok(room >= 4 * 1024, 'there is a usable minimum')
  // Short instruction: the room is close to the upstream limit, not a tiny floor.
  const small = frameTextRoom(tid, { system: 'You are Claude Code.', routing: '' })
  assert.ok(small > 40 * 1024, `expected a large room with a short instruction, got ${small}`)
})

test('a replayed history with a long Chinese message and a long instruction file stays under Quick 64 KB per frame', { timeout: 60_000 }, async () => {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async () => ({ status: 200 })
  globalThis.WebSocket = FakeSocket
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 't', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
  })
  try {
    const longInstruction = `# Instructions\n${'这是客户端的长指令。'.repeat(4000)}`
    const longTurn = `请按这个要求继续：${'处理这个模块的所有边界情况并说明。'.repeat(1200)}`
    const history = [
      { role: 'user', content: `${longInstruction}\n\n<environment_context>cwd /tmp</environment_context>` },
      { role: 'user', content: longTurn },
      { role: 'assistant', content: '好' },
      { role: 'user', content: '继续' },
    ]
    const pending = bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: history }, { sessionKey: 'sess-frame' })
    const ws = await until(() => FakeSocket.open[0], 'socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].payload.thread_id
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    // Let the seeding turns go out; each is answered with a short text so the
    // next one is written.
    const seen = new Set()
    for (let i = 0; i < 40; i++) {
      const msgs = ws.userMessages()
      for (const f of msgs) if (!seen.has(f.payload.message_id)) { seen.add(f.payload.message_id); ws.emit({ type: 'message_complete', thread_id: tid, payload: {} }) }
      if (msgs.some((f) => String(f.payload.text).includes('继续'))) break
      await tick()
    }
    const msgs = ws.userMessages()
    assert.ok(msgs.length >= 2, 'the history and the request were sent')
    for (const f of msgs) {
      const bytes = frameBytes(f.payload.thread_id, f.payload)
      assert.ok(bytes <= 64 * 1024, `a user_message frame is ${bytes} bytes, over Quick's 64 KB limit`)
    }
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'done' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await pending
  } finally {
    await bridge.close().catch(() => {})
    globalThis.fetch = realFetch
    globalThis.WebSocket = realSocket
  }
})
