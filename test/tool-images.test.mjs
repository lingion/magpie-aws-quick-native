// Antigravity, configured by Magpie for the OpenAI format, answers a picture
// read with one line of text and leaves the picture out (yetone/magpie#9487).
// The model then turned the file into Base64 text to look at it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, utimesSync, mkdirSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNativeBridge } from '../lib/native.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'
import { imagesOf, textOf } from '../lib/translate.mjs'
import { fillToolImages } from '../lib/tool-images.mjs'

const dir = mkdtempSync(join(tmpdir(), 'tool-images-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const file = (name, data = PNG) => { const p = join(dir, name); writeFileSync(p, data); return p }
const stamp = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
const answer = (at = Date.now(), type = 'image/png') => JSON.stringify({ output: `Created At: ${stamp(at)}\nCompleted At: ${stamp(at)}\nShowing binary file of type ${type}` })
const callFor = (id, path, name = 'read_file', key = 'Path') => ({ id, type: 'function', function: { name, arguments: JSON.stringify({ [key]: path }) } })
const read = (id, path, more = {}) => [
  { role: 'assistant', content: null, tool_calls: [callFor(id, path, more.name, more.key)] },
  { role: 'tool', tool_call_id: id, content: more.content ?? answer(more.at, more.type) },
]
const filled = async (path, more) => { const c = read('c1', path, more); return (await fillToolImages(c, c)) }

test('the picture is read from the path of the call', async () => {
  const c = read('c1', file('a.png'))
  const before = JSON.stringify(c)
  const got = await fillToolImages(c, c)
  const [img] = imagesOf(got.messages[1].content)
  assert.equal(img.mimeType, 'image/png')
  assert.equal(img.data, PNG.toString('base64'))
  assert.match(textOf(got.messages[1].content), /Showing binary file/)
  assert.equal(got.note, '')
  assert.equal(JSON.stringify(c), before, 'the conversation itself is left as it was')
})

test('prefixed tool names, other path keys, parts content and file URLs are understood', async () => {
  const p = file('with space.png')
  assert.equal(imagesOf((await filled(p, { name: 'mcp_ide-tools_read_file' })).messages[1].content).length, 1)
  assert.equal(imagesOf((await filled(p, { name: 'view_file', key: 'AbsolutePath' })).messages[1].content).length, 1)
  assert.equal(imagesOf((await filled(new URL(`file://${p}`).href)).messages[1].content).length, 1)
  assert.equal(imagesOf((await filled(p, { content: [{ type: 'text', text: answer() }] })).messages[1].content).length, 1)
})

test('the type comes from the file, not from the line', async () => {
  const jpg = file('really.png', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
  assert.equal(imagesOf((await filled(jpg)).messages[1].content)[0].mimeType, 'image/jpeg')
})

test('nothing is read for other tools, other results, relative and network paths', async () => {
  const p = file('b.png')
  const untouched = async (path, more) => {
    const got = await filled(path, more)
    assert.equal(imagesOf(got.messages[1].content).length, 0)
    assert.equal(got.note, '')
  }
  await untouched(p, { name: 'exec_command' })
  await untouched(p, { content: 'hello' })
  await untouched(p, { content: 'The README says: Showing binary file of type image/png\nand goes on' })
  await untouched(p, { content: JSON.stringify({ output: 'Showing binary file of type application/pdf' }) })
  await untouched('b.png')
  await untouched('//host/share/b.png')
  await untouched('\\\\host\\share\\b.png')
})

test('a picture that did arrive is not added twice', async () => {
  const p = file('c.png')
  const content = [{ type: 'text', text: 'Showing binary file of type image/png' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } }]
  assert.equal(imagesOf((await filled(p, { content })).messages[1].content).length, 1)
})

test('a file that is no picture never goes out, whatever its name', async () => {
  const got = await filled(file('secret.png', 'PRIVATE KEY'))
  assert.equal(imagesOf(got.messages[1].content).length, 0)
  assert.ok(!JSON.stringify(got).includes('PRIVATE KEY'))
  assert.match(got.note, /secret\.png/)
})

test('missing files, folders and pipes end in a note, at once', { timeout: 5000 }, async () => {
  mkdirSync(join(dir, 'folder.png'))
  execFileSync('mkfifo', [join(dir, 'pipe.png')])
  symlinkSync(join(dir, 'pipe.png'), join(dir, 'link.png'))
  for (const name of ['gone.png', 'folder.png', 'pipe.png', 'link.png']) {
    const got = await filled(join(dir, name))
    assert.equal(imagesOf(got.messages[1].content).length, 0, name)
    assert.match(got.note, new RegExp(name.replace('.', '\\.')))
  }
})

test('a file changed after it was read is not passed off as what was read', async () => {
  const p = file('changed.png')
  const got = await filled(p, { at: Date.now() - 60_000 })
  assert.equal(imagesOf(got.messages[1].content).length, 0)
  assert.match(got.note, /changed.*read it again/i)
  assert.equal(imagesOf((await filled(p)).messages[1].content).length, 1, 'read again, it is attached')
})

test('a picture over the limit is named with a way on', async () => {
  const got = await filled(file('big.png', Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)])))
  assert.equal(imagesOf(got.messages[1].content).length, 0)
  assert.match(got.note, /big\.png.*3 MB.*smaller copy/s)
})

