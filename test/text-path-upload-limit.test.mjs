// An attachment upload that never answers must not hold the question back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleChatCompletions } from '../lib/handler.mjs'
import { installFakes, fakeOutpost, userMessage } from './helpers/fake-quick-socket.mjs'

// Never answers; like fetch it rejects when the signal fires.
const hung = (uploads) => (url, init) => {
  if (!String(url).includes('upload-attachment')) return Promise.resolve(new Response('{}', { status: 200 }))
  uploads.push(init)
  return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
}

async function answered(identity, body, options = {}) {
  const uploads = []
  const restore = installFakes(hung(uploads))
  const clips = mkdtempSync(join(tmpdir(), 'quick-upload-'))
  const env = { ...process.env }
  process.env.NATIVE_UPLOAD_MS = '100'
  process.env.MAGPIE_QUICK_CLIP_DIR = clips
  try {
    const pending = handleChatCompletions({ body, outpostMgr: { ensure: async () => fakeOutpost() }, options: { identity, ...options } })
    const { ws, m } = await userMessage(1)
    ws.say(m.thread_id, 'ok')
    assert.equal((await pending).status, 200)
    assert.equal(uploads.length, 1)
  } finally {
    restore()
    for (const k of ['NATIVE_UPLOAD_MS', 'MAGPIE_QUICK_CLIP_DIR']) {
      if (env[k] === undefined) delete process.env[k]
      else process.env[k] = env[k]
    }
    rmSync(clips, { recursive: true, force: true })
  }
}

test('a hung instructions upload gives way to clipping', { timeout: 4_000 }, async () => {
  await answered('hung-instructions', {
    model: 'smart',
    tools: [{ type: 'function', function: { name: 'Read', parameters: { type: 'object', properties: {} } } }],
    messages: [
      { role: 'system', content: `Contents of /work/CLAUDE.md:\n\n${'Keep this project rule in mind.\n'.repeat(4000)}` },
      { role: 'user', content: 'hello' },
    ],
  }, { instructionsAttachment: true })
})

test('a hung clip archive upload leaves the local path in the frame', { timeout: 4_000 }, async () => {
  const long = 'history line that fills the frame\n'.repeat(400)
  const messages = []
  for (let i = 0; i < 12; i++) messages.push({ role: 'user', content: `${i} ${long}` }, { role: 'assistant', content: `${i} ${long}` })
  messages.push({ role: 'user', content: 'hello' })
  await answered('hung-archive', { model: 'smart', messages }, { clipArchive: true, clipArchiveUpload: true })
})
