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
// replays a turn. With a file, a taken entry stays on disk, marked as in use in
// the claim journal, until the turn stores what replaces it.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, renameSync, statSync, rmdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { textOf, canonRole } from './translate.mjs'
import { pidAlive } from './device-lease.mjs'

// 24h idle TTL: real agent sessions pause far longer than 30min between turns.
// A stale threadId is safe — the handler retries once on a fresh thread.
export const SESSION_DEFAULTS = Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, max: 200 })
// How long a thread may be left alone and still be continued with the newest
// message only. Quick holds a thread's earlier turns for a limited time. The
// same thread id keeps answering after that, but as a conversation that starts
// with the message it was just sent: asked for something from earlier, the
// model said it could see no earlier message. Measured through a real client,
// one conversation per gap (2026-12-26): remembered after 19, 30, 60, 120 and
// 240 and 300 idle minutes, forgotten after 345, 456 and about 800. Nothing
// between 300 and 345 minutes is measured. The limit is 285 minutes: below
// the shortest gap seen to forget, and 15 minutes below the longest gap seen
// to remember, because the check runs when the request arrives and the message
// reaches Quick later (waiting for a busy device, passing to the holding
// account), and because each gap was measured once. Past the limit the
// conversation goes to a new thread with the history the client sent, which
// costs a replay but loses nothing the client still has. Both paths that
// continue a thread apply it (lib/native.mjs, lib/handler.mjs); the age it is
// compared with is the store's lastTurnAt.
export const THREAD_IDLE_MAX_MS = 285 * 60 * 1000

// `max` caps a store that lives in memory only. A file holds every row still
// inside its TTL, because each of them is loaded and used again after a
// restart: dropping one replays that conversation's transcript. This ceiling,
// well above what a day of heavy use leaves behind, only keeps the file from
// growing without end.
export const SESSION_FILE_CEILING = 5_000

// Truncation-note categories a thread has already been told about (#27).
const CLIP_CATEGORIES = new Set(['tools', 'system', 'history'])

// The session file is shared by every store instance of an installation (one
// bridge per account, the text-convention handler, and — during a plugin
// update — two hosts at once). Reading it, merging and writing it back is a
// read-modify-write: two processes doing that at the same time each write the
// file they read, and the slower one drops every key the other added since.
// Reproduced 2026-12-22 with three writers: six of twelve rounds lost a whole
// writer's batch (150 of 450 keys), and each lost key is a thread the next
// request cannot find — it replays the transcript, which the model answers as
// somebody else's record. The device slot table (slot-lease.mjs) already
// guards its file with a mkdir lock; this is the same lock, for the same
// reason. Every step under it is synchronous and short.
const LOCK_STALE_MS = 5_000
const LOCK_WAIT_MS = 4_000
const LOCK_POLL_MS = 10
// The store runs on the host's event loop, so it gives up on a held lock
// quickly and makes the write later instead.
const STORE_LOCK_WAIT_MS = 50
const RETRY_MS = 50
const sleeper = new Int32Array(new SharedArrayBuffer(4))

export function withFileLock(lock, fn, { waitMs = LOCK_WAIT_MS } = {}) {
  mkdirSync(dirname(lock), { recursive: true })
  for (const from = Date.now(); ;) {
    try {
      mkdirSync(lock)
      break
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e
      let stale = false
      try { stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS } catch {}
      if (stale) { try { rmdirSync(lock) } catch {} ; continue }
      if (Date.now() - from >= waitMs) throw Object.assign(new Error('the session file is locked'), { code: 'ELOCKED' })
      // Every holder is a few file operations: sleep, do not spin.
      Atomics.wait(sleeper, 0, 0, LOCK_POLL_MS)
    }
  }
  try {
    return fn()
  } finally {
    try { rmdirSync(lock) } catch {}
  }
}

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
 * The thread identity of the account a request was served on.
 *
 * The text path and the native bridge scope threads and write session records
 * under this string, and both read each other's records: a conversation the
 * text path answered and the bridge continued (or the other way round) has to
 * land in the same key space. They used to build it differently — the text
 * path from the session's provider, account id, actor ARN and tenant, the
 * bridge from magpie's account key alone — so the same account always came
 * out as two different identities, and every record one path wrote read as
 * another account's thread on the other path (2026-12-20, review: hashed to
 * `d54749d45a27` and `be9248888cbf` for one sign-in). One function, one
 * string; a backend that cannot say who it is gets its account key, which
 * both paths have.
 */
export function accountIdentity(key, session) {
  const who = [session?.provider, session?.aws_account_id, session?.actor_arn, session?.tenant_url]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(':')
  return who ? `${key}|${who}` : String(key)
}

/** accountIdentity for a backend: one session lookup, never throws. */
export async function identityOfBackend(backend, key) {
  try {
    const s = await backend?.session?.()
    return accountIdentity(key, s)
  } catch {
    return String(key)
  }
}

/**
 * The record a session key holds: which thread this client session is on, and
 * enough of the thread's own state to tell whether a request belongs to it.
 *
 * Both paths write it (the native bridge and the text-convention handler) and
 * both read the other's, so it is built here once. `replyKey` and `callIds`
 * are what a reader compares a request against: a request whose newest
 * assistant message is this thread's reply belongs to it, and a request that
 * carries tool results belongs to it only if those results answer calls the
 * thread made. Without them a record says "this session is on that thread"
 * with nothing to check it against, and one client session's subagent (they
 * share a session id) takes over another's thread.
 */
