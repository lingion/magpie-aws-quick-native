// The upstream allows few open connections per account: every socket and ping
// timer the transport opens must be accounted for.
import test from 'node:test'
import assert from 'node:assert/strict'
import { QuickSocket } from '../lib/quickws.mjs'

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what) {
  for (let i = 0; i < 400; i++) { if (fn()) return; await tick() }
  throw new Error(`timed out waiting for ${what}`)
}

function frame(evt) {
  const body = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(evt), 'utf8').toString('base64') }), 'utf8')
  const header = (name, value) => {
    const n = Buffer.from(name)
    const v = Buffer.from(value)
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7, v.length >> 8, v.length & 255]), v])
  }
  const headers = header(':event-type', 'rawOutputEvent')
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0)
  prelude.writeUInt32BE(headers.length, 4)
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)])
}

// Sockets that open and acknowledge only as the test says, with every socket
// and every live interval counted.
function world({ open = true, ack = true } = {}) {
  const sockets = []
  const intervals = new Set()
  const real = { ws: globalThis.WebSocket, set: globalThis.setInterval, clear: globalThis.clearInterval }
  globalThis.setInterval = (fn, ms) => { const t = real.set(fn, ms); intervals.add(t); return t }
  globalThis.clearInterval = (t) => { intervals.delete(t); real.clear(t) }
  globalThis.WebSocket = class {
    constructor() {
      this.readyState = 0
      this.frames = []
      sockets.push(this)
      if (open) setImmediate(() => this.open())
    }
    open() { if (this.readyState === 0) { this.readyState = 1; this.onopen?.() } }
    send(data) {
      const outer = JSON.parse(Buffer.from(data).toString('utf8'))
      const evt = JSON.parse(Buffer.from(outer.payload.payload, 'base64').toString('utf8'))
      this.frames.push(evt)
      if (ack && evt.type === 'session_connect') setImmediate(() => this.ack())
    }
    ack() { this.onmessage?.({ data: frame({ type: 'session_established' }) }) }
    close() { this.drop(1000) }
    drop(code = 1006) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.onclose?.({ code })
    }
  }
  const socket = (getSession = async () => ({ ws_host: 'ws.example', id_token: 't' })) => new QuickSocket({ getSession, outpostId: '' })
  return {
    sockets, intervals, socket,
    open: () => sockets.filter((s) => s.readyState !== 3).length,
    restore() {
      for (const t of intervals) real.clear(t)
      Object.assign(globalThis, { WebSocket: real.ws, setInterval: real.set, clearInterval: real.clear })
    },
  }
}

test('a socket the server drops takes its ping timer with it, and close leaves none', async () => {
  const w = world()
  try {
    const s = w.socket()
    for (let i = 0; i < 5; i++) {
      await s.connect()
      w.sockets.at(-1).drop()
      assert.equal(w.intervals.size, 0, 'the dropped socket left its ping behind')
    }
    await s.connect()
    assert.equal(w.intervals.size, 1)
    await s.close()
    assert.equal(w.intervals.size, 0)
    assert.equal(w.open(), 0)
  } finally { w.restore() }
})

test('a second caller during the handshake waits for the server to acknowledge the session', async () => {
  const w = world({ ack: false })
  try {
    const s = w.socket()
    const first = s.connect()
    await until(() => w.sockets[0]?.frames.length === 1, 'session_connect')
    let second = false
    const other = s.connect().then(() => { second = true })
    await tick(20)
    assert.equal(second, false, 'connect() returned before the session was established')
    w.sockets[0].ack()
    await Promise.all([first, other])
    assert.equal(second, true)
    assert.equal(w.sockets.length, 1)
    await s.close()
  } finally { w.restore() }
})

test('a connect that times out closes its socket, and the next connect opens a fresh one', async () => {
  const w = world({ open: false })
  // fire the transport's 30 s connect timer by hand
  const realTimeout = globalThis.setTimeout
  let expire
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms === 30_000) { expire = fn; return realTimeout(() => {}, 0) }
    return realTimeout(fn, ms, ...rest)
  }
  try {
    const s = w.socket()
    const failed = assert.rejects(s.connect(), { kind: 'timeout' })
    await until(() => expire, 'the connect timer')
    expire()
    await failed
    assert.equal(w.open(), 0, 'the timed out socket was left in place')
    w.sockets[0].open() // too late: the socket is closed
    expire = null
    const again = s.connect()
    await until(() => w.sockets.length === 2, 'a second socket')
    w.sockets[1].open()
    await again
    assert.equal(w.open(), 1)
    await s.close()
    assert.equal(w.open(), 0)
    assert.equal(w.intervals.size, 0)
  } finally { globalThis.setTimeout = realTimeout; w.restore() }
})

// How a connect ends, without waiting for it: the handshake wait is bounded at 8 s.
function outcome(promise) {
  const seen = { state: 'pending' }
  promise.then(() => { seen.state = 'resolved' }, (e) => { seen.state = `rejected: ${e.message}` })
  return seen
}

test('closing while the session token is still being fetched opens no socket', async () => {
  const w = world()
  try {
    let give
    const s = w.socket(() => new Promise((r) => { give = r }))
    const connecting = outcome(s.connect())
    await s.close()
    give({ ws_host: 'ws.example', id_token: 't' })
    await tick(20)
    assert.match(connecting.state, /^rejected/)
    assert.equal(w.sockets.length, 0)
  } finally { w.restore() }
})

test('closing while the socket is opening ends the connect at once', async () => {
  const w = world({ open: false })
  try {
    const s = w.socket()
    const connecting = outcome(s.connect())
    await until(() => w.sockets.length === 1, 'the socket')
    await s.close()
    await tick(20)
    assert.match(connecting.state, /^rejected/)
    assert.equal(w.open(), 0)
    assert.equal(w.intervals.size, 0)
  } finally { w.restore() }
})

test('closing during the handshake ends the connect and starts no ping', async () => {
  const w = world({ ack: false })
  try {
    const s = w.socket()
    const connecting = outcome(s.connect())
    await until(() => w.sockets[0]?.frames.length === 1, 'session_connect')
    await s.close()
    await tick(20)
    assert.match(connecting.state, /^rejected/)
    assert.equal(w.open(), 0)
    assert.equal(w.intervals.size, 0)
  } finally { w.restore() }
})

test('a socket the server drops during the handshake fails the connect and starts no ping', async () => {
  const w = world({ ack: false })
  try {
    const s = w.socket()
    const connecting = outcome(s.connect())
    await until(() => w.sockets[0]?.frames.length === 1, 'session_connect')
    w.sockets[0].drop()
    await tick(20)
    assert.match(connecting.state, /^rejected/)
    assert.equal(w.intervals.size, 0)
  } finally { w.restore() }
})

test('a closed socket stays closed: a later connect opens nothing', async () => {
  const w = world()
  try {
    const s = w.socket()
    await s.connect()
    await s.close()
    const again = outcome(s.connect())
    await tick(20)
    assert.match(again.state, /^rejected/)
    assert.equal(w.sockets.length, 1)
    assert.equal(w.open(), 0)
    assert.equal(w.intervals.size, 0)
  } finally { w.restore() }
})
