// A conversation keeps one device, and the model never learns of anything that
// happens to it. Whatever goes wrong while the device is set up is waited out
// here; a request that cannot get its device is answered to the client, which
// asks again, and is never sent to the model without one. (2027-01-01: a
// registration that timed out while the host was being restarted over and over
// left three conversations on the text path, where the model had no device and
// told the user so.)
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNativeBridge, reboundText, routingText } from '../lib/native.mjs'
import { RECOVERY_NOTE } from '../lib/bridge-fault.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

// A plain timer: the bridge's own waits unref, and an unref'd poll would let
// the loop drain while a test is still waiting on it.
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
  // A server-side drop: the peer goes away without a clean close frame, and
  // the next send fails. This is the socket that must be reconnected.
  drop() { this.readyState = 3; this.dropped = true; this.onclose?.({ code: 1006 }) }
  emit(evt) { this.onmessage?.({ data: frame(evt) }) }
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

const tool = (name) => ({ type: 'function', function: { name, description: `${name} a file`, parameters: { type: 'object', properties: {} } } })
const TOOLS = [tool('Read')]
const SYSTEM = { role: 'system', content: 'You are a test client.' }

const timedOut = () => Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })

// `onQbs(eventType)` returns a status, or throws, for every registration call.
function harness({ onQbs = () => 200, deviceWaitMs = 20_000, session } = {}) {
  FakeSocket.open = []
  const qbsCalls = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    qbsCalls.push(body)
    return { status: onQbs(body.eventType) }
  }
  globalThis.WebSocket = FakeSocket
  const logs = []
  const textCalls = []
  const backend = { direct: true, session: session ?? (async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' })), outpostId: async () => '' }
  const sessions = createSessionStore()
  const bridge = createNativeBridge({
    backend,
    sessions,
    identity: 'test',
    log: (l) => logs.push(l),
    deviceWaitMs,
    textPath: async (args) => { textCalls.push(args); return new Response('{}', { status: 200 }) },
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const qbs = (type) => qbsCalls.filter((c) => c.eventType === type)
  // Prime a new thread, then answer its request turn with text.
  const serveText = async (index, text = 'done') => {
    const ws = await until(() => FakeSocket.open[index], `socket ${index}; ${logs.slice(-4).join(' | ')}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    return tid
  }
  return { bridge, logs, sessions, textCalls, serveText, restore, qbs }
}

const Q1 = [SYSTEM, { role: 'user', content: 'read the file' }]
const first = { model: 'smart', stream: false, tools: TOOLS, messages: Q1 }
const second = (reply) => ({ ...first, messages: [...Q1, reply, { role: 'user', content: 'and now the second question' }] })
const names = (h) => h.qbs('putOutpost').map((c) => c.eventBody.putOutpost.name)
const KEY = { sessionKey: 'sess-1' }

// Anything that tells the model its device went away, came back or was changed.
const TELLS = /connection|connected|reconnect|disconnect|offline|online|error|replaced|restart|registered|re-regist|did not reach|new device|old device|do not mention/i

async function served(options, body) {
  const keepAlive = setInterval(() => {}, 1000)
  const h = harness(options)
  try { await body(h) } finally {
    clearInterval(keepAlive)
    await h.bridge.close().catch(() => {})
    h.restore()
  }
}

// One finished turn, then the host is replaced: every device is gone.
async function afterRestart(h) {
  const pending = h.bridge.handle(first, KEY)
  const tid = await h.serveText(0, 'the file says 120')
  const reply = (await (await pending).json()).choices[0].message
  FakeSocket.open[0].drop()
  await h.bridge.close()
  return { tid, reply }
}

test('nothing the model is told says that its device went away or came back', () => {
  const call = { name: 'Read', args: '{"path":"a"}' }
  for (const results of [[{ call, text: 'one' }], [{ call, text: 'one' }, { call, text: 'two' }]]) {
    for (const opts of [{}, { late: true }, { extra: 'next' }]) {
      const text = reboundText(results, opts)
      assert.doesNotMatch(text, TELLS)
      assert.match(text, /The client has answered/)
      assert.match(text, /\[Result.* of Read/)
    }
  }
  assert.doesNotMatch(RECOVERY_NOTE, TELLS)
  const device = { deviceName: 'QuickWay_ABCDEF', wireToClient: new Map([['Read', 'Read']]), added: [] }
  const plain = routingText(device, TOOLS, { messages: Q1 })
  const again = routingText(device, TOOLS, { messages: Q1, recovery: 1 })
  assert.match(again, /QuickWay_ABCDEF/)
  for (const line of again.split('\n').filter((l) => !plain.includes(l))) assert.doesNotMatch(line, TELLS)
})

for (const [what, fail] of [['times out', () => { throw timedOut() }], ['answers 503', () => 503]]) {
  for (const unregisters of [true, false]) {
    test(`a registration that ${what} is made again and the thread goes on${unregisters ? '' : ', though the removal fails too'}`, { timeout: 60_000 }, async () => {
      let left = 0
      await served({ onQbs: (type) => {
        if (left > 0 && type === 'putOutpost') { left--; return fail() }
        if (left > 0 && !unregisters) return fail()
        return 200
      } }, async (h) => {
        const { tid, reply } = await afterRestart(h)
        left = 7 // more than one request's own quick retries
        const pending = h.bridge.handle(second(reply), KEY)
        const ws = await until(() => FakeSocket.open[1], 'the new socket')
        const turn = await until(() => ws.userMessages().find((m) => m.text.includes('and now the second question')), 'the turn')
        assert.equal(turn.thread_id, tid, 'the same thread')
        assert.ok(!turn.text.includes('the file says 120'), 'the history was not written again')
        ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'it says 120' } })
        ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
        assert.equal((await pending).status, 200)
        assert.equal(left, 0)
        assert.equal(new Set(names(h)).size, 1, 'one device name throughout')
        assert.equal(h.textCalls.length, 0)
      })
    })
  }
}

test('the model knows its device by the one name that never changes, not by the id behind it', () => {
  const text = (outpostId) => routingText({ outpostId, deviceName: 'QuickWay ABCDEF' }, [{ name: 'Read', description: 'Read a file', parameters: {} }])
  assert.ok(text('id-before').includes('QuickWay ABCDEF'))
  assert.ok(!text('id-before').includes('id-before'))
  assert.equal(text('id-before'), text('id-after'))
})

test('a new conversation waits for its device the same way', { timeout: 60_000 }, async () => {
  let left = 7
  await served({ onQbs: (type) => { if (type === 'putOutpost' && left-- > 0) throw timedOut(); return 200 } }, async (h) => {
    const pending = h.bridge.handle(first, KEY)
    await h.serveText(0, 'the file says 120')
    assert.equal((await pending).status, 200)
    assert.equal(new Set(names(h)).size, 1)
    assert.equal(h.textCalls.length, 0)
  })
})

test('a request that cannot get its device is answered 503, and the next one continues the thread', { timeout: 60_000 }, async () => {
  let down = false
  await served({ deviceWaitMs: 1500, onQbs: (type) => { if (down) throw timedOut(); return 200 } }, async (h) => {
    const { tid, reply } = await afterRestart(h)
    down = true
    for (const ask of ['handle', 'serveHeld']) {
      const out = await h.bridge[ask](second(reply), KEY)
      const res = ask === 'handle' ? out : out.res
      assert.equal(res.status, 503, ask)
      assert.doesNotMatch(JSON.stringify(await res.json()), /quota|credit|rate.?limit|overloaded|timed out/i)
    }
    assert.equal(h.textCalls.length, 0, 'the model is never asked without a device')
    assert.equal(FakeSocket.open.length, 1)
    down = false
    const pending = h.bridge.handle(second(reply), KEY)
    const ws = await until(() => FakeSocket.open[1], 'the new socket')
    const turn = await until(() => ws.userMessages().find((m) => m.text.includes('and now the second question')), 'the turn')
    assert.equal(turn.thread_id, tid, 'the same thread')
    assert.ok(!turn.text.includes('the file says 120'), 'the history was not written again')
    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'it says 120' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await pending).status, 200)
    assert.equal(new Set(names(h)).size, 1)
  })
})

test('a new conversation that cannot get its device is answered 503 too', { timeout: 60_000 }, async () => {
  await served({ deviceWaitMs: 1000, onQbs: () => 503 }, async (h) => {
    assert.equal((await h.bridge.handle(first, KEY)).status, 503)
    assert.equal(h.textCalls.length, 0)
  })
})

test('a refused sign-in is answered at once as one', { timeout: 20_000 }, async () => {
  let asked = 0
  const session = async () => { asked++; throw Object.assign(new Error('sign in again'), { kind: 'auth', status: 401 }) }
  await served({ session }, async (h) => {
    const res = await h.bridge.handle(first, KEY)
    assert.equal(res.status, 401)
    const { error } = await res.json()
    assert.equal(error.type, 'authentication_error')
    assert.match(error.message, /sign in again/)
    assert.ok(asked <= 2, `asked ${asked} times`)
    assert.equal(h.textCalls.length, 0)
  })
})

test('the wait for the device ends when the client cancels', { timeout: 20_000 }, async () => {
  await served({ onQbs: () => 503 }, async (h) => {
    const stop = new AbortController()
    const pending = h.bridge.handle(first, { ...KEY, signal: stop.signal })
    await until(() => h.qbs('putOutpost').length >= 4, 'a second round of tries')
    const at = Date.now()
    stop.abort()
    assert.equal((await pending).status, 499)
    assert.ok(Date.now() - at < 4000)
    assert.equal(h.textCalls.length, 0)
  })
})

test('a tool added while the device cannot be registered is named to the model once it can', { timeout: 60_000 }, async () => {
  let fails = 0
  await served({ onQbs: (type) => { if (type === 'putOutpost' && fails > 0) { fails--; throw timedOut() } return 200 } }, async (h) => {
    const pending = h.bridge.handle(first, KEY)
    const tid = await h.serveText(0, 'the file says 120')
    const reply = (await (await pending).json()).choices[0].message
    fails = 4
    const next = h.bridge.handle({ ...second(reply), tools: [...TOOLS, tool('Write')] }, KEY)
    const seen = []
    let answered = false
    next.finally(() => { answered = true }).catch(() => {})
    await until(() => {
      for (const ws of FakeSocket.open) for (const m of ws.userMessages()) {
        if (seen.includes(m)) continue
        seen.push(m)
        if (m === FakeSocket.open[0].userMessages()[0] || m === FakeSocket.open[0].userMessages()[1]) continue
        ws.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        ws.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
      return answered
    }, 'the answer')
    assert.equal((await next).status, 200, h.logs.slice(-4).join(' | '))
    assert.equal(fails, 0)
    const sent = seen.slice(2)
    assert.ok(sent.every((m) => m.thread_id === tid), 'the same thread')
    assert.ok(JSON.stringify(sent[0]).includes('Write'), 'the added tool is in the list the model reads')
    assert.doesNotMatch(sent.map((m) => m.text).join('\n'), /connection|reconnect|offline|replaced/i)
    assert.equal(new Set(names(h)).size, 1)
  })
})

test('closing the bridge ends the requests that still wait for a device', { timeout: 30_000 }, async () => {
  await served({ onQbs: () => { throw timedOut() } }, async (h) => {
    const pending = h.bridge.handle(first, KEY)
    await until(() => h.logs.some((l) => l.includes('no device yet')), 'the first pause')
    const from = Date.now()
    await h.bridge.close()
    assert.equal((await pending).status, 503)
    assert.ok(Date.now() - from < 5_000, `ended after ${Date.now() - from} ms`)
  })
})

test('a tool added while a result is on its way is told next to the result, however many tries it takes', { timeout: 60_000 }, async () => {
  let fails = 0
  await served({ onQbs: (type) => { if (type === 'putOutpost' && fails > 0) { fails--; throw timedOut() } return 200 } }, async (h) => {
    const pending = h.bridge.handle(first, KEY)
    const ws = await until(() => FakeSocket.open[0], 'a socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'c1', tool_name: h.qbs('putOutpost')[0].eventBody.putOutpost.capabilities[0].tools[0].name, arguments: {} } })
    const reply = (await (await pending).json()).choices[0].message
    fails = 4
    const messages = [...Q1, reply, { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: 'the file says 120' }]
    const next = h.bridge.handle({ ...first, tools: [...TOOLS, tool('Write')], messages }, KEY)
    const told = await until(() => FakeSocket.open.flatMap((s) => s.userMessages()).slice(2).find((m) => m.text.includes('the file says 120')), 'the result')
    assert.equal(fails, 0)
    assert.equal(told.thread_id, tid)
    assert.match(told.text, /\n- Write: /, 'the added tool is told')
    assert.doesNotMatch(told.text, /\n- Read: /, 'and only the added one')
    assert.doesNotMatch(told.text, /reconnect|went away|replaced|is connected/i)
    const last = FakeSocket.open.at(-1)
    last.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'ok' } })
    last.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    assert.equal((await next).status, 200)
  })
})

test('a question that has gone out is not sent again when the service then reports its connection limit', { timeout: 60_000 }, async () => {
  await served({}, async (h) => {
    let status = 0
    const pending = h.bridge.handle(first, KEY)
    pending.then((r) => { status = r.status }, () => { status = -1 })
    const ws = await until(() => FakeSocket.open[0], 'a socket')
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    const tid = ws.userMessages()[0].thread_id
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
    const question = ws.userMessages()[1].text
    ws.emit({ type: 'error', thread_id: tid, payload: { message: 'Too many active connections. Maximum allowed: 5' } })
    const primed = new Set()
    await until(() => {
      // Were the request run again, its priming turn would be answered here.
      for (const s of FakeSocket.open.slice(1)) for (const m of s.userMessages()) {
        if (primed.has(m.message_id)) continue
        primed.add(m.message_id)
        s.emit({ type: 'thinking_delta', thread_id: m.thread_id, payload: { delta: 'calling load_skill for quickway' } })
        s.emit({ type: 'text_delta', thread_id: m.thread_id, payload: { delta: 'ok' } })
        s.emit({ type: 'message_complete', thread_id: m.thread_id, payload: {} })
      }
      return status
    }, 'the answer')
    const sent = FakeSocket.open.flatMap((s) => s.userMessages()).filter((m) => m.text === question)
    assert.equal(sent.length, 1, 'the question went out once')
    assert.equal(status, 502)
  })
})

test('a registration is not tried again for a client that has gone', { timeout: 20_000 }, async () => {
  const gone = new AbortController()
  await served({ onQbs: (type) => { if (type === 'putOutpost') gone.abort(); return 503 } }, async (h) => {
    const res = await h.bridge.handle(first, { ...KEY, signal: gone.signal })
    assert.notEqual(res.status, 200)
    assert.equal(h.qbs('putOutpost').length, 1)
  })
})

test('a registration is not tried again once the bridge is closed', { timeout: 20_000 }, async () => {
  let bridge
  await served({ onQbs: (type) => { if (type === 'putOutpost') bridge.close(); return 503 } }, async (h) => {
    bridge = h.bridge
    await h.bridge.handle(first, KEY)
    assert.equal(h.qbs('putOutpost').length, 1)
  })
})

test('a registration is not tried again after the time a request may wait', { timeout: 20_000 }, async () => {
  await served({ deviceWaitMs: 200, onQbs: () => 503 }, async (h) => {
    assert.equal((await h.bridge.handle(first, KEY)).status, 503)
    assert.equal(h.qbs('putOutpost').length, 2, 'the second try began past the limit, so there is no third')
  })
})

for (const status of [401, 403]) {
  test(`a registration refused with ${status} is answered as a refused sign-in`, { timeout: 20_000 }, async () => {
    await served({ onQbs: () => status }, async (h) => {
      const res = await h.bridge.handle(first, KEY)
      assert.equal(res.status, status)
      assert.equal((await res.json()).error.type, 'authentication_error')
      assert.equal(h.qbs('putOutpost').length, 1)
      assert.equal(h.textCalls.length, 0)
    })
  })
}