export function sessionRecord({ threadId, account, deviceId, deviceName, bindKey, nameSig, sig, sid, replyKey = '', replyText = '', tailKey, openKey, callIds = [], toolNames, toolless, sysKey, specTurns, instrHash, instrName, argErrors, notedClips, accountReason, accountError, turnAt }) {
  return {
    threadId,
    ...(account ? { account } : {}),
    ...(deviceId ? { deviceId } : {}),
    // The session's device: what the thread calls it, and what it is bound to
    // (see device-binding.mjs).
    ...(deviceName ? { deviceName } : {}),
    ...(bindKey ? { bindKey } : {}),
    ...(nameSig ? { nameSig } : {}),
    ...(sig ? { sig } : {}),
    // The client's own session id this thread was opened for. A record without
    // one was written before the field existed (or by the text path), and is
    // taken on trust; a record with a different id is another conversation's
    // thread and must never be continued here (see bindSessionThread).
    ...(sid ? { sid: String(sid) } : {}),
    replyKey: replyKey || '',
    ...(replyText ? { replyText } : {}),
    ...(tailKey ? { tailKey } : {}),
    ...(openKey ? { openKey } : {}),
    callIds: (callIds ?? []).filter((id) => id != null),
    ...(toolNames ? { toolNames } : {}),
    ...(typeof toolless === 'boolean' ? { toolless } : {}),
    ...(sysKey ? { sysKey } : {}),
    ...(Number.isFinite(specTurns) ? { specTurns } : {}),
    ...(instrHash ? { instrHash, ...(instrName ? { instrName } : {}) } : {}),
    ...(argErrors?.length ? { argErrors: argErrors.slice(0, 3) } : {}),
    ...(notedClips?.length ? { notedClips } : {}),
    ...(accountReason ? { accountReason } : {}),
    ...(accountError ? { accountError: String(accountError).slice(0, 240) } : {}),
    // When the thread's last turn ended. The row's own time cannot say it:
    // a record that is taken and put back is written again, and looks new.
    ...(Number.isFinite(turnAt) ? { turnAt } : {}),
  }
}

/**
 * A record of a conversation that never had tools (see belongsToRequest). One
 * turn of a chat without them does not make it one, so the writer says which it
 * is; a record without the flag is an older one and is judged by its fields.
 */
export const isToollessRecord = (entry) => typeof entry?.toolless === 'boolean' ? entry.toolless : Array.isArray(entry?.toolNames) && !entry.toolNames.length && !entry.deviceId && !entry.nameSig

/**
 * Whether the record under a session id can be the thread of this request.
 *
 * A session id also covers the client's background jobs. Codex extracts its
 * memories under the id of the chat that started the job (live 2026-12-23):
 * no tools, a system text of its own. The chat's next message was continued on
 * that job's thread and answered from it. So a request with tools and a record
 * without them (or the other way round) are two conversations, and so are two
 * without tools under different system texts, unless the request carries the
 * record's last reply or one of its calls: that is proof, whatever the tools.
 */
export function belongsToRequest(entry, { tooled, sysKey, convo } = {}) {
  if (!entry) return false
  const toolless = isToollessRecord(entry)
  if (tooled ? !toolless : toolless && (!entry.sysKey || entry.sysKey === sysKey)) return true
  const calls = new Set(entry.callIds ?? [])
  return (convo ?? []).some((m) => canonRole(m?.role) === 'assistant'
    && ((entry.replyText && replyContent(m) === entry.replyText) || (m.tool_calls ?? []).some((c) => calls.has(c?.id))))
}

/** Whether the history carries the record's last reply or one of its calls. */
export function carriesRecord(entry, convo, scope) {
  const calls = new Set(entry?.callIds ?? [])
  return replyPosition(entry, convo, scope) >= 0
    || (convo ?? []).some((m) => canonRole(m?.role) === 'assistant' && (m.tool_calls ?? []).some((c) => calls.has(c?.id)))
}

/**
 * Whether a session id alone may continue the record's thread: only when the
 * history carries something the thread said. Each account keeps a record of its
 * own under the session id, and it goes stale when the chat moves on elsewhere.
 * Live 2026-12-23: a chat came back to an account whose record named a thread
 * of an hour before, only its newest message was sent there, and the model
 * asked which project it was about. Without proof the history starts a new
 * thread, which costs time and loses nothing. A record without any anchor is
 * an older version's and is taken on trust.
 */
export const provenRecord = (entry, convo, scope) => !!entry
  && ((!entry.replyKey && !entry.replyText && !entry.callIds?.length) || carriesRecord(entry, convo, scope))

/**
 * Whether the thread began as another conversation: a background job without
 * tools opened it and this chat was continued on it by mistake (0.2.0 did, see
 * belongsToRequest). The replies it gave since then are in the chat's history
 * and match it, so only its first record still tells. The job's own answer is
 * not in the chat.
 */
export const startedElsewhere = (store, threadId, { tooled, convo, scope } = {}) => !!(tooled && threadId
  && store?.findEntry?.((e) => e?.threadId === threadId && isToollessRecord(e) && !provenRecord(e, convo, scope)))

/** Position of a record's last reply in the history, or -1; of identical replies the first. */
export const replyPosition = (entry, convo, scope) => !entry ? -1 : convo.findIndex((m) => canonRole(m?.role) === 'assistant'
  && (entry.replyText ? replyContent(m) === entry.replyText : !!entry.replyKey && replyAnchor(scope, m) === entry.replyKey))

/**
 * What a thread resumed by session id has not seen: everything after its own
 * last reply. Turns served elsewhere in between go along; cut at the last
 * assistant message they were left out and nobody could tell. A reply that is
 * not in the history is placed by the calls it made; without those either, only
 * the newest messages are new.
 */
export function unseenBy(entry, convo, scope) {
  const last = convo.findLastIndex((m) => canonRole(m?.role) === 'assistant')
  let at = replyPosition(entry, convo, scope)
  if (at < 0 && entry?.callIds?.length) {
    const calls = new Set(entry.callIds)
    at = convo.findLastIndex((m) => canonRole(m?.role) === 'assistant' && (m.tool_calls ?? []).some((c) => calls.has(c?.id)))
  }
  return convo.slice((at >= 0 ? Math.min(at, last) : last) + 1)
}

