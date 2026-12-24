#!/usr/bin/env node
// Isolated test proxy for the patched client-tool prompt.
//
// It loads the native bridge from this project and the provider modules from the upstream magpie-aws-quick dependency
// and talks to Amazon Quick over a browser-OAuth session copied into a private
// directory, so neither the installed plugin nor the production session file is
// touched. Nothing here prints or logs credential values.
//
//   QUICK_SESSION_DIR=/path/to/copied-session-dir  PORT=8742 node serve-isolated.mjs
import { createServer } from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import nodePath from 'node:path'
import { handleChatCompletions, handleModels } from './lib/handler.mjs'
import { createSessionStore as createThreadStore, SESSION_DEFAULTS, SESSION_HEADERS, sessionKeyFromBody, agentKeyOf, scopedSessionKey } from './lib/sessions.mjs'
import { createNativeBridge } from './lib/native.mjs'
import { prepareAsk } from './lib/ask.mjs'
import { handleMessages } from './lib/anthropic.mjs'
import { handleResponses } from './lib/responses.mjs'
import { writeDump } from './lib/archive.mjs'
import {
  createSessionStore as createOAuthStore,
  createDirectBackend,
  oauthDeviceId,
} from './lib/oauth.mjs'

const SECRET_HEADER = /auth|cookie|token|secret|api-?key|credential/i

const port = Number(process.env.PORT || 8742)
const host = process.env.HOST || '127.0.0.1'
// Anyone who reaches this proxy may call it: pictures are read from this disk
// only for callers on this machine.
if (!['127.0.0.1', '::1', 'localhost'].includes(host)) process.env.AWS_QUICK_LOCAL_IMAGES = '0'
const sessionDir = process.env.QUICK_SESSION_DIR
if (!sessionDir) {
  console.error('QUICK_SESSION_DIR is required')
  process.exit(1)
}

const oauthStore = createOAuthStore({ dir: sessionDir })
const keys = oauthStore.list()
if (!keys.length) {
  console.error('no OAuth session found in the isolated directory')
  process.exit(1)
}
// One set of per-account state, built on demand. A real gateway hands each
// request to whichever account is free; this proxy has to do the same, because
// a session pinned to one account stops dead the moment that account reaches
// its usage limit and reports 429 for every turn after it (2026-12-21: the
// pinned account had `resetsAt` in the quota file and the whole run failed
// fast for 263 minutes while 88 other accounts sat at 0 minutes used).
const accounts = new Map() // account key -> { backend, native }
const accountState = (key) => {
  let a = accounts.get(key)
  if (a) return a
  const backend = createDirectBackend({
    load: () => oauthStore.get(key),
    persist: (s) => oauthStore.set(key, s),
    deviceId: oauthDeviceId(oauthStore, key),
    log: (l) => console.error('[oauth]', l),
  })
  // Native device-tool bridge (opt out with NATIVE=0). It falls back to the
  // plugin's own text-convention handler when the request has no client tools.
  const native = process.env.NATIVE === '0' ? null : createNativeBridge({
    backend,
    sessions,
    identity: 'aws-quick-isolated-test',
    getUser: async () => {
      const s = oauthStore.get(key) || {}
      return { name: s.display_name || '', email: s.email || '', role: s.user_info?.role || '' }
    },
    log: (l) => console.error(`[native ${key.slice(6, 12)}]`, l),
  })
  a = { backend, native }
  accounts.set(key, a)
  return a
}
// The account for a request: QUICK_ACCOUNT_KEY pins one; x-account picks one
// per request; otherwise the first saved session, as before.
const accountFor = (req) => {
  const h = req.headers['x-account']
  if (typeof h === 'string' && h.trim()) {
    const k = h.trim()
    if (oauthStore.get(k)) return k
  }
  return process.env.QUICK_ACCOUNT_KEY || keys[0]
}

