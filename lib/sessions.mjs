// Quick thread reuse.
//
// Same problem as magpie-comate: OpenAI clients resend the whole history every
// request, while the Quick bidi socket keeps server-side history per thread_id.
// We recognise a request as the continuation of a thread we answered by hashing
// its message chain:
//
//   scope = H(account, agent_mode, system prompt, tool schemas)
//   key   = H(scope, m1, …, mk, our reply)
//
// A later request whose messages start with exactly that prefix continues the
// same Quick thread with only the messages after it. Anything else (edited or
// branched history, changed system prompt/tools/mode, expired or evicted
// entry) starts a fresh thread. Entries are claimed when used so a retry never
// replays a turn. Memory only.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { textOf, canonRole } from './translate.mjs'

// 24h idle TTL: real agent sessions pause far longer than 30min between turns.
// A stale threadId is safe — the handler retries once on a fresh thread.
export const SESSION_DEFAULTS = Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, max: 200 })

// Truncation-note categories a thread has already been told about (#27).
const CLIP_CATEGORIES = new Set(['tools', 'system', 'history'])

const sha = (s) => createHash('sha256').update(s).digest('hex')
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

// Adapter notes stream to the client inside the assistant content
// (`\n\n> [quick] …`); clients echo them back on the next request, which must
// not change how the reply hashes — the cached reply holds only model text (#41).
const QUICK_NOTE = /(?:^|\n)[ \t]*>[ \t]*\[quick\][^\n]*/g

// A tool call the adapter surfaced is transport state, not conversation text.
// The block we parsed it out of never reaches `state.text`, and a gateway that
// re-parsed the same block out of our text drops it from the assistant content
// while handing back its own ids (`call_text_N`) — so an assistant message that
// carried a call is hashed by its remaining prose plus the call identities (#41).
const CALL_MARKUP = [
  /```[ \t]*(?:json)?[ \t]*\r?\n[ \t]*\{\s*"status"\s*:\s*"need_tool"[\s\S]*?(?:```|$)/gi,
  /<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi,
]

/** Assistant text with any serialised tool-call block removed. */
function stripCallMarkup(s) {
  let out = String(s ?? '')
  for (const re of CALL_MARKUP) out = out.replace(re, '')
  return out
}

/**
 * Tool names of the call blocks serialised in assistant text, in order.
 * A message that carried calls only as text (the pre-fix leak, or an echo the
 * gateway turned back into calls) still has to hash like the calls it meant.
 */
function callNamesInText(s) {
  const names = []
  const text = String(s ?? '')
  for (const re of [CALL_MARKUP[0], CALL_MARKUP[1]]) {
    const scan = new RegExp(re.source, re.flags)
    let m
    while ((m = scan.exec(text)) !== null) {
      for (const n of m[0].matchAll(/"name"\s*:\s*"([^"\\]{1,128})"/g)) names.push(n[1].toLowerCase())
    }
  }
  return names
}

// The gateway's text-call fallback ids (`call_text_N`) are transport state:
// they appear only when a call leaked as text and the gateway re-parsed it,
// so they hash by position. Our own ids (call_<uuid>) round-trip verbatim and
// are the cross-subagent discriminator — a Claude Code subagent whose history
// prefix-matches the parent's must not hash-match the parent's thread (#41).
const isGw = (id) => /^call_text_\d+$/i.test(String(id ?? ''))