/**
 * Whether thread `threadId` may be recorded under session id `sid`.
 *
 * One Quick thread serves one conversation. Two client sessions were seen
 * writing the same thread id under their own session keys (2026-12-22: a
 * README screenshot session and a PR-review session, both `sid:` records
 * naming thread 58cdc979), because the second session's request arrived with
 * no thread of its own and was continued on the thread the first one held.
 * Quick keeps a thread's history server-side, so every later turn of the
 * second session read the first one's conversation: the model answered the
 * README task with the PR review's context.
 *
 * A record whose `sid` is another session's, or whose `sid` is missing while
 * the store still names the thread under a different session key, is not this
 * session's. A record with no `sid` at all (written before the field existed,
 * or by the text path) is taken on trust: refusing those would replay every
 * older conversation into a new thread.
 *
 * `store` is the session store (see threadHolders): every live record naming
 * `threadId` is read for its `sid`.
 *
 * `also` is a record the caller has already taken from the store for this
 * thread (a content match is taken before the check can run, see
 * findContinuation). It counts as one more holder: taken out of the store it
 * would otherwise leave no holder at all, and the check would pass for a
 * thread that belongs to another session.
 *
 * Session ids are compared whole, agent suffix included (`s1` and `s1#a1` are
 * two holders). That is on purpose: one client session's agents each get their
 * own thread (see AGENT_HEADERS), so a subagent never continues its parent's
 * thread and the parent never continues a subagent's.
 */
export function threadBelongsTo(store, threadId, sid, also = null) {
  const id = String(threadId ?? '')
  if (!id) return true
  const mine = String(sid ?? '')
  const holders = typeof store?.threadHolders === 'function' ? store.threadHolders(id) : new Set()
  if (also && typeof also === 'object' && String(also.threadId ?? '') === id) holders.add(String(also.sid ?? ''))
  for (const holder of holders) {
    if (!holder) continue // written before the field existed: taken on trust
    if (holder !== mine) return false
  }
  return true
}

/**
 * Record `entry` under a session id's keys, refusing a thread another
 * session id holds (see threadBelongsTo). Returns whether it was recorded.
 *
 * Both writers of a session-keyed record go through here, so the rule holds
 * however a thread was opened (a fresh device, a failed turn that had already
 * written the history, or a turn that answered).
 */
export function bindSessionThread(store, keys, sid, entry) {
  if (!store || !Array.isArray(keys) || !keys.length) return false
  if (!threadBelongsTo(store, entry?.threadId, sid)) return false
  const bound = entry?.sid ? entry : { ...entry, ...(sid ? { sid: String(sid) } : {}) }
  for (const key of keys) {
    try { store.set(key, bound) } catch { /* one key failing must not skip the rest */ }
  }
  return true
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
  'x-thread-id', 'x-conversation-id',
  'x-claude-code-session-id', 'x-codex-session-id',
  // Last: some clients keep it for a whole chat, others send a new one with
  // every request. It is only read when nothing else names the conversation,
  // the request body included (see resolveSessionKey).
  'x-client-request-id',
])

/**
 * Headers that name which agent of one client session a request belongs to.
 *
 * Claude Code runs its subagents (the Agent tool's children, background hooks,
 * workflow workers) on the parent session's id: the x-claude-code-session-id
 * header and metadata.user_id both carry the parent's id. Keyed on the session
 * id alone, a subagent and its parent found each other's thread, and a parent
 * Bash and a subagent Bash were answered with each other's output (live
 * 2026-12-21, Claude Code on a long audit: "the echo output came back as a
 * directory listing", "Read of a Gradle file came back as a file listing").
 * The agent id is part of the conversation's identity, so it is part of the
 * session key.
 */