const sessions = createThreadStore({ ttlMs: SESSION_DEFAULTS.ttlMs, max: SESSION_DEFAULTS.max })
const options = { identity: 'aws-quick-isolated-test' }
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await Promise.allSettled([...accounts.values()].map((a) => a.native?.close().catch(() => {})))
    process.exit(0)
  })
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://local')
    const path = url.pathname.replace(/\/+$/, '')
    if (req.method === 'GET' && (path === '/health' || path === '')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true }))
    }
    const ac = new AbortController()
    const started = Date.now()
    let wrote = 0
    res.on('close', () => {
      if (!res.writableEnded) {
        if (process.env.TRACE_CLOSE) console.error(`[close] ${url.pathname} after ${Date.now() - started}ms, ${wrote} chunk(s) written, aborted`)
        ac.abort()
      }
    })
    res.on('finish', () => { if (process.env.TRACE_CLOSE) console.error(`[finish] ${url.pathname} after ${Date.now() - started}ms, ${wrote} chunk(s)`) })
    let out
    if (req.method === 'GET' && /\/models$/.test(path)) out = handleModels()
    else if (req.method === 'POST' && /\/(chat\/completions|messages|responses)$/.test(path)) {
      // Decoded once, whole: a character may be split between two chunks.
      const chunks = []
      for await (const c of req) chunks.push(c)
      const raw = Buffer.concat(chunks).toString('utf8')
      let body
      try { body = JSON.parse(raw || '{}') } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'request body must be JSON', type: 'invalid_request_error' } }))
      }
      // Request-shape diagnostics (opt in with DUMP_DIR): bodies hold prompts and
      // tool schemas; credential headers are blanked.
      if (process.env.DUMP_DIR) {
        try {
          // The path and every header decide whether a session id reaches the
          // plugin at all: a client on /v1/messages stamps it in metadata, not
          // in a header, and only the raw request shows which one it used.
          const meta = { at: new Date().toISOString(), path: url.pathname, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, SECRET_HEADER.test(k) ? '[redacted]' : v])) }
          writeDump(process.env.DUMP_DIR, JSON.stringify({ meta, body }, null, 1))
        } catch {}
      }
      const chat = async (b, o = {}) => {
        // Same conversation id the production wrapper reads (index.mjs,
        // sessionKeyOf): every id header the gateway recognises, then Claude
        // Code's metadata.user_id. A header-only lookup here made every request
        // a new thread, so a resumed session replayed its history each turn.
        let sk = ''
        for (const name of SESSION_HEADERS) {
          const v = req.headers[name]
          if (typeof v === 'string' && v.trim()) { sk = v.trim(); break }
        }
        // The raw request body, not the translated Chat Completions body: the
        // Anthropic-to-chat translation does not carry metadata over, and
        // Claude Code puts its session id there (metadata.user_id).
        if (!sk) sk = sessionKeyFromBody(body)
        // The same agent scoping the production wrapper applies (index.mjs,
        // sessionKeyOf): a subagent of one Claude Code session shares its
        // parent's session id, and without the agent id both read one thread.
        sk = scopedSessionKey(sk, agentKeyOf(req.headers, body))
        if (sk) b = { ...b, sessionKey: String(sk) }
        const key = accountFor(req)
        const { backend, native } = accountState(key)
        const asked = prepareAsk(b, { log: (l) => console.error(l) })
        b = asked.body
        const args = {
          body: b,
          outpostMgr: { ensure: () => backend.ensure() },
          options,
          effortHeader: req.headers['x-magpie-effort'],
          signal: o.signal ?? ac.signal,
          sessions,
        }
        let res = null
        try {
          // The session key must reach the bridge itself: without it the
          // bridge logs `sid=none`, finds no thread to continue and replays the
          // whole history every turn — the replay the model reads as somebody
          // else's record (live 2026-12-20, Claude Code --resume: the id was in
          // x-claude-code-session-id and metadata.user_id, and the bridge never
          // saw it).
          res = native ? await native.handle(b, { effortHeader: args.effortHeader, signal: args.signal, sessionKey: b.sessionKey }) : null
        } catch (e) {
          console.error('[native] handle failed:', String(e?.message ?? e).slice(0, 200))
          res = null
        }
        return asked.convert(res ?? await handleChatCompletions(args))
      }
      // Anthropic Messages endpoint (Claude Code) and Responses endpoint (Codex),
      // translated to Chat Completions the way the Magpie gateway does.
      if (/\/messages$/.test(path)) out = await handleMessages(body, chat, { signal: ac.signal })
      else if (/\/responses$/.test(path)) out = await handleResponses(body, chat, { signal: ac.signal })
      else out = await chat(body)
    } else {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: `not found: ${req.method} ${path}`, type: 'invalid_request_error' } }))
    }
    res.writeHead(out.status, Object.fromEntries(out.headers))
    if (!out.body) return res.end()
    for await (const chunk of out.body) { wrote++; res.write(chunk) }
    res.end()
  } catch (e) {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: String(e?.message ?? e), type: 'api_error' } }))
  }
}).listen(port, host, () => {
  console.error(`isolated aws-quick proxy on http://${host}:${port}/v1 (browser OAuth, direct)`)
})