/** Canonical form of one message, tolerant to client/gateway rewrites. */
export function canonMessage(m) {
  if (!m) return ''
  const role = canonRole(m.role)
  if (role === 'assistant') {
    // Arguments get re-serialised and reasoning is often dropped, so a call is
    // its id plus name — except gateway text-call ids, which hash by position
    // (lower-cased on both sides, like the names recovered from text).
    const text = textOf(m.content)
    let calls
    if (m.tool_calls?.length) {
      calls = m.tool_calls
        .map((c, i) => isGw(c.id)
          ? `#${i}:${String(c.function?.name ?? '').toLowerCase()}`
          : `${c.id ?? ''}:${c.function?.name ?? ''}`)
        .join(',')
    } else {
      // No structured calls but call blocks in the text: those WERE the calls.
      calls = callNamesInText(text).map((n, i) => `#${i}:${n}`).join(',')
    }
    return `assistant|${norm(stripCallMarkup(text).replace(QUICK_NOTE, ''))}|${calls}`
  }
  // A tool result is identified by what it says plus the call it answers —
  // own ids discriminate between subagents; gateway text-call ids are the same
  // transport state as above and hash empty.
  if (role === 'tool') {
    const id = m.tool_call_id ?? m.id ?? ''
    return `tool|${isGw(id) ? '' : id}|${norm(textOf(m.content))}`
  }
  if (m.role === 'function') return `function|${m.name ?? ''}|${norm(textOf(m.content))}`
  return `${role}|${norm(textOf(m.content))}`
}

/** Assistant message as we answered it (text + any tool calls we emitted). */
export function replyMessage(text, toolCalls) {
  const m = { role: 'assistant', content: text ?? '' }
  if (toolCalls?.length) {
    m.tool_calls = toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name ?? c.function?.name, arguments: c.arguments ?? c.function?.arguments ?? '{}' },
    }))
  }
  return m
}

export function sessionScope(identity, agentMode, systemText, tools) {
  return sha(`${sha(`quick:${identity}`)}|${agentMode}|${sha(norm(systemText))}|${sha(JSON.stringify(tools ?? []))}`)
}

/**
 * Key for the client-session fallback, independent of the system text.
 *
 * The fallback exists for the case where the client rewrote the history this
 * thread never saw, and the client's own system prompt is rewritten the same
 * way on resume (Claude Code re-emits its environment, the skills roster and
 * the model line; a gateway may add a note). The agent mode is not stable
 * either: resuming a Claude Code session under another model changes it, and
 * the mode is part of the thread scope. A fallback keyed by any of those
 * misses exactly when it is needed, and the request is replayed as a
 * transcript. The account identity and the client's own session id identify
 * the conversation; the call-id check on the entry still keeps one client
 * session's subagents out of each other's threads.
 */
export function sessionScopeFor(identity) {
  return sha(`${sha(`quick:${identity}`)}|sess`)
}

/**
 * Key space of the client session id alone, without the account.
 *
 * Quick keeps a thread's history on the tenant of the account that opened it
 * (verified live 2026-12-19: the same thread id on a second account, a
 * different tenant, was empty — the model answered "none"). A gateway moves a
 * conversation between accounts when the first one is out of its allowance or
 * fails, so the account that holds a conversation changes mid-session. A
 * fallback keyed by the account is exactly the one that misses then, and the
 * request is replayed as a transcript.
 *
 * The entry stored here names the thread and the account fingerprint that
 * holds it (see `account` on the entry); a bridge on another account reads it
 * to learn which account to ask for, and starts the thread on its own account
 * only when that one cannot serve.
 */
export function sessionKeyScope() {
  return sha('quick|sess-global')
}

/** Short, stable fingerprint of one account's identity (never the key itself). */
export function accountFingerprint(identity) {
  return sha(`quick:${identity}`).slice(0, 12)
}

/**
 * Header names a client or gateway stamps on every request of one chat. The
 * conversation id identifies the thread when content matching cannot (the
 * client rewrites the history the thread never saw), and it is read the same
 * way by the gateway wrapper (index.mjs) and the isolated test proxy, so a
 * session behaves identically in both.
 */
export const SESSION_HEADERS = Object.freeze([
  'x-magpie-session', 'session_id', 'x-session-id', 'x-session-affinity',
  'x-client-request-id', 'x-thread-id', 'x-conversation-id',
  'x-claude-code-session-id', 'x-codex-session-id',
])

/**
 * The conversation id from the request body. Claude Code sends none in a
 * header: it puts `{device_id, session_id, cc_entrypoint}` in metadata.user_id
 * as a JSON string, which survives gateways that drop headers.
 */