test('only the newest pictures are read, the others are named', async () => {
  const c = [1, 2, 3, 4, 5].flatMap((n) => read(`c${n}`, file(`n${n}.png`)))
  const got = await fillToolImages(c, c, { max: 4 })
  assert.deepEqual(got.messages.filter((m) => m.role === 'tool').map((m) => imagesOf(m.content).length), [0, 1, 1, 1, 1])
  assert.match(got.note, /n1\.png/)
})

test('many missing pictures take one short note, the newest named', async () => {
  const c = Array.from({ length: 200 }, (_, n) => read(`c${n}`, join(dir, `${'long '.repeat(30)}${n}.png`))).flat()
  const { note } = await fillToolImages(c, c, { max: 4 })
  assert.ok(Buffer.byteLength(note) <= 1500, `${Buffer.byteLength(note)} bytes`)
  assert.match(note, /199\.png/)
  assert.match(note, /\d+ more pictures/)
})

test('a file replaced by one with an older date is not passed off as what was read', async () => {
  const p = file('swapped.png')
  const old = new Date(Date.now() - 7200_000)
  utimesSync(p, old, old)
  const got = await filled(p, { at: Date.now() - 3600_000 })
  assert.equal(imagesOf(got.messages[1].content).length, 0)
  assert.match(got.note, /changed.*read it again/i)
})

// The time of the read is what a later change of the file is measured against.
// A client that sends none (Antigravity does not always) cannot be asked for
// one: reading again gives the same result, and every picture stayed unseen.
test('a result that gives no usable time of the read still gets its picture', async () => {
  const p = file('untimed.png')
  const go = (ms) => { const d = new Date(ms); const n = (v, w = 2) => String(v).padStart(w, '0'); return `${d.getUTCFullYear()}-${n(d.getUTCMonth() + 1)}-${n(d.getUTCDate())} ${n(d.getUTCHours())}:${n(d.getUTCMinutes())}:${n(d.getUTCSeconds())}.123456789 +0000 UTC m=+12.5` }
  for (const when of [
    '',
    'Created At: \nCompleted At: \n',
    'Completed At: yesterday-ish\n',
    `Completed At: ${stamp(Date.now() + 86_400_000)}\n`,
    `Completed At: ${stamp(Date.now())}\r\n`,
    `Completed At: ${stamp(Date.now())}  \n`,
    `Completed At: ${go(Date.now())}\n`,
  ]) {
    const got = await filled(p, { content: `${when}Showing binary file of type image/png` })
    assert.equal(imagesOf(got.messages[1].content).length, 1, `${JSON.stringify(when)} ${got.note}`)
    assert.equal(got.note, '', when)
  }
})