export const AGENT_HEADERS = Object.freeze([
  'x-claude-code-agent-id', 'x-agent-id', 'x-openai-subagent',
  // magpie stamps the subagent it found on a request from any agent it knows
  // (Claude Code's x-claude-code-agent-id, Codex's spawn thread id, OpenCode's
  // x-opencode-session-id) — see internal/gateway/plugin_session.go. Reading it
  // first means the plugin and the isolated proxy agree on the agent even when
  // the agent's own header is dropped or renamed in between.
  'x-magpie-subagent',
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

/**
 * The agent a request belongs to, or '' for the session's own agent.
 *
 * Read from the agent headers first (a subagent's own id), then from
 * metadata.user_id, then from the body's `agent_id`. A client that sends none
 * has one agent per session, and '' is the right key for it.
 */
export function agentKeyOf(headers, body) {
  const get = (name) => {
    if (!headers) return ''
    if (typeof headers.get === 'function') {
      const v = headers.get(name)
      return typeof v === 'string' ? v.trim() : ''
    }
    const v = headers[name] ?? headers[name.toLowerCase()]
    return typeof v === 'string' ? v.trim() : ''
  }
  for (const name of AGENT_HEADERS) {
    const v = get(name)
    if (v) return v
  }
  const meta = body?.metadata
  const raw = typeof meta === 'object' && meta ? (meta.user_id ?? meta.userId) : ''
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const j = JSON.parse(raw)
      for (const k of ['agent_id', 'agentId', 'subagent_id', 'subagentId']) {
        if (typeof j?.[k] === 'string' && j[k].trim()) return j[k].trim()
      }
    } catch { /* not JSON */ }
  }
  for (const k of ['agent_id', 'agentId']) {
    const v = body?.[k] ?? meta?.[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/**
 * The key one agent's conversation is stored under: the session id for the
 * session's own agent, session id plus agent id for any other.
 */
export function scopedSessionKey(sessionKey, agentKey) {
  const s = typeof sessionKey === 'string' ? sessionKey.trim() : ''
  if (!s) return ''
  const a = typeof agentKey === 'string' ? agentKey.trim() : ''
  return a ? `${s}#${a}` : s
}

/**
 * The key a request's conversation is stored under, and where it came from.
 *
 * The bridge and the text-convention path both read it here. Each used to have
 * its own list: the text path knew neither the agent id nor the id in the
 * body, so a parent and its subagents shared one thread there.
 * @param {(name: string) => string|null|undefined} get  header lookup
 */
export function resolveSessionKey(get, body) {
  const agent = agentKeyOf({ get }, body)
  const own = SESSION_HEADERS.filter((n) => n !== 'x-client-request-id')
  for (const name of own) {
    const v = get(name)
    if (typeof v === 'string' && v.trim()) return { key: scopedSessionKey(v, agent), from: name }
  }
  const inBody = sessionKeyFromBody(body)
  if (inBody) return { key: scopedSessionKey(inBody, agent), from: 'metadata.user_id' }
  const last = get('x-client-request-id')
  if (typeof last === 'string' && last.trim()) return { key: scopedSessionKey(last, agent), from: 'x-client-request-id' }
  return { key: '', from: 'none' }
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

/**
 * Position anchor: the content of one reply, with no scope in it.
 *
 * A session record has to be placed in a request's history even when the
 * record was written by another account or another agent of the same client
 * session: their scope differs (it carries the account identity, the mode and
 * the client's system text), so replyAnchor cannot compare across them. This
 * one can, and it is only ever compared against replies the client itself
 * sends back, so it says nothing about who wrote them.
 */
export const replyContent = (reply) => sha(`reply|${canonMessage(reply)}`)
export const tailAnchor = (scope, msgs) => sha(`${scope}|tail|${(msgs ?? []).map(canonMessage).join('\n')}`)

/**
 * What a conversation opened with: its first user message. The last three
 * messages and a reply are no proof of identity by themselves, since "continue",
 * "Done.", "continue" ends many chats alike.
 */
export function openAnchor(scope, convo) {
  const first = (convo ?? []).find((m) => canonRole(m?.role) === 'user')
  return first ? tailAnchor(`${scope}|open`, [first]) : ''
}

/**
 * The one record `pred` accepts, or undefined when the accepted records name
 * more than one thread: then the content does not say which conversation this
 * is, and a new thread costs time where a wrong one mixes two chats. `usable`
 * narrows the result after that count, never before it.
 */
export function onlyThread(store, pred, usable = () => true) {
  const threads = new Set()
  let found
  store.findEntry((e, key) => {
    if (!e?.threadId || !pred(e)) return false
    threads.add(e.threadId)
    if (!found && usable(e)) found = { key, entry: e }
    return false
  })
  return threads.size === 1 ? found : undefined
}

const sharedStores = new Map()
/**
 * The one store of a session file in this process: each account's bridge
 * holding its own meant as many copies of the whole file as there are accounts.
 */
export function sharedSessionStore(opts = {}) {
  if (!opts.file) return createSessionStore(opts)
  const id = JSON.stringify([resolve(opts.file), opts.ttlMs, opts.max])
  let store = sharedStores.get(id)
  if (!store) sharedStores.set(id, store = createSessionStore(opts))
  return store
}

/**
 * @param {object} [opts]
 * @param {number} [opts.ttlMs]    idle expiry (default 24h)
 * @param {number} [opts.max]      LRU cap of a memory-only store (default 200);
 *   a file keeps every live row up to SESSION_FILE_CEILING
 * @param {Function} [opts.now]    clock override for tests
 * @param {string} [opts.file]     optional JSON file for persistence — plugin
 *   hosts may re-instantiate per request/session, which would otherwise drop
 *   every cached thread. Only hashes, threadIds, tool names and call ids are stored, never content.
 * @param {number} [opts.pid]      owner written beside this instance's claims (tests)
 * @param {Function} [opts.isAlive] whether a claim's owner still runs (tests)
 */
export function createSessionStore({ ttlMs = SESSION_DEFAULTS.ttlMs, max = SESSION_DEFAULTS.max, now = () => Date.now(), file = null, pid = process.pid, isAlive = pidAlive } = {}) {
  const map = new Map() // key → {entry, at}; insertion order = LRU order
  const cap = file ? Math.max(max, SESSION_FILE_CEILING) : max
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
  // When the thread of a record last finished a turn, for records that do not
  // say so themselves. A row from before `turnAt` existed has no other time
  // than when it was last written, and the record itself must stay what the
  // row says: it is written back as it was read. A record stored again in its
  // place is given the same time (see set): storing a record is not a turn.
  const ageOf = new WeakMap()
  const lastTurnAt = (entry) => (Number.isFinite(entry?.turnAt) ? entry.turnAt : ageOf.get(entry ?? {}))
  // What a row has to say about that time. Nothing while its own date still
  // is that time; once the row is written again the date moves on, and the
  // next host would read an old thread as a new one.
  const rowTurnAt = (e, at) => {
    const known = lastTurnAt(e)
    return Number.isFinite(known) && (Number.isFinite(e.turnAt) || known !== at) ? known : undefined
  }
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
    const deviceName = typeof v.deviceName === 'string' ? v.deviceName : undefined
    const bindKey = typeof v.bindKey === 'string' ? v.bindKey : undefined
    const nameSig = typeof v.nameSig === 'string' ? v.nameSig : undefined
    const sig = typeof v.sig === 'string' ? v.sig : undefined
    // Which account's tenant holds this thread. Read by a bridge running on
    // another account after the gateway moved the conversation (see
    // sessionKeyScope): without it the other account cannot tell "mine" from
    // "somebody else's" and replays the transcript.
    const account = typeof v.account === 'string' && v.account ? v.account : undefined
    // Why the session left its previous account (quota, auth, model, fail):
    // session binding reads it to decide whether a request may carry the
    // conversation here at all (see normalizeSessionBinding in native.mjs).
    const accountReason = typeof v.accountReason === 'string' && v.accountReason ? v.accountReason : undefined
    // The words of the failure, for records whose reason field is absent (a
    // record written by an older version, or one whose reason was read from a
    // sentence): accountReasonOf reads them back.
    const accountError = typeof v.accountError === 'string' && v.accountError ? v.accountError : undefined
    // The client session this thread belongs to (see threadBelongsTo). Without
    // it here the check is gone after a host restart: every reloaded record
    // would look like one written before the field existed, which is taken on
    // trust, and two sessions could share a thread again (2026-12-22, the
    // failure this field exists to stop).
    const sid = typeof v.sid === 'string' && v.sid ? v.sid : undefined
    // When the thread's last turn ended (see lastTurnAt for rows written
    // before the field existed).
    const turnAt = Number.isFinite(v.turnAt) ? v.turnAt : undefined
    return { threadId: v.threadId, account, deviceId, deviceName, bindKey, nameSig, sig, ...(sid ? { sid } : {}), replyKey: v.replyKey, replyText: v.replyText, tailKey: v.tailKey, openKey: typeof v.openKey === 'string' && v.openKey ? v.openKey : undefined, toolNames, toolless: typeof v.toolless === 'boolean' ? v.toolless : undefined, sysKey: typeof v.sysKey === 'string' && v.sysKey ? v.sysKey : undefined, callIds: Array.isArray(v.callIds) ? v.callIds : undefined, ...(Array.isArray(v.answeredIds) ? { answeredIds: v.answeredIds } : {}), specTurns, argErrors, notedClips, instrHash, instrName, accountReason, accountError, ...(Number.isFinite(turnAt) ? { turnAt } : {}) }
  }
  const entryToRow = (e, at) => ({ threadId: e.threadId, account: e.account, deviceId: e.deviceId, deviceName: e.deviceName, bindKey: e.bindKey, nameSig: e.nameSig, sig: e.sig, sid: e.sid, at, replyKey: e.replyKey, replyText: e.replyText, tailKey: e.tailKey, openKey: e.openKey, toolNames: e.toolNames, toolless: e.toolless, sysKey: e.sysKey, callIds: e.callIds, answeredIds: e.answeredIds, specTurns: e.specTurns, argErrors: e.argErrors, notedClips: e.notedClips, instrHash: e.instrHash, instrName: e.instrName, accountReason: e.accountReason, accountError: e.accountError, turnAt: rowTurnAt(e, at) })
  // Claims and removals made by any instance, and by this one before it was
  // seen by anyone else. A claimed key is never read back or written again
  // until whoever claimed it writes it back.
  let journalStamp = null
  const claimed = new Set()
  const claimAt = new Map() // key → time claimed; this instance's own claims
  const published = new Set() // own claims the journal on disk has listed
  // Own claims of records a turn is using: key → {entry, at}. Their rows stay
  // in the file, so a host replaced mid-turn does not lose the thread.
  const held = new Map()
  // Keys this instance released itself (set() after take()) while the journal
  // on disk may still list them: they must not be read back from it. Emptied
  // once a journal without them has been written. `unwritten` are those whose
  // row is not in the file yet: their claim is lifted only after it is.
  const released = new Set()
  const unwritten = new Set()
  const forgetClaim = (k) => { claimed.delete(k); claimAt.delete(k); published.delete(k); held.delete(k) }
  const stamp = (f) => {
    if (!f) return null
    try { const s = statSync(f); return `${s.ino}:${s.mtimeMs}:${s.size}` } catch { return null }
  }
  // Both files are parsed only when they changed: parsing them on every call
  // blocked the host's event loop for as long as a request took to route.
  let journal = null // {claims, at, by} as last parsed or written
  let journalRead = null
  const loadJournal = () => {
    const at = stamp(journalFile)
    if (at !== journalRead) {
      journalRead = at
      try {
        const j = JSON.parse(readFileSync(journalFile, 'utf8'))
        journal = Array.isArray(j?.claims) ? { claims: j.claims, at: new Map(Object.entries(j.at ?? {})), by: new Map(Object.entries(j.by ?? {})) } : null
      } catch { journal = null }
    }
    return journal
  }
  // Owners of the in-use claims of other processes, as last read.
  let owners = new Set()
  // The journal's claims as key → time claimed, or null when there is no
  // readable journal. `at` stands beside the list, so a host on an older
  // version still reads the list; a claim it wrote has no time and counts from
  // now. Claims past the TTL are left out: the process that made one may be
  // gone, and nobody else would ever lift it. `by` names the process using a
  // record: once that process is gone the claim is void and the row, which is
  // still in the file, is free again.
  const journalClaims = () => {
    const j = loadJournal()
    if (!j) return null
    const out = new Map()
    const by = new Map()
    const alive = new Map()
    owners = new Set()
    for (const k of j.claims) {
      if (typeof k !== 'string') continue
      let at = j.at.get(k)
      if (!Number.isFinite(at)) at = now()
      if (now() - at > ttlMs) continue
      const owner = j.by.get(k)
      if (Number.isInteger(owner)) {
        if (!alive.has(owner)) alive.set(owner, owner === pid || isAlive(owner))
        if (!alive.get(owner)) continue
        if (owner !== pid) owners.add(owner)
        by.set(k, owner)
      }
      out.set(k, at)
    }
    out.by = by
    return out
  }
  // Bring the claims in memory in line with the journal. A claim that was on
  // disk and is gone from it was released: the instance that took the key has
  // written it back. Claims used to be only ever added, so an instance that
  // once saw a key claimed never saw it again, however often its owner stored
  // it (reproduced 2026-12-23: a refused hand-over on one account made the
  // other accounts blind to the session, and they opened a new thread). An
  // own claim that never reached the disk is still this instance's to keep.
  let merged = null // the file rows last merged into the map
  const absorb = (disk) => {
    let dropped = false
    for (const k of [...claimed]) {
      if (disk.has(k) || (claimAt.has(k) && !published.has(k))) continue
      forgetClaim(k)
      dropped = true
    }
    for (const k of disk.keys()) {
      if (released.has(k) || unwritten.has(k)) continue
      if (claimAt.has(k)) published.add(k)
      if (!claimed.has(k)) { claimed.add(k); map.delete(k) }
    }
    // The row of a released key may have been skipped while it was claimed.
    if (dropped) merged = null
  }
  const readJournal = () => {
    if (!journalFile) return
    const disk = journalClaims()
    if (disk) absorb(disk)
  }
  let dirty = false // rows the file does not have, or has and should not
  let journalDirty = false
  let retryTimer = null
  // Another instance holds a lock: the write is made shortly, and the timer
  // keeps a short-lived process alive until it is.
  const retryLater = () => {
    if (retryTimer) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (dirty) writeNow()
      if (journalDirty) writeJournal()
    }, RETRY_MS)
  }
  const locked = (target, change) => {
    try {
      withFileLock(`${target}.lock`, change, { waitMs: STORE_LOCK_WAIT_MS })
    } catch (e) {
      if (e?.code === 'ELOCKED') retryLater()
      // anything else: best effort — the cache is an optimization
    }
  }
  const writeJournal = () => {
    if (!journalFile) return
    journalDirty = true
    // The journal is merged and rewritten like the session file, so it is
    // changed under the same kind of lock: two instances claiming at once
    // each wrote the claims they read, and the slower one dropped the
    // other's — a dropped claim is a key the other instance had taken, and
    // its stale copy could then bring the key back into use.
    locked(journalFile, () => {
      // Merged, not overwritten: another instance's claim is not in this
      // instance's claimAt, and writing only the local ones removed them
      // from the file — the key then looked free to every later instance,
      // and two requests could continue one thread (reproduced 2026-12-20,
      // two accounts' bridges on one file). Own claims another instance has
      // released since are dropped by absorb, not written again.
      const disk = journalClaims()
      if (disk) absorb(disk)
      const claims = new Map(disk ?? [])
      const by = new Map(disk?.by ?? [])
      for (const k of released) { claims.delete(k); by.delete(k) }
      // Claims expire with the entries they removed: a key reused later (the
      // same client session id) must be storable again once its claim is old.
      for (const [k, at] of [...claimAt]) {
        if (now() - at > ttlMs) { claims.delete(k); by.delete(k); forgetClaim(k); continue }
        claims.set(k, at)
        if (held.has(k)) by.set(k, pid)
        else by.delete(k)
      }
      // Written by hand: thousands of claims turned into an object first cost
      // more than the write.
      const keys = [...claims.keys()]
      const quoted = keys.map((k) => JSON.stringify(k))
      const pairs = (map) => keys.flatMap((k, i) => (map.has(k) ? [`${quoted[i]}:${map.get(k)}`] : [])).join(',')
      writeFileSync(`${journalFile}.tmp`, `{"claims":[${quoted.join(',')}],"at":{${pairs(claims)}},"by":{${pairs(by)}}}`)
      renameSync(`${journalFile}.tmp`, journalFile)
      journal = { claims: keys, at: claims, by }
      journalRead = journalStamp = stamp(journalFile)
      for (const k of claimAt.keys()) published.add(k)
      released.clear()
      journalDirty = false
    })
  }
  let cache = null // the file's rows, as last parsed or written
  let cacheRead = null
  let damaged = false // the file is there but cannot be read as a store
  const loadRows = () => {
    const at = stamp(file)
    if (at !== cacheRead) {
      cacheRead = at
      damaged = false
      try {
        const text = readFileSync(file, 'utf8')
        damaged = true
        const db = JSON.parse(text)
        cache = new Map(db?.entries && typeof db.entries === 'object' ? Object.entries(db.entries) : [])
        damaged = !db?.entries || typeof db.entries !== 'object'
      } catch { cache = null } // missing/corrupt → nothing to merge
    }
    return cache
  }
  const usable = (v) => v && typeof v.threadId === 'string' && Number.isFinite(v.at) && now() - v.at <= ttlMs
  const mergeRows = (rows) => {
    for (const [k, v] of rows) {
      if (claimed.has(k) || !usable(v)) continue
      // The newer copy wins, not this instance's. "This instance's copy is at
      // least as new" was false as soon as another instance (the other
      // account's bridge, a second host during an update) wrote the same key
      // again: this one kept its older copy, named the thread the conversation
      // had already left, and — on a record that predated the session id —
      // treated the key as unlabelled, which every session may take
      // (reproduced 2026-12-22).
      const have = map.get(k)
      if (have && have.at >= v.at) continue
      const entry = rowToEntry(v)
      if (Number.isFinite(v.at)) ageOf.set(entry, v.at)
      map.set(k, { entry, at: v.at })
    }
    merged = rows
  }
  // Merge whatever another instance saved since this one last looked.
  const refresh = () => {
    if (!file) return
    const js = stamp(journalFile)
    // A claim whose owner died leaves the journal unchanged, so the owners are asked.
    if (js !== journalStamp || [...owners].some((p) => !isAlive(p))) { journalStamp = js; readJournal() }
    const rows = loadRows()
    if (rows && rows !== merged) mergeRows(rows)
  }
  if (file) {
    readJournal()
    journalStamp = stamp(journalFile)
    const rows = loadRows()
    if (rows) mergeRows(rows)
  }
  let saveTimer = null
  // A row's text is kept: serialising every row again for each write costs far
  // more than the write itself.
  const texts = new WeakMap() // file row → its JSON
  const rowsOfMap = new WeakMap() // map value → file row
  const rowOf = (v) => {
    let row = rowsOfMap.get(v)
    if (!row) rowsOfMap.set(v, row = entryToRow(v.entry, v.at))
    return row
  }
  const textOfRow = (row) => {
    let t = texts.get(row)
    if (t === undefined) texts.set(row, t = JSON.stringify(row))
    return t
  }
  const writeNow = () => {
    if (!file || !dirty) return
    // Read, merge and write under the lock: without it two processes each
    // wrote the file they had read, and the slower one erased every key the
    // other stored since (see withFileLock).
    locked(file, () => {
      mkdirSync(dirname(file), { recursive: true })
      // Merge instead of overwrite: the file holds every instance's entries
      // and this instance only knows its own. Keys it never saw stay as the
      // file has them; keys it knows are written from its own copy; keys
      // anyone claimed are not written from a copy.
      const entries = new Map()
      // Only rows this instance removed itself go, and only the copy it
      // took: a row stored after that is another instance handing the key
      // back, and it may reach this file before the journal says so. A row
      // in use stays, hidden by its claim in the journal.
      const rows = loadRows()
      // Written over, a damaged file is gone for good: keep it beside this one.
      if (damaged) renameSync(file, `${file}.damaged-${new Date(now()).toISOString().replace(/[:.]/g, '-')}`)
      for (const [k, v] of rows ?? []) if (usable(v) && (held.has(k) || !(v.at <= claimAt.get(k)))) entries.set(k, v)
      // The newer copy wins. This instance's copy was newest when it wrote it;
      // another instance (the other account's bridge) may have written the
      // same key since — a session moved to another account and stored again —
      // and its copy is then the one that describes where the conversation
      // is. "This instance's copy wins" put the older thread back on disk, and
      // the next request continued a thread that had stopped a few turns ago
      // (live 2026-12-20, Claude Code: two threads, one conversation).
      const put = (k, v) => {
        const there = entries.get(k)
        if (!there || v.at > there.at) entries.set(k, rowOf(v))
      }
      for (const [k, v] of map) if (!claimed.has(k)) put(k, v)
      for (const [k, v] of held) put(k, v)
      if (entries.size > cap) {
        const oldest = [...entries].filter(([k]) => !held.has(k)).sort((a, b) => a[1].at - b[1].at)
        for (const [k] of oldest.slice(0, entries.size - cap)) { entries.delete(k); map.delete(k) }
      }
      let body = ''
      for (const [k, v] of entries) body += `${body ? ',' : ''}${JSON.stringify(k)}:${textOfRow(v)}`
      writeFileSync(`${file}.tmp`, `{"entries":{${body}}}`)
      renameSync(`${file}.tmp`, file)
      cache = entries
      damaged = false
      cacheRead = stamp(file)
      // This instance now knows the file as it stands, so it takes in the rows
      // others wrote. Without this a write hid every row stored since the last
      // read until the file changed again.
      mergeRows(entries)
      dirty = false
      for (const k of unwritten) released.add(k)
      unwritten.clear()
    })
    if (!dirty && (journalDirty || released.size)) writeJournal()
  }
  const persist = () => {
    if (!file) return
    dirty = true
    if (saveTimer) return
    saveTimer = setTimeout(() => { saveTimer = null; writeNow() }, 200)
    saveTimer.unref?.()
  }
  // Writes now instead of after the debounce. A host runs for days and the
  // debounce only batches; a short-lived process (a test writer, a one-shot
  // script) would otherwise exit with its entries still in memory.
  const flush = () => {
    if (!file) return
    clearTimeout(saveTimer)
    saveTimer = null
    writeNow()
  }
  // The same record but for its time: putting it back needs no file write.
  const onDisk = (key, v) => {
    const there = loadRows()?.get(key)
    return !!there && JSON.stringify({ ...there, at: 0 }) === JSON.stringify({ ...entryToRow(v.entry, v.at), at: 0 })
  }
  // The time of the newest copy of a key this instance knows of: its own, the
  // one a turn holds, the row in the file, and the claims, its own and the
  // other instances'. Copies are compared by their time and the older one
  // loses a tie, so what replaces a key is dated after all of these, and a
  // claim covers all of them.
  const newestKnown = (key) => Math.max(0, ...[
    map.get(key)?.at, held.get(key)?.at, claimAt.get(key),
    file ? loadRows()?.get(key)?.at : undefined,
    journalFile ? loadJournal()?.at.get(key) : undefined,
  ].filter(Number.isFinite))
  // A claim must be on disk before anything else can see the key again. With
  // `use` the record is being used by a turn and stays in the file; without it
  // the record is removed.
  const claim = (key, use) => {
    const v = map.get(key)
    // Not before the record it claims: one stored twice within a millisecond
    // is dated ahead of the clock, and a claim dated by the clock left it in
    // the file.
    const at = Math.max(now(), newestKnown(key))
    claimed.add(key)
    claimAt.set(key, at)
    // A new claim: what an earlier one of the same key had published says
    // nothing about this one.
    published.delete(key)
    released.delete(key)
    unwritten.delete(key)
    map.delete(key)
    if (use && v) held.set(key, v)
    else held.delete(key)
    writeJournal()
    if (!use) { dirty = !!file; writeNow() }
    else if (file && !onDisk(key, v)) persist()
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
    /**
     * When the thread of this record last finished a turn: the time the turn
     * stored, or for a record read from a file written before that existed,
     * when its row was last written. Undefined when neither is known.
     */
    lastTurnAt,
    /** Live entry without claiming it (bookkeeping that must not consume). */
    peek: (key) => live(key)?.entry,
    /**
     * The record a turn in flight is using, or undefined. A taken key is
     * hidden from every reader, and a request of the same client session that
     * lands on another account while that turn runs used to read the hidden
     * record as no record and start the conversation again in a new thread
     * (live 2026-12-26, twice in two minutes). This says "in use" without
     * giving the key away: own claims report the record they hold, and a
     * claim of another process (journal `by` with its owner still alive) the
     * row that is still in the file.
     */
    inUse(key) {
      refresh()
      // Own claim of a record a turn is using. A claim this instance only
      // absorbed from the journal is not in `held`: it belongs to another
      // process and is answered from the journal below.
      const v = held.get(key)
      if (v) return now() - v.at <= ttlMs ? v.entry : undefined
      if (!journalFile) return undefined
      const disk = journalClaims()
      const owner = disk?.by.get(key)
      if (!Number.isInteger(owner) || owner === pid) return undefined
      const row = loadRows()?.get(key)
      return usable(row) ? rowToEntry(row) : undefined
    },
    /** First live entry matching pred → {key, entry}; does not remove it. */
    findEntry(pred) {
      refresh()
      for (const [key, v] of map) {
        if (claimed.has(key)) continue
        if (now() - v.at > ttlMs) { map.delete(key); continue }
        if (pred(v.entry, key)) return { key, entry: v.entry }
      }
      return undefined
    },
    /**
     * The session ids live records name for `threadId`, `''` for a record
     * written before the field existed. A thread may be named by one key per
     * session id, and by the content key as well; the set says who holds it
     * (see threadBelongsTo).
     */
    threadHolders(threadId) {
      refresh()
      const id = String(threadId ?? '')
      const out = new Set()
      if (!id) return out
      // Only live records hold a thread. An entry past its TTL is gone for
      // every other reader (live() deletes it), and counting it here kept a
      // thread refused to everyone for the whole TTL after the session that
      // owned it had already expired (reproduced 2026-12-22): the holders
      // said "another session", while has() said the record was gone.
      for (const [k, v] of map) {
        if (claimed.has(k)) continue
        if (!v || now() - v.at > ttlMs) { map.delete(k); continue }
        const e = v?.entry
        if (e && typeof e === 'object' && String(e.threadId ?? '') === id) out.add(String(e.sid ?? ''))
      }
      return out
    },
    take(key) {
      const v = live(key)
      if (!v) return undefined
      claim(key, true)
      return v.entry
    },
    /**
     * Remove an entry. The bridge takes an entry before it sets up a device;
     * a setup that fails hands the same entry to the text handler under the
     * same keys, and the handler's write re-stores it.
     */
    drop(key) {
      claim(key, false)
    },
    set(key, entry) {
      refresh()
      // The journal has to be rewritten even when this key was the last one
      // claimed: `if (claimed.size)` left the old claim on disk, and every
      // other instance (another account's bridge, the host after a restart)
      // then read the key as taken for the whole TTL — the thread was written
      // and could never be found again (reproduced 2026-12-20: set → take →
      // set in one instance, peek in a fresh one returned undefined).
      const hadClaim = claimed.has(key)
      // Newer than every copy of the key this instance knows. Two stores within
      // one millisecond tied, and the older copy then stayed, in the file and
      // in the other instances.
      const newest = newestKnown(key)
      // A record that does not say when its turn ended was not written by a
      // turn: it was put back, marked or amended, and its thread is as old as
      // the records of it this store already has, live or taken by a turn.
      // Without this an old thread looked new again each time its record was
      // touched, and was continued although it no longer held the
      // conversation (see THREAD_IDLE_MAX_MS).
      // Its other records count as well, under whatever key: one thread is
      // kept under several, a turn takes them all, and the first one stored
      // back releases the rest — the second copy found nothing under its own
      // key and came back new (2026-12-26, review). Of several ages the
      // youngest holds: a turn on the thread is a turn for all its records.
      if (entry && typeof entry === 'object' && entry.threadId && !Number.isFinite(entry.turnAt)) {
        let age = ageOf.get(entry)
        const older = (v) => {
          if (v?.entry?.threadId !== entry.threadId) return
          const t = lastTurnAt(v.entry)
          if (Number.isFinite(t) && !(t <= age)) age = t
        }
        for (const v of map.values()) older(v)
        for (const v of held.values()) older(v)
        if (Number.isFinite(age)) ageOf.set(entry, age)
      }
      forgetClaim(key)
      map.delete(key)
      const v = { entry, at: Math.max(now(), newest + 1) }
      map.set(key, v)
      // The record a turn took is replaced once its thread is stored again,
      // under this key or the next: only now does the taken row leave the file.
      for (const [k, h] of held) if (entry?.threadId && h.entry.threadId === entry.threadId) { held.delete(k); journalDirty = true }
      // By age, not by position: rows another instance wrote join at the end of
      // the map however old they are, and the conversations in use went first.
      if (map.size > cap) {
        const byAge = [...map].sort((a, b) => a[1].at - b[1].at)
        for (const [k] of byAge.slice(0, map.size - cap)) map.delete(k)
      }
      if (!hadClaim) return persist()
      // The row goes to disk before the claim is lifted: an instance that sees
      // the key free must find the record that was written for it. A record put
      // back as it was taken is there already.
      if (file && onDisk(key, v)) {
        released.add(key)
        persist()
        return writeJournal()
      }
      unwritten.add(key)
      dirty = !!file
      flush()
    },
    get size() { return map.size },
    /** Write pending entries now (the debounced write would never run in a short-lived process). */
    flush,
    clear() {
      for (const k of [...map.keys()]) { const at = Math.max(now(), newestKnown(k)); claimed.add(k); claimAt.set(k, at); published.delete(k); released.delete(k) }
      map.clear()
      held.clear()
      writeJournal()
      dirty = !!file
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