export function sessionKeyFromBody(body) {
  const meta = body?.metadata
  if (!meta || typeof meta !== 'object') return ''
  const raw = meta.user_id ?? meta.userId
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const j = JSON.parse(raw)
      for (const k of ['session_id', 'sessionId']) {
        if (typeof j?.[k] === 'string' && j[k].trim()) return j[k].trim()
      }
    } catch { /* not JSON */ }
  }
  for (const k of ['session_id', 'sessionId', 'conversation_id', 'thread_id']) {
    if (typeof meta[k] === 'string' && meta[k].trim()) return meta[k].trim()
  }
  return ''
}

/** h[k] = hash of the first k messages under scope (h[0] = scope). */
export function chainHashes(scope, messages) {
  const h = [scope]
  for (const m of messages) h.push(sha(`${h[h.length - 1]}\n${canonMessage(m)}`))
  return h
}

export const extendHash = (prev, m) => sha(`${prev}\n${canonMessage(m)}`)

/**
 * Fuzzy-resume anchors. Agents like pi run context extensions that prune or
 * rewrite old history, which breaks the strict prefix chain. Our own reply
 * echo plus the messages that preceded it survive such edits, so they make a
 * position-independent fingerprint: replyKey matches the echoed assistant
 * message, tailKey matches the 3 messages right before it.
 */
export const replyAnchor = (scope, reply) => sha(`${scope}|reply|${canonMessage(reply)}`)
export const tailAnchor = (scope, msgs) => sha(`${scope}|tail|${(msgs ?? []).map(canonMessage).join('\n')}`)

/**
 * @param {object} [opts]
 * @param {number} [opts.ttlMs]    idle expiry (default 24h)
 * @param {number} [opts.max]      LRU cap (default 200)
 * @param {Function} [opts.now]    clock override for tests
 * @param {string} [opts.file]     optional JSON file for persistence — plugin
 *   hosts may re-instantiate per request/session, which would otherwise drop
 *   every cached thread. Only hashes, threadIds, tool names and call ids are stored, never content.
 */