test('a time written with a space, an offset and a zone name is read as that time', async () => {
  // Read with the zone name, "+0800 CST" is taken for a US zone, half a day off.
  const p = file('zoned.png')
  const local = (ms) => { const d = new Date(ms + 8 * 3600_000); const n = (v) => String(v).padStart(2, '0'); return `${d.getUTCFullYear()}-${n(d.getUTCMonth() + 1)}-${n(d.getUTCDate())} ${n(d.getUTCHours())}:${n(d.getUTCMinutes())}:${n(d.getUTCSeconds())} +0800 CST` }
  const fresh = await filled(p, { content: `Completed At: ${local(Date.now())}\nShowing binary file of type image/png` })
  assert.equal(imagesOf(fresh.messages[1].content).length, 1, fresh.note)
  // The same form, from before the file was last written: that change still counts.
  const p2 = file('zoned-changed.png')
  const stale = await filled(p2, { content: `Completed At: ${local(Date.now() - 3600_000)}\nShowing binary file of type image/png` })
  assert.equal(imagesOf(stale.messages[1].content).length, 0)
  assert.match(stale.note, /changed.*read it again/i)
})

test('the log says how many were read and why the others were not, without their paths', async () => {
  const lines = []
  const ok = file('logged-ok.png')
  const gone = join(dir, 'logged-gone.png')
  const text = file('logged-text.png', Buffer.from('not a picture'))
  const changed = file('logged-changed.png')
  const convo = [
    ...read('c1', ok), ...read('c2', gone), ...read('c3', text),
    ...read('c4', changed, { at: Date.now() - 3600_000 }),
    ...read('c5', ok, { content: 'Completed At: Thu 12/24 下午 ١٢ \u009b31m\u202e²\nShowing binary file of type image/png' }),
  ]
  await fillToolImages(convo, convo, { log: (l) => lines.push(l) })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^2 of 5 picture\(s\) the client only named read from disk/)
  assert.match(lines[0], /not read: /)
  assert.match(lines[0], /1 × the file is no longer there/)
  assert.match(lines[0], /1 × its content is not a PNG, JPEG, GIF or WebP picture/)
  assert.match(lines[0], /1 × the file may have changed since it was read/)
  assert.match(lines[0], /1 without a usable time of the read \("Aaa 99\/99 aa 99 \?99a\?9"\)/)
  assert.ok(!lines[0].includes(dir) && !lines[0].includes('logged-'), lines[0])
  assert.ok(/^[ -~×]+$/.test(lines[0]), `plain printable text only: ${JSON.stringify(lines[0])}`)
  // More than one turn takes: the oldest are left out, and the log says so in whole words.
  lines.length = 0
  const many = [...read('m1', ok), ...read('m2', ok), ...read('m3', ok)]
  await fillToolImages(many, many, { max: 2, log: (l) => lines.push(l) })
  assert.deepEqual(lines, ['2 of 3 picture(s) the client only named read from disk; not read: 1 × more pictures than one turn takes'])
  // Nothing to say when every one was read with its time.
  lines.length = 0
  const fine = read('c1', ok)
  await fillToolImages(fine, fine, { log: (l) => lines.push(l) })
  assert.deepEqual(lines, ['1 of 1 picture(s) the client only named read from disk'])
})

test('a ".." path is refused, a symbolic link that was there before the read is followed', async () => {
  mkdirSync(join(dir, 'private'))
  mkdirSync(join(dir, 'work'))
  file('private/kept.png')
  symlinkSync(join(dir, 'private'), join(dir, 'work', 'shortcut'))
  symlinkSync(join(dir, 'private', 'kept.png'), join(dir, 'work', 'alias.png'))
  symlinkSync('shortcut/kept.png', join(dir, 'work', 'relative.png'))
  for (const path of [
    `${dir}/work/../private/kept.png`,
    `file://${dir}/work/%2e%2e/private/kept.png`,
  ]) {
    const got = await filled(path)
    assert.equal(imagesOf(got.messages[1].content).length, 0, path)
    assert.match(got.note, /not attached: .*"\.\."/, path)
  }
  for (const path of [
    join(dir, 'work', 'alias.png'),
    join(dir, 'work', 'shortcut', 'kept.png'),
    join(dir, 'work', 'relative.png'),
    `file://${join(dir, 'work', 'alias.png')}`,
    join(dir, 'private', 'kept.png'),
  ]) {
    const got = await filled(path)
    assert.equal(imagesOf(got.messages[1].content).length, 1, `${path} ${got.note}`)
  }
})

test('a symbolic link made or retargeted after the read is refused', async () => {
  const at = join(dir, 'moved')
  mkdirSync(at)
  for (const name of ['first', 'second']) { mkdirSync(join(at, name)); writeFileSync(join(at, name, 'p.png'), PNG) }
  symlinkSync(join(at, 'first'), join(at, 'folder'))
  symlinkSync(join(at, 'first', 'p.png'), join(at, 'alias.png'))
  symlinkSync(join(at, 'first'), join(at, 'inner'))
  symlinkSync(join(at, 'inner', 'p.png'), join(at, 'chain.png'))
  // Milliseconds kept, so that the wait only has to exceed the clock slack.
  const read = new Date().toISOString()
  const content = JSON.stringify({ output: `Completed At: ${read}\nShowing binary file of type image/png` })
  await new Promise((r) => setTimeout(r, 2100))
  for (const name of ['folder', 'alias.png', 'inner']) rmSync(join(at, name))
  symlinkSync(join(at, 'second'), join(at, 'folder'))
  symlinkSync(join(at, 'second', 'p.png'), join(at, 'alias.png'))
  symlinkSync(join(at, 'second'), join(at, 'inner'))
  symlinkSync(join(at, 'second', 'p.png'), join(at, 'new.png'))
  for (const name of ['folder/p.png', 'alias.png', 'chain.png', 'new.png']) {
    const got = await filled(join(at, name), { content })
    assert.equal(imagesOf(got.messages[1].content).length, 0, name)
    assert.match(got.note, /not attached: a symbolic link .*read it again/, name)
  }
  // The files themselves did not change.
  assert.equal(imagesOf((await filled(join(at, 'second', 'p.png'), { content })).messages[1].content).length, 1)
})

test('disk pictures can be switched off', async () => {
  process.env.AWS_QUICK_LOCAL_IMAGES = '0'
  try {
    const got = await filled(file('off.png'))
    assert.equal(imagesOf(got.messages[1].content).length, 0)
    assert.equal(got.note, '')
  } finally { delete process.env.AWS_QUICK_LOCAL_IMAGES }
})

const tick = () => new Promise((r) => setTimeout(r, 1))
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
  userMessages() { return this.frames.filter((f) => f.type === 'user_message').map((f) => f.payload) }
}

function nativeHarness() {
  FakeSocket.open = []
  const realFetch = globalThis.fetch
  const realSocket = globalThis.WebSocket
  // Asked at each call, so that a test can answer uploads its own way.
  const net = { fetch: async () => ({ status: 200 }) }
  globalThis.fetch = (...a) => net.fetch(...a)
  globalThis.WebSocket = FakeSocket
  const logs = []
  const bridge = createNativeBridge({
    backend: { session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }) },
    sessions: createSessionStore(),
    identity: 'test',
    log: (l) => logs.push(l),
    quotaProbe: async () => ({ error: 'probe unavailable' }),
  })
  const restore = () => { globalThis.fetch = realFetch; globalThis.WebSocket = realSocket }
  const priming = async (i = 0) => {
    const ws = await until(() => FakeSocket.open[i], `socket ${i}`)
    await until(() => ws.userMessages().length >= 1, 'the priming turn')
    return { ws, tid: ws.userMessages()[0].thread_id }
  }
  const loadSkill = async (ws, tid) => {
    ws.emit({ type: 'thinking_delta', thread_id: tid, payload: { delta: 'calling load_skill for quickway' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    await until(() => ws.userMessages().length >= 2, 'the request turn')
  }
  return { bridge, logs, net, restore, priming, loadSkill }
}

const reply = (ws, tid, text) => {
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}
const readTool = { type: 'function', function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: { Path: { type: 'string' } } } } }
const ask = (h, messages) => h.bridge.handle({ model: 'smart', stream: false, tools: [readTool], messages }, { sessionKey: 'agy' })
const run = (name, fn) => test(name, { timeout: 30_000 }, async () => {
  const h = nativeHarness()
  try { await fn(h) } finally {
    await h.bridge.close().catch(() => {})
    h.restore()
  }
})