export function createSessionStore({ ttlMs = SESSION_DEFAULTS.ttlMs, max = SESSION_DEFAULTS.max, now = () => Date.now(), file = null } = {}) {
  const map = new Map() // key → {entry, at}; insertion order = LRU order
  // One file is shared by every store instance that names it: the plugin host
  // keeps one bridge (and one store) per account, and the text-convention
  // handler keeps its own. Each instance used to hold its own copy of the
  // whole file in memory and write it back whole, so whichever instance saved
  // last erased every key the other had stored since — a conversation's thread
  // disappeared in the middle of a session, the next request found nothing to
  // continue, and the whole transcript was replayed, which the model answers
  // as somebody else's record.
  //
  // The file is therefore the shared truth: reads merge it into this instance
  // and writes merge this instance into it, and a key that any instance took
  // or dropped is recorded in a journal beside the file so that a stale copy
  // in another instance can never bring it back (two requests would then
  // continue one thread).
  const journalFile = file ? `${file}.claims` : null
  const rowToEntry = (v) => {
    const toolNames = Array.isArray(v.toolNames) ? v.toolNames.filter((n) => typeof n === 'string') : undefined
    const specTurns = Number.isFinite(v.specTurns) ? v.specTurns : undefined
    const argErrors = Array.isArray(v.argErrors) ? v.argErrors.filter((e) => typeof e === 'string').slice(0, 3) : undefined
    const notedClips = Array.isArray(v.notedClips) ? v.notedClips.filter((c) => CLIP_CATEGORIES.has(c)) : undefined
    const instrHash = typeof v.instrHash === 'string' ? v.instrHash : undefined
    const instrName = typeof v.instrName === 'string' ? v.instrName : undefined
    // The device binding and the tool signature it was registered with must
    // survive a host restart: without them the native bridge reads a reloaded
    // entry as a thread whose tool set changed and starts a new thread with
    // the transcript replayed, which is what the model calls a forwarded
    // record.
    const deviceId = typeof v.deviceId === 'string' ? v.deviceId : undefined
    const nameSig = typeof v.nameSig === 'string' ? v.nameSig : undefined
    const sig = typeof v.sig === 'string' ? v.sig : undefined
    // Which account's tenant holds this thread. Read by a bridge running on
    // another account after the gateway moved the conversation (see
    // sessionKeyScope): without it the other account cannot tell "mine" from
    // "somebody else's" and replays the transcript.
    const account = typeof v.account === 'string' && v.account ? v.account : undefined
    return { threadId: v.threadId, account, deviceId, nameSig, sig, replyKey: v.replyKey, tailKey: v.tailKey, toolNames, callIds: Array.isArray(v.callIds) ? v.callIds : undefined, specTurns, argErrors, notedClips, instrHash, instrName }
  }
  const entryToRow = (e, at) => ({ threadId: e.threadId, account: e.account, deviceId: e.deviceId, nameSig: e.nameSig, sig: e.sig, at, replyKey: e.replyKey, tailKey: e.tailKey, toolNames: e.toolNames, callIds: e.callIds, specTurns: e.specTurns, argErrors: e.argErrors, notedClips: e.notedClips, instrHash: e.instrHash, instrName: e.instrName })
  // Claims and removals made by any instance, and by this one before it was
  // seen by anyone else. A claimed key is never read back or written again.
  const claimed = new Set()
  const readJournal = () => {
    if (!journalFile) return
    try {
      const j = JSON.parse(readFileSync(journalFile, 'utf8'))
      for (const k of Array.isArray(j?.claims) ? j.claims : []) if (typeof k === 'string') claimed.add(k)
    } catch { /* no journal yet */ }
  }
  const writeJournal = () => {
    if (!journalFile) return
    try {
      mkdirSync(dirname(journalFile), { recursive: true })
      // Claims expire with the entries they removed: a key reused later (the
      // same client session id) must be storable again once its claim is old.
      const claims = []
      for (const [k, at] of claimAt) if (now() - at <= ttlMs) claims.push(k)
      writeFileSync(`${journalFile}.tmp`, JSON.stringify({ claims }))
      renameSync(`${journalFile}.tmp`, journalFile)
    } catch { /* best effort */ }
  }
  const claimAt = new Map() // key → time claimed, for the journal's TTL
  const stamp = (f) => {
    if (!f) return null
    try { const s = statSync(f); return `${s.mtimeMs}:${s.size}` } catch { return null }
  }
  let fileStamp = null
  let journalStamp = null
  const readFileEntries = () => {
    if (!file) return null
    try {
      const db = JSON.parse(readFileSync(file, 'utf8'))
      const rows = db?.entries && typeof db.entries === 'object' ? db.entries : {}
      const out = {}
      for (const [k, v] of Object.entries(rows)) {
        if (claimed.has(k)) continue
        if (v && typeof v.threadId === 'string' && Number.isFinite(v.at) && now() - v.at <= ttlMs) out[k] = v
      }
      return out
    } catch { return null } // missing/corrupt → nothing to merge
  }
  // Merge whatever another instance saved since this one last looked.
  const refresh = () => {
    if (!file) return
    const js = stamp(journalFile)
    if (js !== journalStamp) { journalStamp = js; readJournal() }
    const st = stamp(file)
    if (st === fileStamp) return
    fileStamp = st
    const rows = readFileEntries()
    if (!rows) return
    for (const [k, v] of Object.entries(rows)) {
      if (claimed.has(k) || map.has(k)) continue // this instance's copy is at least as new
      map.set(k, { entry: rowToEntry(v), at: v.at })
    }
  }
  if (file) {
    readJournal()
    journalStamp = stamp(journalFile)
    const rows = readFileEntries()
    if (rows) for (const [k, v] of Object.entries(rows)) map.set(k, { entry: rowToEntry(v), at: v.at })
    fileStamp = stamp(file)
  }
  let saveTimer = null
  const writeNow = () => {
    if (!file) return
    try {
      mkdirSync(dirname(file), { recursive: true })
      // Merge instead of overwrite: the file holds every instance's entries
      // and this instance only knows its own. Keys it never saw stay as the
      // file has them; keys it knows are written from its own copy; keys
      // anyone claimed are left out.
      const entries = {}
      const rows = readFileEntries()
      if (rows) for (const [k, v] of Object.entries(rows)) if (!map.has(k) && !claimed.has(k)) entries[k] = v
      for (const [k, v] of map) if (!claimed.has(k)) entries[k] = entryToRow(v.entry, v.at)
      writeFileSync(`${file}.tmp`, JSON.stringify({ entries }))
      renameSync(`${file}.tmp`, file)
      fileStamp = stamp(file)
    } catch { /* best effort — cache is an optimization */ }
  }
  const persist = () => {
    if (!file) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(writeNow, 200)
    saveTimer.unref?.()
  }
  // A claim must be on disk before anything else can see the key again.
  const claim = (key) => {
    claimed.add(key)
    claimAt.set(key, now())
    map.delete(key)
    writeJournal()
    writeNow()
  }
  const live = (key) => {
    refresh()
    if (claimed.has(key)) return undefined
    const v = map.get(key)
    if (!v) return undefined
    if (now() - v.at > ttlMs) { map.delete(key); return undefined }
    return v
  }
  return {
    has: (key) => !!live(key),
    /** Live entry without claiming it (bookkeeping that must not consume). */
    peek: (key) => live(key)?.entry,
    /** First live entry matching pred → {key, entry}; does not remove it. */
    findEntry(pred) {
      refresh()
      for (const [key, v] of map) {
        if (claimed.has(key)) continue
        if (now() - v.at > ttlMs) { map.delete(key); continue }
        if (pred(v.entry)) return { key, entry: v.entry }
      }
      return undefined
    },
    take(key) {
      const v = live(key)
      if (!v) return undefined
      claim(key)
      return v.entry
    },
    /**
     * Remove an entry. The bridge takes an entry before it sets up a device;
     * a setup that fails hands the same entry to the text handler under the
     * same keys, and the handler's write re-stores it.
     */
    drop(key) {
      claim(key)
    },
    set(key, entry) {
      refresh()
      claimed.delete(key)
      claimAt.delete(key)
      if (claimed.size) writeJournal()
      map.delete(key)
      map.set(key, { entry, at: now() })
      while (map.size > max) map.delete(map.keys().next().value)
      persist()
    },
    get size() { return map.size },
    clear() {
      for (const k of map.keys()) { claimed.add(k); claimAt.set(k, now()) }
      map.clear()
      writeJournal()
      writeNow()
    },
  }
}

/**
 * Find the newest cached thread state that this conversation extends.
 * @returns {{index:number, entry:object, delta:Array}|undefined}
 */
export function findContinuation(store, hashes, convo) {
  for (let i = convo.length - 1; i >= 1; i--) {
    if (canonRole(convo[i - 1]?.role) !== 'assistant') continue
    if (!store.has(hashes[i])) continue
    const delta = convo.slice(i)
    // A hash hit proves the exact position — the first i messages are identical
    // to what this thread saw, and edited/branched history cannot collide into
    // it. Assistant messages inside the delta are therefore not a mismatch but
    // foreign turns: a gateway may have failed over to another account (or the
    // same account in a new thread) and back (#16). They carry decisions this
    // thread never saw, so instead of rejecting the continuation — which used
    // to drop every mid-conversation fact — mark it foreign; renderDelta then
    // injects the whole delta as transcript text.
    if (!delta.length || delta.some((m) => !['user', 'tool', 'function', 'assistant'].includes(canonRole(m.role)))) return undefined
    const foreign = delta.some((m) => canonRole(m.role) === 'assistant')
    const entry = store.take(hashes[i])
    return entry ? { index: i, key: hashes[i], entry, delta, foreign } : undefined
  }
  return undefined
}