run('native: the picture goes back with the tool result', async (h) => {
  const p = file('native.png')
  const first = [{ role: 'user', content: '看图' }]
  const pending = ask(h, first)
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  const wire = /[\w-]*quickway[\w-]*read_file/i.exec(JSON.stringify(ws.userMessages()))?.[0] ?? 'read_file'
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'q1', tool_name: wire, arguments: { Path: p } } })
  const message = (await (await pending).json()).choices[0].message
  const next = ask(h, [...first, message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: answer() }])
  const sent = await until(() => ws.frames.find((f) => f.type === 'tool_result'), 'the result')
  assert.deepEqual(sent.payload.result.content.slice(1), [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }])
  reply(ws, tid, '红色')
  assert.equal((await next).status, 200)
})

run('native: why a picture is missing stands before the result', async (h) => {
  const first = [{ role: 'user', content: '看图' }]
  const pending = ask(h, first)
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  const wire = /[\w-]*quickway[\w-]*read_file/i.exec(JSON.stringify(ws.userMessages()))?.[0] ?? 'read_file'
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'q1', tool_name: wire, arguments: { Path: join(dir, 'nowhere.png') } } })
  const message = (await (await pending).json()).choices[0].message
  const next = ask(h, [...first, message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: answer() }])
  const sent = await until(() => ws.frames.find((f) => f.type === 'tool_result'), 'the result')
  assert.match(sent.payload.result.content[0].text, /nowhere\.png[\s\S]*Showing binary file/)
  reply(ws, tid, '没有')
  assert.equal((await next).status, 200)
})

run('native: a new thread gets the picture with the request', async (h) => {
  const pending = ask(h, [{ role: 'user', content: '看图' }, ...read('c1', file('fresh.png'))])
  const { ws, tid } = await h.priming()
  await h.loadSkill(ws, tid)
  assert.equal(ws.userMessages()[1].attachments?.length, 1)
  reply(ws, tid, '红色')
  assert.equal((await pending).status, 200)
})

run('text path: the picture goes out with the turn, and a missing one is named', async () => {
  const outpost = {
    direct: true,
    outpostId: async () => '',
    session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }),
  }
  const messages = [{ role: 'user', content: '看图' }, ...read('c1', file('text.png')), ...read('c2', join(dir, 'absent.png')).slice(0)]
  messages.splice(1, 4, { role: 'assistant', content: null, tool_calls: [...messages[1].tool_calls, ...messages[3].tool_calls] }, messages[2], messages[4])
  const pending = handleChatCompletions({
    body: { model: 'smart', stream: false, messages },
    outpostMgr: { ensure: async () => outpost },
    sessions: createSessionStore(),
    options: { identity: 'tool-images', log: () => {} },
  })
  const ws = await until(() => FakeSocket.open[0], 'the socket')
  await until(() => ws.userMessages().length, 'the turn')
  const turn = ws.userMessages()[0]
  assert.equal(turn.attachments?.length, 1)
  assert.match(turn.text, /absent\.png/)
  reply(ws, turn.thread_id, '红色')
  assert.equal((await pending).status, 200)
})

const textAsk = (messages, { tools, ...more } = {}) => handleChatCompletions({
  body: { model: 'smart', stream: false, messages, ...(tools ? { tools } : {}) },
  outpostMgr: { ensure: async () => ({
    direct: true, outpostId: async () => '',
    session: async () => ({ tenant_url: 'https://tenant.example', id_token: 'test-token', ws_host: 'ws.example', actor_arn: '' }),
  }) },
  sessions: createSessionStore(),
  options: { identity: `tool-images-${Math.random()}`, log: () => {}, ...more },
})

run('text path: a full frame still holds the reason a picture is missing', async () => {
  const names = Array.from({ length: 8 }, (_, i) => `${'n'.repeat(90)}-${i}.png`)
  const calls = names.map((n, i) => read(`c${i}`, join(dir, n)))
  const pending = textAsk([
    { role: 'user', content: 'x'.repeat(200_000) },
    { role: 'assistant', content: null, tool_calls: calls.map((c) => c[0].tool_calls[0]) },
    ...calls.map((c) => c[1]),
  ])
  const ws = await until(() => FakeSocket.open[0], 'the socket')
  await until(() => ws.userMessages().length, 'the turn')
  const turn = ws.userMessages()[0]
  assert.match(turn.text, /-7\.png is not attached[^\n]*$/)
  const size = Buffer.byteLength(JSON.stringify(ws.frames.find((f) => f.type === 'user_message')))
  assert.ok(size <= 61_440, `frame of ${size} bytes`)
  reply(ws, turn.thread_id, '好')
  assert.equal((await pending).status, 200)
})

run('text path: an upload that hangs does not hold the question back', async () => {
  process.env.NATIVE_UPLOAD_MS = '150'
  try {
    // Too large to ride in the frame, so it has to be uploaded.
    const big = file('big.png', Buffer.concat([PNG, Buffer.alloc(400_000, 7)]))
    let asked = 0
    const pending = textAsk([{ role: 'user', content: '看图' }, ...read('c1', big)], {
      fetchImpl: (_url, init) => new Promise((_ok, fail) => {
        asked++
        init.signal?.addEventListener('abort', () => fail(init.signal.reason))
      }),
    })
    const ws = await until(() => FakeSocket.open[0], 'the socket')
    await until(() => ws.userMessages().length, 'the turn')
    const turn = ws.userMessages()[0]
    assert.ok(asked > 0)
    assert.match(turn.text, /1 image\(s\) not delivered/)
    reply(ws, turn.thread_id, '没看到')
    assert.equal((await pending).status, 200)
  } finally { delete process.env.NATIVE_UPLOAD_MS }
})

test('an id used again belongs to the call before its result', async () => {
  const other = Buffer.concat([PNG, Buffer.from('b')])
  for (const id of ['call_1', undefined]) {
    const c = [...read(id, file('one.png')), ...read(id, file('two.png', other))]
    const { messages } = await fillToolImages(c, c)
    assert.deepEqual(messages.flatMap((m) => imagesOf(m.content)).map((i) => i.data), [PNG, other].map((b) => b.toString('base64')))
  }
})

const full = (paths) => {
  const calls = paths.map((p, i) => read(`c${i}`, p))
  return [
    { role: 'user', content: 'x'.repeat(200_000) },
    ...Array.from({ length: 24 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', content: `${i} ${'y'.repeat(3000)}` })),
    { role: 'assistant', content: null, tool_calls: calls.map((c) => c[0].tool_calls[0]) },
    ...calls.map((c) => c[1]),
  ]
}
const failing = async () => new Response('no', { status: 500 })

run('text path: a full frame holds the reason when another upload failed', async () => {
  const big = file('fail.png', Buffer.concat([PNG, Buffer.alloc(400_000, 7)]))
  const pending = textAsk(full([big, big, join(dir, 'gone-1.png'), join(dir, 'gone-2.png')]), { fetchImpl: failing })
  const ws = await until(() => FakeSocket.open[0], 'the socket')
  await until(() => ws.userMessages().length, 'the turn')
  const turn = ws.userMessages()[0]
  assert.match(turn.text, /2 image\(s\) not delivered/)
  assert.match(turn.text, /gone-2\.png is not attached[^\n]*\]$/)
  reply(ws, turn.thread_id, '好')
  assert.equal((await pending).status, 200)
})

run('text path: a picture note does not cost the request its tools', async () => {
  const tools = [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } } }]
  const pending = textAsk(full([join(dir, 'gone.png')]), { toolConvention: 'tag', tools })
  const ws = await until(() => FakeSocket.open[0], 'the socket')
  await until(() => ws.userMessages().length, 'the turn')
  const turn = ws.userMessages()[0]
  assert.match(turn.text, /^\[Client tool calling\]/)
  assert.match(turn.text, /gone\.png is not attached/)
  reply(ws, turn.thread_id, '好')
  assert.equal((await pending).status, 200)
})
