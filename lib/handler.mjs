// Serve one OpenAI Chat Completions request through an Amazon Quick chat turn.
//
// Quick has no OpenAI-shaped HTTP API: the desktop client talks to a bidi
// WebSocket (`session_connect` → `user_message` → text_delta/thinking_delta/…
// → message_complete). This module renders the OpenAI message list into Quick's
// text protocol, runs the turn on a cached thread, and re-emits the event
// stream as chat.completion / chat.completion.chunk.
//
// OpenAI `tools` have no wire channel either, but the model emits a
// caller-defined <tool_call>{json}</tool_call> convention as plain text when
// the instruction is inline and strong (verified live). lib/tools.mjs owns the
// preamble + streaming parser; results return as role:'tool' messages rendered
// into the next turn's text.
import { QuickSocket, QuickWsError } from './quickws.mjs'
import { OutpostError } from './outpost.mjs'
import { maskAccount } from './oauth.mjs'
import { uploadImage, uploadFile } from './attach.mjs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { isPermissionReview, prepareReview, materializeReview, readReview } from './review.mjs'
import { normalizeTools, aliasClientTools, aliasToolChoice, buildToolPreamble, createToolCallParser, createSourcesStripper, buildHonestJsonPrompt, rewriteMessagesForHonestJson, createHonestJsonParser, extractUserInstructionsFull, USER_INSTRUCTIONS_CAP } from './tools.mjs'
import { profileUsage } from './usage.mjs'
import { choiceNote } from './ask.mjs'
import { isCompactionRequest, summaryTurn, adoptHandoff } from './compaction.mjs'
import { adoptSubagent } from './subagent.mjs'

export { isCompactionRequest }
import { createAdvancedGate } from './advanced-gate.mjs'
import {
  AGENT_MODES, MODELS, modeFor, effortFor, renderTranscript, renderDelta, renderToolCalls, textOf,
  byteLen, capMiddle, escapedBytes, setInstructions, UPSTREAM_TEXT_LIMIT, USER_TURN_CAP, canonRole, pickImages, MAX_UPLOADS,
} from './translate.mjs'
import { fillToolImages } from './tool-images.mjs'
import {
  chainHashes, sessionScope, sessionScopeFor, findContinuation, extendHash, replyMessage,
  replyAnchor, replyContent, tailAnchor, openAnchor, onlyThread, accountFingerprint, sessionKeyScope,
  sessionRecord, threadBelongsTo, bindSessionThread,
  belongsToRequest, isToollessRecord, provenRecord, startedElsewhere, unseenBy, THREAD_IDLE_MAX_MS,
} from './sessions.mjs'
import { isEmptyShell, holdEmptyShell, shownText } from './empty-shell.mjs'
import { writeClip, renderNote, readToolNames, NOTE_CAP, MAX_ATTACH_BYTES } from './archive.mjs'

// The surface describes the machine the tools run on. Announcing the
// vendor's Windows default on a Mac made the client's own macOS history
// read as an environment mismatch (see surfaceFor in native.mjs).
// Quick has no Linux desktop client: _LINUX is refused by the WS gateway at
// the upgrade (HTTP 401 Unsupported surface type), so Linux uses the vendor
// default (see lib/native.mjs).
const SURFACE_BY_PLATFORM = {
  darwin: 'QUICK_WORK_DESKTOP_MAC',
  win32: 'QUICK_WORK_DESKTOP_WINDOWS',
  linux: 'QUICK_WORK_DESKTOP_WINDOWS',
}
const SURFACE = SURFACE_BY_PLATFORM[process.platform] || 'QUICK_WORK_DESKTOP_WINDOWS'
const APP_VERSION = '1.2.4660'
// Reserve room for instructions while sizing the transcript and tools. The
// final payload gives instructions all remaining space in the encoded frame.
const SYSTEM_PROMPT_RESERVE = 32 * 1024
// Text room kept free when inline images claim the frame.
const IMAGE_TEXT_RESERVE = 8 * 1024
// Numeric plugin option with a default; 0 is a real value (disables the timer).
// A reasoning-only turn the server cuts off after this long hit Quick's
// per-turn output cap, not a transient fault: the same request re-sent thinks
// the same way and dies the same way (#50, 11 identical ~10-minute retries).
const THINK_ONLY_STALL_MS = 4 * 60 * 1000
const msOpt = (v, fallback) => {
  if (v == null || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}
// Sentinel for "headerWaitMs elapsed while waiting for first output".
const HDR_WAIT = Symbol('header-wait')

export const PLAIN_TEXT_NOTE = 'Reply formatting: don\'t emit AWS Quick UI tags (such as <decision>, <option> or a sources block) — this client shows them as raw text; when the user needs to choose, ask with a short numbered list. This only affects how replies are formatted, not code or file contents.'
// A client with a question dialog gets the choice through it (see ask.mjs).
const formatNote = (tools, messages) => {
  const choice = choiceNote(tools, messages)
  return choice ? `Reply formatting: plain text or Markdown. ${choice} This only affects how replies are formatted, not code or file contents.` : PLAIN_TEXT_NOTE
}
// With client tools, a formatting note alone reads as "put files in the chat":
// verified live, the model then pasted the code instead of calling Write.
// Placeholder tool name handed to the client when a <tool_call> can't be
// parsed (see consume): no client has it, so nothing runs.
export const INVALID_CALL_TOOL = 'aws_quick_invalid_tool_call'
export const TOOLS_STILL_APPLY = 'When the user asks you to make or change something (a page, script, file or project), do it on the user\'s machine with the client tools — write the file rather than pasting its contents into the reply.'

// Salvaged native client calls re-stated for a smart-mode thread: the same
// assistant form rewriteMessagesForHonestJson uses, so Opus never sees the
// <tool_call> convention it refuses as prompt injection (#25).
function renderHonestSalvageCalls(calls, mapToolName) {
  const list = (calls || []).map((c) => {
    let input = c?.arguments ?? {}
    if (typeof input === 'string') {
      try { input = JSON.parse(input) } catch { input = { raw: input } }
    }
    const name = typeof mapToolName === 'function' ? mapToolName(c?.name ?? 'tool') : (c?.name ?? 'tool')
    return { name, input: input && typeof input === 'object' ? input : {} }
  })
  return '```json\n' + JSON.stringify({ status: 'need_tool', calls: list }) + '\n```'
}

const CLIENT_WEB_SEARCH_RE = /web[_-]?search/i

// With client tools, the adapter sets web_search_enabled: false so Quick's
// built-in search doesn't answer directly instead of emitting <tool_call>.
// Quick's runtime then injects a system-level prohibition naming `web_search`
// verbatim, which overpowers prose clarifications on cautious models. Colliding
// client tools are aliased (e.g. `web_search` -> `client_web_search`) in
// lib/tools.mjs; clarify per turn in custom_prompt so models connect any
// harness-prompt references to the original name with the exposed alias.
export function clientWebSearchNote(tools, toUpstream = aliasClientTools(tools).toUpstream) {
  const aliased = []
  const aliasedSet = new Set()
  const other = []
  const otherSet = new Set()
  for (const t of tools ?? []) {
    if (!t?.name) continue
    const alias = toUpstream?.get(t.name)
    if (alias && alias !== t.name) {
      if (!aliasedSet.has(t.name)) {
        aliasedSet.add(t.name)
        aliased.push([t.name, alias])
      }
    } else if (CLIENT_WEB_SEARCH_RE.test(t.name) && !otherSet.has(t.name)) {
      otherSet.add(t.name)
      other.push(t.name)
    }
  }
  if (!aliased.length && !other.length) return ''
  const parts = [
    'Web search note: Quick\'s built-in web search is turned off by this adapter (not by the user) only so server-side search won\'t bypass client tools.',
  ]
  if (aliased.length === 1) {
    const [orig, alias] = aliased[0]
    parts.push(`The client tool \`${orig}\` is enabled and exposed in the client tool list as \`${alias}\` (references to \`${orig}\` in the application instructions mean \`${alias}\`) — when web search is needed, call \`${alias}\` via <tool_call>.`)
  } else if (aliased.length > 1) {
    const list = aliased.map(([orig, alias]) => `\`${orig}\` (exposed as \`${alias}\`)`).join(', ')
    parts.push(`The client tools ${list} are enabled (references to the original names in the application instructions mean those aliases) — when web search is needed, call the \`client_*\` alias via <tool_call>.`)
  }
  if (other.length) {
    const list = other.map((n) => `\`${n}\``).join(', ')
    if (!aliased.length) {
      const subject = other.length === 1 ? `The client tool ${list} is` : `The client tools ${list} are`
      parts.push(`${subject} enabled and available — when web search is needed, call ${other.length === 1 ? 'it' : 'them'} normally via <tool_call>.`)
    } else {
      const subject = other.length === 1 ? `The client tool ${list} is` : `The client tools ${list} are`
      parts.push(`${subject} also enabled and callable via <tool_call>.`)
    }
  }
  return parts.join(' ')
}

function errorResponse(status, message, type = 'api_error', code = status) {
  return new Response(JSON.stringify({ error: { message, type, code } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// What the model is told about the session it runs in. Quick's own system text
// says that no user devices are accessible from this turn and sends the model
// to the Quick app on a device; the model then reported the user's computer,
// the CLI or the tools as offline while every one of them was connected and
// working. The wording below states what is true for an app-driven session:
// the application is connected and executes the client tools, and Quick's own
// device list being empty is normal and says nothing about the application.
export const OFFLINE_GUARD = `Quick's own list of connected devices is expected to be empty in this session, and that is normal. When client tools are listed in the message, they are what reaches the user's computer, not that list. An empty list does not mean that the computer, the application or its tools are offline, and there is nothing to open or reconnect in the Quick app. A "no connector id" error means that the tool name or arguments were wrong: check the name against the listed tools and try again. Any other tool error is that tool's own result; report it as it is.`

export function callingContextPrompt({ hasTools, jsonMode, directBackend }) {
  if (hasTools && !jsonMode) {
    return directBackend
      ? `Calling context: this chat is driven by an external application, and that application is connected and working: it executes the client tools listed in the message on the user's machine. Quick's built-in device tools (local files, apps) are not part of this session, so use the client tools instead. ${OFFLINE_GUARD} For questions about the user's project, files or code, call the client tools to read current contents — earlier tool results may be partial, and a fresh read beats guessing. If a client tool fails, report the error it returned.`
      : `Calling context: this chat is driven by an external application, and that application is connected and working: it executes the client tools listed in the message on the user's machine. For questions about the user's project, files or code, call them to read current contents; earlier tool results may be partial, and a fresh read beats guessing. ${OFFLINE_GUARD}`
  }
  if (!directBackend) return ''
  return jsonMode
    ? `Calling context: this chat is driven by an external application, which is connected and working right now. It runs the client tools listed in the message on the user's machine and returns their output to you. Quick's built-in tools that need the user's device (local files, apps) are not used in this session — use the client tools listed in the message instead of declining or saying you have no access. ${OFFLINE_GUARD} If a client tool fails, report the error it returned.`
    : `Calling context: this chat is driven by an external application. Quick's built-in tools that need the user's device (local files, apps) are not used in this session, so if the request needs local files or apps, say that no client tool was provided for this turn rather than attempting it with Quick's built-in tools. ${OFFLINE_GUARD}`
}

// Quota exhaustion can surface as a NORMAL assistant reply — no error frame,
// just this fixed sentence as the entire message (first reported by
// kuk-888/aws-quick2api). Passed through, the client sees the model suddenly
// talking nonsense mid-task; detected, magpie fails over to another account.
const PSEUDO200_PHRASES = [
  "you've reached your usage limit. check your profile for details.",
  'you have reached your usage limit. check your profile for details.',
]

function normalizePseudo200(text) {
  return text.trimStart().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ')
}

/** Exact whole-message match — the reply is nothing but the quota sentence. */
export function isPseudo200UsageLimitText(text) {
  const norm = normalizePseudo200(String(text ?? '')).trimEnd()
  if (!norm || norm.length > 140) return false
  return /^you(?:'ve| have) reached your usage limit\.\s*check your profile for details\.?$/i.test(norm)
}

/** Streaming prefix match — text so far could still become the quota sentence. */
export function isPseudo200UsageLimitPrefix(text) {
  const norm = normalizePseudo200(String(text ?? ''))
  if (!norm) return true
  if (norm.length > 80) return false
  return PSEUDO200_PHRASES.some((phrase) => phrase.startsWith(norm))
}

/**
 * Amazon Quick's content check answers a blocked request with plain assistant
 * text, "That content did not pass our automated check. Try asking again - a
 * small rephrase usually helps." Delivered as it is, the client takes it for
 * the model's answer. It is reported as a 400 content_filter error instead.
 * Not a quota error: every account applies the same check, so the request is
 * not moved to another account and this account is not marked exhausted.
 * Shared with the native bridge (lib/native.mjs).
 */
const BLOCKED_SENTENCE = 'that content did not pass our automated check. try asking again - a small rephrase usually helps.'
const normalizeBlocked = (text) => String(text ?? '').trimStart().toLowerCase()
  .replace(/[‘’]/g, "'").replace(/[–—]/g, '-').replace(/\s+/g, ' ')

/** Exact whole-message match: the reply is nothing but the content-check sentence. */
export function isBlockedText(text) {
  const norm = normalizeBlocked(text).trimEnd()
  if (!norm || norm.length > 160) return false
  return /^that content did not pass our automated check\.(?: try asking again ?- ?a small rephrase usually helps\.?)?$/.test(norm)
}

/** Streaming prefix match: text so far could still become the content-check sentence. */
export function isBlockedPrefix(text) {
  const norm = normalizeBlocked(text)
  return !norm || BLOCKED_SENTENCE.startsWith(norm)
}

export const blockedError = () => new QuickWsError(
  'Amazon Quick content check blocked this request: "That content did not pass our automated check. Try asking again - a small rephrase usually helps." Rephrase and retry; another account applies the same check.',
  { kind: 'blocked' })

/**
 * Quick's content filter can also stop a turn with an error (or
 * guardrail_blocked) frame: "The model's content filter stopped this reply.
 * Rephrase, or start a new chat." Once that content is in the conversation
 * every later turn is stopped the same way, on any account, so it is a 400
 * content_filter error like the content-check sentence: never a fallback, a
 * retry on another account, or an empty 200.
 */
export const isFilterStop = (text) => /content filter stopped this reply/i.test(String(text ?? ''))
export const filterStopError = (detail) => new QuickWsError(
  `Amazon Quick content filter stopped this reply: "${String(detail || "The model's content filter stopped this reply.").slice(0, 300)}" `
  + 'The same conversation is stopped the same way on every account: rephrase or remove the latest content, or start a new chat.',
  { kind: 'blocked' })

// ---------------------------------------------------------------------------
// Sentinel sentences at the END of a reply
//
// The usage-limit sentence and the content-check sentence (isPseudo200* and
// isBlocked* above) stand in for an error when an account cannot answer. They
// were first seen as the whole reply; on 2026-12-17/18 two more shapes turned
// up, both AFTER the account had already produced output in the same turn:
//   - as a text block of its own behind a reasoning block
//       [text "Two existing pytest assertions constrain the edit: ..."]
//       [reasoning]
//       [text "You've reached your usage limit. Check your profile for details."]
//   - glued to the end of the last text, with no space in between
//       "The tools are loaded. I'll write the parser file first.You've reached ..."
// A check made only at the start of the turn let both through as the model's
// own answer (the client printed the sentence in the middle of a task).
//
// The guard sits between the text deltas and the client. It releases text at
// once, except the tail that could still become one of the sentences (one
// sentence long at most, normally nothing), and at the end of the turn it says
// whether what it still holds is exactly such a sentence. A sentence that
// follows an opening quote, a colon or a list marker, or sits inside a code
// block, is a mention of it and not Quick's own: it is delivered.
// ---------------------------------------------------------------------------
const SENTINEL_MAX = 110 // longer than the longest sentence the guard has to recognise
const MENTION_BEFORE = /(?:["“”'‘’`「」『』(（\[>:：]|(?:^|\n)[ \t]*(?:[-*•]|\d+[.)]))[ \t]*$/

const couldBecomeSentinel = (text) => isPseudo200UsageLimitPrefix(text) || isBlockedPrefix(text)

/** Where the end of `text` could still turn into one of the sentences; text.length when nowhere. */
function sentinelHoldIndex(text) {
  for (let i = Math.max(0, text.length - SENTINEL_MAX); i < text.length; i++) {
    if (/\s/.test(text[i])) continue
    // trailing whitespace after the sentence does not make it a different one
    if (couldBecomeSentinel(text.slice(i).trimEnd())) return i
  }
  return text.length
}

/**
 * One guard per Quick turn. push(delta) takes a text delta and returns what can
 * be delivered now; breakRun() is called when a reasoning block goes by (the next
 * text starts a new run); flush() hands over everything held (a tool call proves
 * the text before it is real); end() closes the turn and returns
 * { text, sentinel }: sentinel is 'quota' or 'blocked' when the turn ended on
 * one of Quick's sentences (text is then empty), else null.
 */
export function createSentinelGuard() {
  let held = ''
  let recent = '' // the end of what was released in the current run of text
  let fenced = false // inside a ``` block of the released text
  let ticks = 0 // backticks at the end of the released text that are not yet a full ```
  const released = (out) => {
    if (!out) return out
    for (const ch of out) {
      if (ch === '`') {
        if (++ticks === 3) { fenced = !fenced; ticks = 0 }
      } else ticks = 0
    }
    recent = (recent + out).slice(-200)
    return out
  }
  return {
    push(delta) {
      held += String(delta ?? '')
      const at = sentinelHoldIndex(held)
      if (!at) return ''
      const out = held.slice(0, at)
      held = held.slice(at)
      return released(out)
    },
    flush() {
      const out = held
      held = ''
      return released(out)
    },
    breakRun() { recent = ''; fenced = false; ticks = 0 },
    end() {
      const tail = held
      held = ''
      if (tail) {
        const sentinel = isPseudo200UsageLimitText(tail) ? 'quota' : isBlockedText(tail) ? 'blocked' : null
        if (sentinel && !fenced && !MENTION_BEFORE.test(recent)) return { text: '', sentinel }
      }
      return { text: released(tail), sentinel: null }
    },
  }
}

/**
 * A turn that ended with no text and no tool call. Delivered as a 200 it is a
 * reply with nothing in it: the client shows no error and does not retry, and
 * the session looks hung. It is a 502 (api_error) instead, so the gateway
 * moves on and the client sees why. Shared with the native bridge.
 */
export const emptyReplyError = (detail = '') => new QuickWsError(
  `Amazon Quick 返回了空回复：本轮结束时没有正文也没有工具调用${detail ? `（${detail}）` : ''}。已按错误返回，不当作正常结束。`,
  { kind: 'empty' })

/** usage_limit failure type on an error/guardrail event payload (real error frames). */
function isUsageLimitPayload(p) {
  if (!p || typeof p !== 'object') return false
  for (const k of ['error_type', 'errorType', 'failure_type', 'failureType', 'code', 'reason', 'error', 'type']) {
    if (String(p[k] ?? '') === 'usage_limit') return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Session-bucket failover: once a turn hits quota exhaustion, remember WHEN
// the account is usable again and fail fast (429) until then — magpie moves
// to the next account immediately instead of burning a turn per request.
// Keyed by identity; one refresh in flight per account.
// ---------------------------------------------------------------------------
const quotaWindows = new Map()
const quotaRefresh = new Map()

/** How long the account stays exhausted per profile/usage buckets. */
export function exhaustionMinutes(usage) {
  let mins = 0
  const s = usage?.session
  if (s?.exhausted) {
    const r = Number(s.resumeInMinutes)
    // server says when the window resumes; fall back to a conservative 30
    mins = Number.isFinite(r) && r > 0 ? r : 30
  }
  // the account is usable only when BOTH buckets have capacity — when the
  // monthly bucket is also dead the binding constraint is the later time,
  // not the session refill
  const m = usage?.monthly
  if (m?.exhausted) {
    const mm = m.resetsAt ? Math.max(1, (new Date(m.resetsAt).getTime() - Date.now()) / 60000) : 24 * 60
    mins = Math.max(mins, mm)
  }
  return mins
}

/**
 * Which bucket sets the cooldown: 'monthly' when the monthly pool's reset is
 * the later of the two, 'session' when the 5-hour window is, else 'usage'.
 * The 429 text names it; a monthly exhaustion resetting on the 1st must not
 * be told to the user as a session window.
 */
export function exhaustionKind(usage) {
  const s = usage?.session
  const m = usage?.monthly
  const sm = s?.exhausted ? (Number.isFinite(Number(s.resumeInMinutes)) && Number(s.resumeInMinutes) > 0 ? Number(s.resumeInMinutes) : 30) : 0
  const mm = m?.exhausted ? (m.resetsAt ? Math.max(1, (new Date(m.resetsAt).getTime() - Date.now()) / 60000) : 24 * 60) : 0
  if (mm > sm) return 'monthly'
  if (sm > 0) return 'session'
  return 'usage'
}

// The probe is one small call; a hung one must not stand for the account.
const USAGE_PROBE_MS = 10_000

/** Wait for a shared probe, but no longer than this request is wanted. */
function probeSettled(probe, signal) {
  if (!probe || !signal) return probe
  if (signal.aborted) return
  return new Promise((resolve) => {
    const done = () => { signal.removeEventListener('abort', done); resolve() }
    signal.addEventListener('abort', done, { once: true })
    probe.then(done, done)
  })
}

// Logs name an account by its key alone, masked like every other log: what
// follows the `|` is the session's account id, ARN and tenant.
const logName = (identity) => maskAccount(String(identity).split('|')[0])

function quotaMarkExhausted(identity, getSession, log) {
  const win = quotaWindows.get(identity) || {}
  win.exhaustedAt = Date.now()
  if (!win.until || win.until < Date.now() + 60000) win.until = Date.now() + 15 * 60000 // conservative default until the probe refines it
  quotaWindows.set(identity, win)
  if (quotaRefresh.has(identity)) return
  const p = (async () => {
    try {
      const usage = await profileUsage(getSession, { signal: AbortSignal.timeout(USAGE_PROBE_MS) })
      const mins = exhaustionMinutes(usage)
      const w = quotaWindows.get(identity)
      if (!w) return
      if (mins > 0) {
        w.until = Date.now() + mins * 60000
        w.probedAt = Date.now()
        w.kind = exhaustionKind(usage)
        log?.(`[quota] ${logName(identity)}: session/monthly bucket exhausted, skipping account for ~${Math.round(mins)}min`)
      } else if (usage && !usage.error && (usage.session || usage.monthly)) {
        // probe succeeded and buckets look fine — the limit we hit was
        // something else; keep only a short cooldown. A FAILED probe keeps
        // the default window instead of shortening it.
        w.until = Date.now() + 5 * 60000
        w.probedAt = Date.now()
        log?.(`[quota] ${logName(identity)}: usage_limit hit but buckets not exhausted; short 5min cooldown`)
      }
    } catch { /* keep the default window */ }
    finally { quotaRefresh.delete(identity) }
  })()
  quotaRefresh.set(identity, p)
}

/**
 * Minutes left if this identity is inside an exhaustion window, else 0.
 *
 * Re-probes profile/usage adaptively while the window runs (#19): the
 * failure-time probe is a single snapshot and session buckets refill
 * continuously, so a pure countdown either revives late or — when the
 * snapshot was wrong (e.g. monthly misread) — blocks for weeks. Probe
 * interval scales with the remaining window: min(30, max(3, left/10))
 * minutes, so short windows re-check fast and month-long ones cost at
 * most one cheap HTTP call per half hour, only when requests actually
 * arrive. Buckets showing capacity clear the window immediately.
 */
export async function quotaCooldownLeft(identity, getSession, log, signal) {
  const win = quotaWindows.get(identity)
  if (!win?.until) return 0
  let left = win.until - Date.now()
  if (left <= 0) { quotaWindows.delete(identity); return 0 }
  if (!getSession) return left / 60000
  const intervalMs = Math.min(30, Math.max(3, (left / 60000) / 10)) * 60000
  const lastProbe = win.probedAt ?? win.exhaustedAt ?? 0
  if (Date.now() - lastProbe < intervalMs) return left / 60000
  win.probedAt = Date.now() // stamp first: concurrent requests share one probe
  if (!quotaRefresh.has(identity)) {
    const p = (async () => {
      try {
        const usage = await profileUsage(getSession, { signal: AbortSignal.timeout(USAGE_PROBE_MS) })
        const w = quotaWindows.get(identity)
        if (!w) return
        // profileUsage never throws — a failed probe comes back as {error}
        // and must NOT read as recovery; require real bucket data for revival
        const probed = usage && !usage.error && (usage.session || usage.monthly)
        const mins = exhaustionMinutes(usage)
        if (probed && mins <= 0) {
          quotaWindows.delete(identity)
          log?.(`[quota] ${logName(identity)}: buckets have capacity again — account revived`)
        } else if (probed) {
          // still exhausted: correct the window with the fresh resume time
          w.until = Date.now() + mins * 60000
          w.probedAt = Date.now()
          w.kind = exhaustionKind(usage)
        }
      } catch { /* probe failed — the existing window stands */ }
      finally { quotaRefresh.delete(identity) }
    })()
    quotaRefresh.set(identity, p)
  }
  await probeSettled(quotaRefresh.get(identity), signal)
  const w2 = quotaWindows.get(identity)
  if (!w2?.until) return 0
  left = w2.until - Date.now()
  if (left <= 0) { quotaWindows.delete(identity); return 0 }
  return left / 60000
}

/** Which bucket the identity's current cooldown came from ('session'|'monthly'|'usage'). */
export function quotaCooldownKind(identity) {
  const w = quotaWindows.get(identity)
  // A window created by a usage_limit hit before its probe returns has no
  // kind yet; omit the bucket name rather than guessing one.
  return w ? (w.kind || 'usage') : 'usage'
}

/** Test hook: clear all quota windows. */
export function resetQuotaWindows() { quotaWindows.clear(); quotaRefresh.clear() }

/** Test hook: seed a window directly so probe logic can be exercised without waiting. */
export function seedQuotaWindowForTest(identity, win) { quotaWindows.set(identity, { ...win }) }

// Per-account backoff for instructions-attachment uploads: after one failure
// every following turn would otherwise re-attempt, wait for the failure and
// log again. 15 min of plain clipping instead; a later success clears it.
const INSTR_UPLOAD_BACKOFF_MS = 15 * 60 * 1000
const instrUploadBackoff = new Map() // identity → failedUntil (ms epoch)
const instrBackedOff = (identity) => Date.now() < (instrUploadBackoff.get(identity) ?? 0)

/** Test hook: clear instructions-upload backoff state. */
export function resetInstrUploadBackoffForTest() { instrUploadBackoff.clear() }

function errorType(err) {
  if (err?.kind === 'auth') return 'authentication_error'
  if (err?.kind === 'stalled' || err?.kind === 'blocked') return 'invalid_request_error'
  if (err?.status === 429 || err?.kind === 'quota' || err?.kind === 'busy' || err?.kind === 'full') return 'rate_limit_error'
  return 'api_error'
}

/** OpenAI-style error code: content_filter for a content-check block, else the HTTP status. */
function errorCode(err) {
  return err?.kind === 'blocked' ? 'content_filter' : httpStatus(err)
}

function httpStatus(err) {
  if (err instanceof OutpostError || err instanceof QuickWsError) {
    if (err.kind === 'auth') return 401
    if (err.kind === 'abort') return 499
    // 'busy' and 'full' are this account's own capacity limit (see the same
    // mapping in lib/native.mjs): 429 so the gateway hands the request to
    // another account instead of failing it.
    if (err.kind === 'quota' || err.kind === 'busy' || err.kind === 'full') return 429
    if (err.kind === 'spawn' || err.kind === 'timeout') return 503
    if (err.kind === 'stalled') return 422
    if (err.kind === 'blocked') return 400
  }
  return err?.status && err.status >= 400 && err.status < 600 ? err.status : 502
}

// One socket per account. The key is the account and not the Outpost object:
// magpie's loader builds a new backend object on every call. The map holds the
// promise, so requests arriving together share one set-up.
const sockets = new Map() // account → Promise<{ socket, outpost, shape }>

// A request holds its socket from socketFor to its last turn: between two turns
// (an upload, the next priming part, a retry) the socket has no waiter, yet a
// closed QuickSocket refuses the next turn.
const holds = new WeakMap() // socket → requests still using it
const replaced = new WeakSet()

/** Close a socket that was replaced, once no request holds it. */
function retireSocket(socket) {
  replaced.add(socket)
  if (!holds.get(socket)) socket.close()
}

function releaseSocket(socket) {
  holds.set(socket, holds.get(socket) - 1)
  if (replaced.has(socket) && !holds.get(socket)) socket.close()
}

async function socketFor(outpost, options) {
  const account = options?.identity || 'local'
  const extra = {
    surfaceType: options?.surfaceType || SURFACE,
    appVersion: options?.appVersion || APP_VERSION,
    channel: options?.channel,
  }
  const shape = JSON.stringify(extra)
  const previous = sockets.get(account)
  // A set-up that failed hands on the entry before it, so that socket is still
  // reused or closed by whoever queued behind the failure.
  const before = previous?.catch(() => previous.before)
  const next = Promise.resolve(before).then(async (entry) => {
    const ws = entry?.socket.ws
    // A connect that timed out leaves a socket that never opened.
    const failed = !!ws && ws.readyState !== 1 && !entry.socket.connecting
    if (entry && !failed && entry.shape === shape && entry.outpost === outpost) return entry
    const outpostId = await outpost.outpostId()
    // OAuth-provisioned sessions (direct backend) have no local outpost; the
    // server accepts an empty outpostId. A *local* outpost returning none is a
    // real auth failure though.
    if (!outpostId && !outpost.direct) throw new OutpostError('outpost 未返回设备 id（/local/outpost-id），请确认已登录 Amazon Quick', { kind: 'auth', status: 401 })
    if (entry && !failed && entry.shape === shape && entry.socket.outpostId === outpostId) {
      entry.outpost = outpost
      return entry
    }
    if (entry) retireSocket(entry.socket)
    const created = { outpost, shape }
    created.socket = new QuickSocket({ getSession: () => created.outpost.session(), outpostId, extra, log: options?.log })
    return created
  })
  next.before = before
  sockets.set(account, next)
  next.catch(() => {
    if (sockets.get(account) !== next) return
    if (previous) sockets.set(account, previous)
    else sockets.delete(account)
  })
  const { socket } = await next
  holds.set(socket, (holds.get(socket) ?? 0) + 1)
  return socket
}

/** Usage object from a turn_usage event payload (snake_case wire fields). */
function usageFrom(u) {
  if (!u || typeof u !== 'object') return null
  const input = Number(u.input_tokens ?? u.inputTokens) || 0
  const cached = Number(u.cache_read_tokens ?? u.cached_input_tokens ?? u.cachedInputTokens) || 0
  const written = Number(u.cache_write_tokens ?? u.cacheWriteTokens) || 0
  const completion = Number(u.output_tokens ?? u.outputTokens) || 0
  // Quick reports non-cached input, cache reads and cache writes separately;
  // OpenAI prompt_tokens is the whole prompt side.
  const prompt = input + cached + written
  const total = Number(u.total_tokens ?? u.totalTokens) || prompt + completion
  const cost = Number(u.cost_usd ?? u.costUsd)
  const ctx = Number(u.context_window ?? u.contextWindow)
  const resolved = u.resolved_model_id ?? u.served_model_id ?? u.resolvedModelId
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total || prompt + completion,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    // Quick-reported extras; OpenAI clients ignore unknown usage fields.
    ...(Number.isFinite(cost) && cost > 0 ? { cost } : {}),
    ...(Number.isFinite(ctx) && ctx > 0 ? { context_window: ctx } : {}),
    ...(typeof resolved === 'string' && resolved ? { resolved_model_id: resolved } : {}),
  }
}

function addUsage(acc, u) {
  if (!u) return acc
  acc = acc ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  // Each agentic step re-reads the whole thread, so summing prompts counted
  // the same context once per step — clients size their context window from
  // prompt_tokens (Claude Code auto-compacted on it). The prompt is the
  // latest step's; only completions accumulate.
  if (u.prompt_tokens) {
    acc.prompt_tokens = u.prompt_tokens
    if (u.prompt_tokens_details?.cached_tokens) acc.prompt_tokens_details = { cached_tokens: u.prompt_tokens_details.cached_tokens }
    else delete acc.prompt_tokens_details
  }
  acc.completion_tokens += u.completion_tokens || 0
  acc.total_tokens = acc.prompt_tokens + acc.completion_tokens
  if (u.cost) acc.cost = (acc.cost || 0) + u.cost
  // Window and model are per-turn facts, not sums: keep the latest.
  if (u.context_window) acc.context_window = u.context_window
  if (u.resolved_model_id) acc.resolved_model_id = u.resolved_model_id
  return acc
}

/** Quick's own sentences arrive as reply text; a review must not take one for its verdict. */
function refuseSentinelReply(text) {
  if (isPseudo200UsageLimitText(text)) {
    throw new QuickWsError('Quick 账号用量已用尽（usage limit），请等待额度重置或更换账号', { kind: 'quota' })
  }
  if (isBlockedText(text)) throw blockedError()
}

const newCallId = () => `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`

/**
 * Normalized turn output:
 *   {type:'meta', threadId, reused, mode}
 *   {type:'text', text}                 visible answer delta
 *   {type:'reasoning', text}            thinking_delta
 *   {type:'tool_call', id, name, arguments}   parsed <tool_call> block (arguments = JSON string)
 *   {type:'usage', usage}               turn_usage (per message)
 *   {type:'note', text}                 non-fatal oddities worth showing
 *   {type:'done', …}                    terminal bookkeeping
 */
async function* runTurn({ outpost, socket, body, systemText, base, review, sessions, options, signal, standalone = false }) {
  const { agent_mode: mode, thinking_effort: effort } = base
  if (review) {
    // Reviews are one-shot even when Magpie supplied the main chat's session ID.
    try {
      const result = await readReview(socket, review, signal, msOpt(options?.idleTimeoutMs, 300_000))
      refuseSentinelReply(result.text)
      yield { type: 'meta', threadId: review.threadId, reused: false, mode }
      for (const u of result.usage) yield { type: 'usage', usage: usageFrom(u) }
      yield { type: 'text', text: result.text }
    } finally {
      // A primed review thread goes back to the pool for the next check.
      if (review.slot) review.slot.inflight = Math.max(0, review.slot.inflight - 1)
    }
    return
  }
  const messages = body.messages
  const convo = messages.filter((m) => m.role !== 'system' && m.role !== 'developer')
  const tcNone = body.tool_choice === 'none' || (typeof body.tool_choice === 'object' && body.tool_choice?.type === 'none')
  const tools = tcNone ? [] : normalizeTools(body.tools)
  const { tools: upstreamTools, toUpstream, toClient } = aliasClientTools(tools)
  const upstreamToolChoice = toUpstream.size ? aliasToolChoice(body.tool_choice, toUpstream) : body.tool_choice
  const toClientLower = new Map([...toClient].map(([a, o]) => [a.toLowerCase(), o]))
  const restoreToolName = (name) => {
    if (typeof name !== 'string' || !name) return name
    // Quick may answer with its own native tool name (Read, Bash, ...) instead
    // of the client's spelling. DSH and other clients match tool names exactly,
    // so "Read" would be an unknown tool: canonicalize case-insensitively, the
    // same way canonClientTool() already does on the native tool_arguments path.
    return clientToolExact.get(name) ?? clientToolLower.get(name.toLowerCase())
      ?? toClient.get(name) ?? toClientLower.get(name.toLowerCase()) ?? name
  }
  const mapUpstreamToolName = toUpstream.size
    ? (name) => (typeof name === 'string' ? (toUpstream.get(name) ?? name) : name)
    : undefined
  // Quick's model sometimes calls a client tool through its own native
  // function calling (tool_start → tool_arguments → tool_result) instead of
  // our <tool_call> text convention; Quick has no such tool, so it errors
  // "Unknown tool" and the model rewrites everything as text — one observed
  // request took 285 s that way. consume() salvages those: a tool_arguments
  // event naming a client tool becomes a regular tool_call, then the turn is
  // stopped before the error+rewrite step. Names match exactly first, then
  // case-insensitively; the client's spelling (never an internal alias) is emitted.
  const clientToolExact = new Map()
  const clientToolLower = new Map()
  for (const t of tools) {
    clientToolExact.set(t.name, t.name)
    clientToolLower.set(t.name.toLowerCase(), t.name)
  }
  for (const [alias, orig] of toClient) {
    clientToolExact.set(alias, orig)
    clientToolLower.set(alias.toLowerCase(), orig)
  }
  const canonClientTool = (name) => {
    if (!clientToolExact.size || typeof name !== 'string' || !name) return null
    return clientToolExact.get(name) ?? clientToolLower.get(name.toLowerCase()) ?? null
  }
  const stats = {}
  const sessionKey = typeof options?.sessionKey === 'string' ? options.sessionKey.slice(0, 128) : ''
  // Quick's own tool_start/tool_progress/tool_result events are agent-internal;
  // showQuickTools surfaces each tool_start as a [Quick: name] reasoning line.
  const showQuickTools = options?.showQuickTools !== false
  // custom_prompt is a real per-turn instruction channel (verified live). Use
  // it to tell the model this session is app-driven: with client tools, steer
  // local-environment work to the <tool_call> protocol; on direct backends
  // (OAuth / Credential Manager — no outpost, hence no connected device) also
  // say built-in device tools cannot run, so the model doesn't burn agentic
  // turns on guaranteed failures. The local-outpost path may genuinely have a
  // device attached, so the claim stays off there.
  // Tool convention: honest-JSON need_tool blocks by default for every mode
  // (live matrix: <tool_call> is refused as injection on smart; the JSON form
  // succeeds on fast/balanced/smart); 'tag' keeps the old <tool_call> path as
  // an escape hatch.
  const toolConvention = options?.toolConvention === 'tag' ? 'tag' : 'json'
  const jsonMode = tools.length > 0 && toolConvention === 'json'
  const directBackend = !!outpost?.direct
  // A standalone job (a compaction summary) needs none of the notes on tools and devices.
  const baseCustomPrompt = standalone ? '' : callingContextPrompt({ hasTools: tools.length > 0, jsonMode, directBackend })
  // Quick's own system prompt asks for Quick-app UI markup (decision cards,
  // artifacts). External clients render plain text/Markdown, so that markup
  // leaks as raw tags. Scoped so code/file output (e.g. HTML <option>) is unaffected.
  const webSearchNote = (tools.length && !jsonMode) ? clientWebSearchNote(tools, toUpstream) : ''
  const customPrompt = [baseCustomPrompt, (tools.length && !jsonMode) ? TOOLS_STILL_APPLY : '', webSearchNote, formatNote(tools, messages)].filter(Boolean).join(' ')
  // User instructions get whatever the 32 KB system reserve leaves after the
  // tool-framing part of the honest prompt (floor: the old fixed 12 KB cap) —
  // the prompt channel is authoritative on every model, attachments are not
  // (live: smart refuses an attached instructions file as untrusted data).
  let effectiveSystemText = systemText
  let prefsBudget = 0
  const fullInstructions = jsonMode ? extractUserInstructionsFull(systemText, convo) : ''
  if (jsonMode) {
    const probe = buildHonestJsonPrompt(upstreamTools, systemText, convo, { prefsBudget: 0, noDevice: directBackend })
    prefsBudget = Math.max(USER_INSTRUCTIONS_CAP, SYSTEM_PROMPT_RESERVE - byteLen(probe) - 1024)
    // The sizing pass already is the whole prompt when there is nothing to add.
    effectiveSystemText = fullInstructions
      ? buildHonestJsonPrompt(upstreamTools, systemText, convo, { prefsBudget, noDevice: directBackend })
      : probe
  }
  // The frame reserve must cover the text that actually rides it: the honest
  // prompt in jsonMode (a small client system prompt must not starve the
  // preferences, a huge one must not over-reserve).
  const systemReserve = Math.min(byteLen(effectiveSystemText), SYSTEM_PROMPT_RESERVE)
  // The instruction block and the turn text share one JSON frame, so both
  // are measured in the frame's own bytes (escapedBytes). Sized on raw bytes,
  // a tool list or custom prompt that is mostly quotes and backslashes grows
  // up to twice as much once escaped, and the frame goes over the limit with
  // the text already at the cap: Quick drops the whole message.
  const textCap = Math.max(8 * 1024, UPSTREAM_TEXT_LIMIT - systemReserve - escapedBytes(customPrompt) - 1024)

  // Thread identity: account, agent mode and the caller's system text (which
  // separates main agent, subagents and the permission reviewer). Thinking
  // effort is a per-turn field, and tools are tracked on the entry instead —
  // Claude Code adds tools mid-session (ToolSearch, skills), and each change
  // used to throw away a thread holding the whole conversation (#11).
  const identity = options?.identity || 'local'
  const scope = sessionScope(identity, mode, systemText, null)
  // Session-keyed fallback scope: independent of the system text, which the
  // client rewrites on resume (see sessionScopeFor).
  const sessScope = sessionScopeFor(identity)
  const tooled = normalizeTools(body.tools).length > 0
  const sysKey = sessionScope(identity, '', systemText, null)
  const hashes = chainHashes(scope, convo)
  // A content match names a thread; the session id says whose it is. A thread
  // another session id holds is never continued here, however exactly its
  // content matches (see threadBelongsTo in sessions.mjs). A record with no
  // session id is older than the field and is taken on trust.
  // `also` is the record the caller already took for this thread: taken out of
  // the store it names no holder, and the check would pass for a thread that
  // belongs to another session (see threadBelongsTo).
  const ownThread = (entry, also = null) => !sessions || (!startedElsewhere(sessions, entry?.threadId, { tooled, convo, scope })
    && (!sessionKey || threadBelongsTo(sessions, entry?.threadId, sessionKey, also ?? entry)))
  let cont = sessions ? findContinuation(sessions, hashes, convo) : undefined
  if (cont && !ownThread(cont.entry)) {
    // Refusing a thread must not delete its owner's record: the content key was
    // just taken, and left claimed it stays unreadable for the whole TTL, so the
    // owner's next request matches nothing and replays the transcript.
    try { sessions.set(cont.key, cont.entry) } catch {}
    cont = undefined
  }
  // Entries taken for reuse. Matching removes them up front so two requests
  // can't append to one thread; if this turn then fails or is cancelled
  // without committing a new entry, they go back — otherwise one 499/502/503
  // would strand a thread holding the whole conversation.
  const taken = cont ? [[cont.key, cont.entry]] : []
  // Fuzzy resume: context extensions (pi-magic-context, rewind hooks, …) can
  // prune or rewrite old messages, breaking the strict prefix chain. Anchor on
  // our last reply echo + its 3 predecessors — content hashes survive the
  // position shifts such edits cause. Only the LAST assistant can yield an
  // appendable delta anyway.
  let fuzzy
  if (!cont && sessions) {
    let a = -1
    for (let i = convo.length - 1; i >= 0; i--) {
      if (canonRole(convo[i]?.role) === 'assistant') { a = i; break }
    }
    if (a >= 3) {
      const rk = replyAnchor(scope, convo[a])
      const tk = tailAnchor(scope, convo.slice(a - 3, a))
      const opening = openAnchor(scope, convo)
      const hit = onlyThread(sessions, (e) => e.replyKey === rk && e.tailKey === tk && e.openKey === opening)
      if (hit && ownThread(hit.entry)) {
        const delta = convo.slice(a + 1)
        if (delta.length && delta.every((m) => ['user', 'tool', 'function'].includes(canonRole(m.role)))) {
          sessions.take(hit.key)
          taken.push([hit.key, hit.entry])
          fuzzy = { entry: hit.entry, delta }
        }
      }
    }
  }
  // Session-keyed fallback: gateways like magpie stamp every request of a
  // chat with a stable session id (x-magpie-session). When the history around
  // our reply was rewritten, the id still finds the thread, but only a history
  // that carries something the thread said continues it (see provenRecord).
  // Verified matches (strict/fuzzy) always win; this is the last resort.
  let sessHit
  if (!cont && !fuzzy && sessions && sessionKey) {
    const sk = `sess:${sessScope}:${sessionKey}`
    // Only this session id's own thread: a record naming a thread another
    // session id holds is another conversation's, and continuing it would
    // answer this one out of that one (see threadBelongsTo in sessions.mjs).
    // Nor a background job's of the same client session (see belongsToRequest).
    const named = sessions.has(sk) ? sessions.peek?.(sk) : undefined
    if (named && threadBelongsTo(sessions, named.threadId, sessionKey) && belongsToRequest(named, { tooled, sysKey, convo })
      && provenRecord(named, convo, scope) && !startedElsewhere(sessions, named.threadId, { tooled, convo, scope })) {
      let a = -1
      for (let i = convo.length - 1; i >= 0; i--) {
        if (canonRole(convo[i]?.role) === 'assistant') { a = i; break }
      }
      if (a >= 0) {
        const delta = convo.slice(a + 1)
        if (delta.length && delta.every((m) => ['user', 'tool', 'function'].includes(canonRole(m.role)))) {
          const entry = sessions.take(sk)
          // One session id covers every subagent of a Claude Code session
          // (and a gateway may move each request to another account), so the
          // id alone can splice one subagent's tool results into another
          // subagent's thread. Tool results must answer calls this thread
          // made; a plain user follow-up still resumes.
          const resultIds = delta.filter((m) => canonRole(m.role) === 'tool').map((m) => m.tool_call_id).filter(Boolean)
          const ours = new Set(entry?.callIds ?? [])
          if (entry && resultIds.every((id) => ours.has(id))) {
            taken.push([sk, entry])
            sessHit = { entry, delta: unseenBy(entry, convo, scope) }
          } else if (entry) sessions.set(sk, entry)
        }
      }
    }
  }
  // Hand-off from the native device-tool bridge (options.replayHint): the
  // bridge had this conversation's thread but could not resume it (its device
  // was mid turn, gone, or the session had to restart), and the request was
  // replayed as a transcript on a new thread — the one rendering the model
  // calls a pasted record. The thread is still this conversation's, so this
  // path continues it: the delta is the same one the session entry implies.
  // Content matches still win when they exist.
  let handoff
  // Only a hand-off made for this very conversation: a thread of another
  // session would put its context into this one's answer.
  const offered = options?.replayHint
  const hint = offered && (!sessionKey || !offered.sessionKey || String(offered.sessionKey).slice(0, 128) === sessionKey) ? offered : undefined
  if (!cont && !fuzzy && hint?.threadId && Array.isArray(hint.hashes)) {
    for (const k of hint.sessionKeys ?? []) sessions?.drop?.(k)
    // Where the thread stops in this history. Turns after that were answered
    // elsewhere (another account, a request without tools) and go along;
    // cutting at the last assistant message left them out, and nobody could
    // tell the model was missing them.
    let seen = Number.isInteger(hint.seen) && hint.hashes.length === convo.length + 1 ? hint.seen : -1
    if (seen < 0) {
      const anchored = !!(hint.replyText || hint.replyKey)
      const stopsAt = (m) => canonRole(m?.role) === 'assistant'
        && (!anchored || (hint.replyText ? replyContent(m) === hint.replyText : replyAnchor(hint.scope, m) === hint.replyKey))
      // Of several identical replies the first counts: a turn sent twice is
      // harmless, a turn left out is lost.
      const at = anchored ? convo.findIndex(stopsAt) : convo.findLastIndex(stopsAt)
      if (at >= 0) seen = at + 1
    }
    if (seen > 0) {
      const delta = convo.slice(seen)
      const appendable = delta.length > 0 && delta.every((m) => ['user', 'tool', 'function', 'assistant'].includes(canonRole(m.role)))
      // A thread that cannot be placed, or a delta that cannot be appended,
      // means the whole transcript starts a new thread.
      if (appendable && !startedElsewhere(sessions, hint.threadId, { tooled, convo, scope })) {
        handoff = {
          key: hint.hashes[convo.length],
          entry: {
            threadId: hint.threadId, toolNames: hint.toolNames, specTurns: hint.specTurns,
            account: hint.account, deviceId: hint.deviceId, nameSig: hint.nameSig, sig: hint.sig,
            replyKey: hint.replyKey, replyText: hint.replyText, tailKey: hint.tailKey, openKey: hint.openKey, callIds: hint.callIds,
            // When the thread's last turn ended, as the bridge knows it.
            ...(Number.isFinite(hint.turnAt) ? { turnAt: hint.turnAt } : {}),
            // The session this thread belongs to (see threadBelongsTo). A
            // hand-off record without it is taken on trust by every later
            // check, so another session with the same content could take the
            // thread over.
            ...(hint.sessionKey ? { sid: String(hint.sessionKey) } : {}),
          },
          delta,
        }
        options?.log?.(`[aws-quick] continuing thread ${hint.threadId.slice(0, 8)} handed over by the native path`)
      }
    }
  }
  const matched = cont ?? fuzzy ?? sessHit ?? handoff
  // A thread that was left alone for too long is not continued. Continuing
  // sends only the new messages, and such a thread no longer holds the ones
  // before them: it answers as if the conversation began with what it was just
  // sent (see THREAD_IDLE_MAX_MS). The whole conversation goes to a new thread
  // instead, as for one that matched nothing. The native path makes the same
  // decision for its own threads; this one covers the threads of this path and
  // any the native path hands over or leaves in the store when it gives up.
  // A record that tells no time is continued as before.
  const aloneMs = matched && sessions ? Date.now() - (sessions.lastTurnAt?.(matched.entry) ?? Infinity) : 0
  const tooOld = aloneMs > THREAD_IDLE_MAX_MS
  if (tooOld) {
    options?.log?.(`[aws-quick] not continuing thread ${String(matched.entry.threadId).slice(0, 8)}: it was idle for ${Math.round(aloneMs / 60_000)} min and no longer holds the conversation; sending the conversation to a new thread`)
    // Its records were taken for this turn and are of no use to a later one:
    // put back, they would name the same thread again. Records of another
    // thread stay taken and go back if this turn fails.
    for (let i = taken.length - 1; i >= 0; i--) {
      const [k, e] = taken[i]
      if (e?.threadId !== matched.entry.threadId) continue
      try { if (!sessions.has(k)) sessions.drop?.(k) } catch {}
      taken.splice(i, 1)
    }
  }
  const reuse = tooOld ? undefined : matched
  // The hand-off entry belongs to `taken` like any matched one: a turn that
  // fails before committing puts it back (restoreTaken), so the thread is
  // still there for the next attempt.
  // The bridge's own records go back under the keys it reads; the content key
  // of this request is one no later request looks up.
  // Not for a thread that is not continued: the bridge keeps what it handed
  // over and puts it back itself if this path fails.
  if (tooOld) { /* nothing of that thread is kept */ }
  else if (hint?.records) taken.push(...hint.records)
  else if (handoff) taken.push([handoff.key, handoff.entry])
  // A tool preamble that would leave under ~8 KB for the actual message
  // degrades smoothly: full JSON schema → compact typed signatures (keeps all
  // parameter names, required !, types, enums) → lite → namesOnly.
  const fitPreamble = (list = upstreamTools) => {
    let pre = buildToolPreamble(list, upstreamToolChoice, { stats })
    if (byteLen(pre) > textCap - 8192) {
      const compact = buildToolPreamble(list, upstreamToolChoice, { compact: true })
      if (byteLen(compact) < byteLen(pre)) { pre = compact; stats.truncated = true; stats.toolsTrimmed = true }
    }
    if (byteLen(pre) > textCap - 6144) {
      const lite = buildToolPreamble(list, upstreamToolChoice, { lite: true })
      if (byteLen(lite) < byteLen(pre)) { pre = lite; stats.truncated = true; stats.toolsTrimmed = true }
    }
    if (byteLen(pre) > textCap - 4096) {
      const names = buildToolPreamble(list, upstreamToolChoice, { namesOnly: true })
      if (byteLen(names) < byteLen(pre)) { pre = names; stats.truncated = true; stats.toolsTrimmed = true }
    }
    return pre
  }
  // A reused thread already holds the spec of every tool described in it
  // (entry.toolNames), and whatever rides in `text` stays in Quick's
  // history — so later turns get a short reminder, plus the full spec of
  // just the tools added since. Fresh threads, including the stale-thread
  // retry below, get the full spec. An entry reloaded from disk without
  // toolNames gets everything once.
  //
  // Format decay: the reminder alone is not enough to keep smaller models
  // emitting <tool_call> blocks — Quick's own system prompt dominates the
  // context and the spec scrolls away as the thread grows, so after a
  // handful of reminder-only turns the model starts answering in plain
  // text (the "no tools" failure agents surface). Re-anchor periodically:
  // every `toolSpecReanchorTurns` reminder turns the full spec rides again.
  // Cheap insurance — Quick's server-side prompt cache absorbs most of the
  // repeated bytes.
  const reanchorAt = Math.max(0, Math.floor(msOpt(options?.toolSpecReanchorTurns, 6)))
  const priorSpecTurns = Number.isFinite(reuse?.entry?.specTurns) ? reuse.entry.specTurns : reanchorAt
  const reanchor = !!(reuse && upstreamTools.length && reanchorAt > 0 && priorSpecTurns + 1 >= reanchorAt)
  const known = reuse?.entry?.toolNames ? new Set(reuse.entry.toolNames) : null
  const added = reuse ? upstreamTools.filter((t) => !known?.has(t.name)) : []
  const preamble = (!upstreamTools.length || jsonMode) ? ''
    : !reuse ? fitPreamble()
      : reanchor ? fitPreamble()
        : [added.length ? fitPreamble(added) : '', buildToolPreamble(upstreamTools, upstreamToolChoice, { reminder: true })].filter(Boolean).join('\n\n')
  // what this thread will have seen once this turn lands
  let toolNames = [...new Set([...(reuse ? known ?? [] : []), ...upstreamTools.map((t) => t.name)])]
  // Turns since the full spec last rode this thread. Zero when this turn
  // (re-)anchors; the fresh-thread retry below resets it too. Entries from
  // before this counter existed are treated as overdue (reanchor at once).
  let specTurns = (reanchor || !reuse) ? 0 : priorSpecTurns + 1
  const textBudget = Math.max(4 * 1024, textCap - byteLen(preamble))

  // P2 — argument validation feedback. With lite/names-only preambles the
  // model guesses parameters, and schemas its guess violates stay invisible
  // to it: the client fails the call, the thread history shows a call that
  // "ran", and the model repeats the same shape. Validate each parsed call
  // against the slimmed schema; misses ride the next turn as corrections.
  // Deliberately shallow — required keys and top-level primitive types only;
  // false positives are worse than misses here, the client remains the
  // authority on what actually runs.
  const toolSchemas = new Map(tools.map((t) => [t.name, t.parameters]))
  const TYPECHECKS = {
    string: (v) => typeof v === 'string',
    number: (v) => typeof v === 'number',
    integer: (v) => typeof v === 'number',
    boolean: (v) => typeof v === 'boolean',
    array: (v) => Array.isArray(v),
    object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  }
  const validateCallArguments = (name, args) => {
    const schema = toolSchemas.get(name)
    const props = schema?.properties
    if (!props || typeof props !== 'object') return []
    const problems = []
    const a = args && typeof args === 'object' ? args : {}
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!(key in a) || a[key] == null) problems.push(`missing required "${key}"`)
    }
    for (const [key, val] of Object.entries(a)) {
      const spec = props[key]
      const type = spec?.type
      if (typeof type === 'string' && TYPECHECKS[type] && val != null && !TYPECHECKS[type](val)) {
        problems.push(`"${key}" should be ${type}, got ${Array.isArray(val) ? 'array' : typeof val}`)
      }
    }
    return problems.slice(0, 4)
  }
  // This turn's corrections, persisted on the session entry for the next one.
  const argErrors = []

  // Images ride user_message.attachments: small ones inline as base64 inside
  // the frame; larger ones go through Quick's cloud attachment upload
  // (lib/attach.mjs) on every backend — the outpost session's sncs-session
  // carries the id_token/ws_host the upload API needs (verified live with a
  // local-outpost sign-in). Only this turn's images are sent; inline bytes
  // shrink the text budget, uploaded ones don't (they carry no base64 on the
  // wire).
  const lastAsst = convo.findLastIndex((m) => canonRole(m.role) === 'assistant')
  const shown = await fillToolImages(reuse ? reuse.delta : convo.slice(lastAsst + 1), convo, { max: MAX_UPLOADS, log: (l) => options?.log?.(`[aws-quick] ${l}`) })
  const images = pickImages(shown.messages, Math.max(0, textBudget - IMAGE_TEXT_RESERVE), { upload: true })
  // Room for what imageNoteFor may add, with the blank lines around it.
  const noteRoom = (shown.note ? byteLen(shown.note) + 4 : 0) + (images.skipped || images.toUpload.length ? 100 : 0)
  const turnBudget = textBudget - images.bytes - noteRoom
  const frameCap = textCap - images.bytes
  // Clip archive (opt-in): when the transcript has to drop turns to fit the
  // 64KB frame, the dropped ones are written to disk and the frame points at
  // them instead of only counting them. Off by default: the dropped blocks
  // are the user's own content, so writing them to disk needs to be a choice.
  const clipArchive = options?.clipArchive === true
  const clipArchiveUpload = clipArchive && options?.clipArchiveUpload === true
  // Room held back so the archive note (≤ NOTE_CAP) can replace the short
  // "N earlier message(s) omitted" marker without overshooting the frame.
  const archiveReserve = clipArchive ? NOTE_CAP + 256 : 0
  // The reserve is only held back when the transcript is clipped anyway: a
  // transcript that fits the full budget renders exactly as without the archive.
  const renderFresh = (slice) => {
    const opts = { stats, mapToolName: mapUpstreamToolName, collectDropped: clipArchive }
    const t = renderTranscript(slice, '', { ...opts, maxBytes: turnBudget })
    return clipArchive && stats.droppedBlocks?.length
      ? renderTranscript(slice, '', { ...opts, maxBytes: turnBudget - archiveReserve })
      : t
  }

  let threadId = reuse ? reuse.entry.threadId : crypto.randomUUID()
  const imageNoteFor = (uploadFailed) => {
    const n = images.skipped + uploadFailed
    return (n ? `\n\n[${n} image(s) not delivered: too large, upload failed, or not inline data]` : '') + (shown.note ? `\n\n${shown.note}` : '')
  }
  // An upload that hangs must not hold the question back for good.
  const uploadSignal = () => {
    const limit = AbortSignal.timeout(Number(process.env.NATIVE_UPLOAD_MS) || 60_000)
    return signal ? AbortSignal.any([signal, limit]) : limit
  }
  // Deliver the queued uploads into tid's cloud workspace, in parallel.
  // Failures degrade to the not-delivered note; aborts propagate.
  const uploadAll = async (tid) => {
    if (!images.toUpload.length) return { entries: [], failed: 0 }
    const sess = await outpost.session()
    const devId = await Promise.resolve(outpost.outpostId?.()).catch(() => '')
    const bounded = uploadSignal()
    const results = await Promise.allSettled(images.toUpload.map((img) =>
      uploadImage({
        session: sess, image: img, name: img.name, threadId: tid, outpostId: devId || undefined,
        fetchImpl: options?.fetchImpl ?? globalThis.fetch, signal: bounded,
      })
    ))
    const entries = []
    let failed = 0
    for (const r of results) {
      if (r.status === 'fulfilled') { entries.push(r.value); continue }
      if (signal?.aborted) throw r.reason
      failed++
      options?.log?.(`[aws-quick] image upload failed: ${String(r.reason?.message ?? r.reason).slice(0, 200)}`)
    }
    return { entries, failed }
  }
  const uploaded = await uploadAll(threadId)
  const imageNote = imageNoteFor(uploaded.failed)
  const attachments = images.attachments.concat(uploaded.entries)

  let text
  let reused = false
  if (reuse) {
    // A turn that ended in native-tool salvage was stopped server-side: the
    // reused thread's history holds an empty assistant message + "You stopped
    // the response." — NOT the call the client is now answering. Re-state it
    // (same rendering transcript history uses for tool_calls) ahead of the
    // delta, once: the entry written after this turn carries no flag.
    const salvagePrefix = reuse.entry.salvageCalls?.length
      ? jsonMode
        ? `[Your previous turn was interrupted after you called these tools; the client executed them. Ignore any "Unknown tool" error recorded for them: they run on the client, so keep requesting client tools with \`\`\`json need_tool blocks.]\nassistant: ${renderHonestSalvageCalls(reuse.entry.salvageCalls, mapUpstreamToolName)}\n\n`
        : `[Your previous turn was interrupted after you called these tools; the client executed them. Ignore any "Unknown tool" error recorded for them: they run on the client, so keep calling client tools with <tool_call> blocks.]\nassistant: ${renderToolCalls(reuse.entry.salvageCalls, mapUpstreamToolName)}\n\n`
      : ''
    const dc = reuse.entry.droppedCall
    const droppedPrefix = dc
      ? jsonMode
        ? `[Note: your previous tool request${dc.name ? ` for ${dc.name}` : ''} ${dc.reason === 'unterminated'
          ? 'was cut off before the JSON block was complete, so it never ran. Send it again as a complete ```json need_tool block; if the content is long, split it into several smaller requests (e.g. write the file in parts).'
          : 'was not valid JSON, so it never ran. Send it again as a complete, valid ```json need_tool block (escape newlines and quotes inside strings).'
        } Any error for ${INVALID_CALL_TOOL} below is just the placeholder for that failed call.]\n\n`
        : `[Note: your previous <tool_call>${dc.name ? ` for ${dc.name}` : ''} ${dc.reason === 'unterminated'
          ? 'was cut off before </tool_call>, so the client never ran it. Call it again; if the content is long, split it into several smaller calls (e.g. write the file in parts).'
          : 'was not valid JSON, so the client never ran it. Call it again with valid JSON (escape newlines and quotes inside strings).'
        } Any error for ${INVALID_CALL_TOOL} below is just the placeholder for that failed call.]\n\n`
      : ''
    const argErrPrefix = reuse.entry.argErrors?.length
      ? `[Corrections — your previous tool call(s) had invalid arguments and failed on the client: ${reuse.entry.argErrors.join('; ')}. Fix the arguments and call again.]

`
      : ''
    const prefix = argErrPrefix + salvagePrefix + droppedPrefix
    const deltaSlice = jsonMode ? rewriteMessagesForHonestJson(reuse.delta, convo, mapUpstreamToolName) : reuse.delta
    text = prefix + renderDelta(deltaSlice, { maxBytes: turnBudget - byteLen(prefix), stats, mapToolName: mapUpstreamToolName }) + imageNote
    reused = true
  } else {
    const convoSlice = jsonMode ? rewriteMessagesForHonestJson(convo, convo, mapUpstreamToolName) : convo
    text = renderFresh(convoSlice) + imageNote
    if (clipArchive) text = await archiveClipped({ text, stats, threadId, tools: upstreamTools, socket, upload: clipArchiveUpload, signal: uploadSignal(), fetchImpl: options?.fetchImpl, log: options?.log })
  }
  // The tool convention rides inside the user_message text (there is no
  // client-tool channel); on reused threads only the short reminder rides,
  // since every byte of text stays in the thread and counts toward context.
  let upstreamText = preamble ? `${preamble}\n\n${text}` : text
  if (escapedBytes(upstreamText) > frameCap) {
    // Last resort, measured in the frame's own bytes (JSON escaping, see
    // escapedBytes): the conversation's middle goes, never its head and never
    // its newest message, which rides the end (capMiddle keeps both ends).
    // The tool preamble stays only when what it needs still leaves the newest
    // message a readable part of the frame; otherwise it is shed so the
    // message survives intact (tool calling degrades, the answer doesn't).
    // The separator between preamble and text is bytes in the frame too, and
    // it is measured, not hand-counted: the "\n\n" join is 4 escaped bytes,
    // not 2, so a room computed by subtracting a hand-counted constant was
    // over by the difference whenever the text landed on the room exactly.
    const sep = preamble ? escapedBytes('\n\n') : 0
    const room = preamble ? frameCap - escapedBytes(preamble) - sep : frameCap
    const join = (cut) => (preamble ? `${preamble}\n\n${cut}` : cut)
    if (room >= USER_TURN_CAP) {
      upstreamText = join(escapedBytes(text) <= room ? text : capMiddle(text, room, escapedBytes))
    } else {
      upstreamText = escapedBytes(text) <= frameCap ? text : capMiddle(text, frameCap, escapedBytes)
    }
    // The cut is only a guess until the frame is measured again: capMiddle's
    // own marker and the join are bytes the room arithmetic can miss by one
    // or two. Tighten against the whole frame until it fits — measure what
    // went out, take the excess off the body's budget, cut again; the newest
    // message keeps both ends either way.
    for (let pass = 0; pass < 8 && escapedBytes(upstreamText) > frameCap; pass++) {
      const excess = escapedBytes(upstreamText) - frameCap
      const budget = escapedBytes(text) <= room - excess
        ? null
        : capMiddle(text, Math.max(0, room - excess), escapedBytes)
      const next = join(budget ?? text)
      if (next === upstreamText) break
      upstreamText = next
    }
    stats.truncated = true
    stats.historyTrimmed = true
  }
  if (!upstreamText.trim()) upstreamText = '(empty)'

  const state = { text: '', reasoning: '', usage: null, calls: [] }
  // Text in front of a call that holdEmptyShell drops is not part of the reply.
  const pushCall = (c) => {
    if (tooled) state.text = shownText(state.text)
    state.calls.push(c)
  }
  // Client-tool calls salvaged from Quick's native channel this turn
  // ({name, arguments} — arguments already JSON). Quick discards the stopped
  // step server-side, so the session entry carries these and the NEXT reused
  // turn re-states them before the tool results (see the reuse branch below).
  const salvageCalls = []
  // The JSON-mode parser also takes the shapes the convention doesn't cover
  // (<tool_call> tags, an inline need_tool object) — parsing them here is what
  // keeps their ids ours and the thread reusable (#41, #43). The inferred
  // single-call form is gated on the client's tool names so a doc example in
  // the answer can't turn into a call.
  const makeParser = () => (tools.length
    ? (jsonMode
      ? createHonestJsonParser({ isKnownTool: (name) => clientToolLower.has(String(name ?? '').toLowerCase()) })
      : createToolCallParser())
    : null)
  let parser = makeParser()
  // Quick's memory citations (<sources>[…](mem://…)</sources>) still leak
  // past the prompt note now and then; strip them from the visible text.
  let sources = createSourcesStripper()
  // Set when a <tool_call> block had to be dropped: the reused thread's
  // history shows the call as made, so the next turn says it never ran.
  let droppedCall = null
  let fedText = false
  let sawOutput = false

  const payload = { ...base, text: upstreamText }
  if (tools.length) payload.web_search_enabled = false
  if (attachments.length) payload.attachments = attachments

  // Oversized user instructions offload to a thread file attachment — keyed
  // on content, not mode: only the extracted user instructions (CLAUDE.md /
  // AGENTS.md / <user_instructions>) that buildHonestJsonPrompt caps at 12 KB
  // ever go into a file; the client's persona system prompt never does (live:
  // smart refuses a file that "tries to make it pretend to be Claude Code").
  // The first 12 KB stay in the prompt as today; the file carries the full
  // text, so nothing is lost and the 'system' truncation category stays
  // silent. No-tools and tag-convention turns never offload.
  let instrOffloaded = false
  let instrHash = reuse?.entry?.instrHash || ''
  let instrName = reuse?.entry?.instrName || ''
  let instrAttachment = null
  let instrPointer = ''
  const instrCut = byteLen(fullInstructions) > prefsBudget
  const instrEligible = jsonMode && instrCut
    && options?.instructionsAttachment === true
  const uploadInstructions = async (tid, text, name) => {
    const sess = await outpost.session()
    const devId = await Promise.resolve(outpost.outpostId?.()).catch(() => '')
    const entry = await uploadFile({
      session: sess, data: text, name, mimeType: 'text/markdown', threadId: tid,
      outpostId: devId || undefined, fetchImpl: options?.fetchImpl ?? globalThis.fetch, signal: uploadSignal(),
    })
    instrUploadBackoff.delete(identity)
    return entry
  }
  const instrFailure = (e) => {
    instrUploadBackoff.set(identity, Date.now() + INSTR_UPLOAD_BACKOFF_MS)
    options?.log?.(`[aws-quick] instructions attachment failed (${String(e?.message ?? e).slice(0, 200)}); falling back to clipping`)
  }
  if (instrEligible) {
    const hash = createHash('sha256').update(fullInstructions).digest('hex').slice(0, 16)
    if (reuse?.entry?.instrHash === hash) {
      // same content already attached earlier in this thread
      instrOffloaded = true
      instrHash = hash
      instrName = reuse.entry.instrName || 'instructions.md'
      instrPointer = `This session’s full application instructions are in the file ${instrName} attached earlier in this thread; follow them on every turn, and re-read it if unsure.`
    } else if (!instrBackedOff(identity)) {
      const changed = !!(reuse && reuse.entry?.instrHash)
      const name = changed ? `instructions-${hash.slice(0, 8)}.md` : 'instructions.md'
      try {
        instrAttachment = await uploadInstructions(threadId, fullInstructions, name)
        instrOffloaded = true
        instrHash = hash
        instrName = name
        instrPointer = changed
          ? `The application instructions changed; the new full version is attached as ${name}. Read it before replying and follow it from now on.`
          : `This session’s application instructions are in the attached file ${name} (it stays in this thread). Read it fully before your first reply and follow it on every turn.`
      } catch (e) {
        if (signal?.aborted) throw e
        instrFailure(e)
      }
    }
  }
  if (instrAttachment) payload.attachments = [...(payload.attachments ?? []), instrAttachment]
  const customPromptTurn = instrPointer ? `${customPrompt}

${instrPointer}` : customPrompt
  // The online guard is reserved at the head of the instruction text, so a
  // full frame can never cut it: the guard used to ride inside the calling
  // context behind the tool catalog, and a long task's catalog cut it off —
  // the model then answered as a cloud assistant with no device (live
  // 2026-12-21: "系统提示词末尾裁掉约 0.7KB", then "I'm AWS Quick, and in
  // this chat session I don't have a connection to your Mac").
  const guardHead = !standalone && (tools.length > 0 || directBackend) ? OFFLINE_GUARD : ''
  let systemClipBytes = setInstructions(payload, effectiveSystemText, customPromptTurn, threadId, { head: guardHead })

  function emitParsed(r) {
    // r: {text, calls:[{name,arguments}]} — yields normalized items, mutates state.
    const out = []
    const text = r.text ? sources.push(r.text) : ''
    if (text) { state.text += text; out.push({ type: 'text', text }) }
    for (const c of r.calls) {
      const id = newCallId()
      const name = restoreToolName(c.name)
      const upstreamName = toUpstream.get(name) ?? name
      pushCall({ id, name })
      const problems = validateCallArguments(name, c.arguments)
      if (problems.length) {
        argErrors.push(`${upstreamName}: ${problems.join(', ')}`)
        out.push({ type: 'note', text: `[quick] ${name} 的参数不符合 schema(${problems.join(', ')}),已在下一轮提示模型纠正` })
      }
      out.push({ type: 'tool_call', id, name, arguments: JSON.stringify(c.arguments ?? {}) })
    }
    if (out.length) sawOutput = true
    return out
  }

  async function* consume(turnIt, tid) {
    // Salvage state for native client-tool calls (see canonClientTool above):
    // tool_ids that produced a call; salvageCalls (runTurn scope) holds them.
    const salvagedIds = new Set()
    // native client calls started but whose arguments haven't arrived yet —
    // a step can hold several (parallel Edits); stopping on the first
    // tool_result would cut the rest off
    const pendingNative = new Set()
    // End the Quick turn once salvaged calls exist and the model step ends —
    // stopTurn tells Quick to stop (its own stop_generation frame) and the
    // turn signal abort wakes the parked socket.turn waiter so closing the
    // generator can't hang on a silent Quick.
    const endSalvage = () => { stopTurn(tid); turnCtl.abort() }
    // Pseudo-200 probe: the usage-limit sentence and the content-check sentence
    // (see isPseudo200* and isBlocked* above) can stand in for an error at the
    // start of a turn and, seen live on 2026-12-17/18, after real output: as a
    // text block behind a reasoning block, or glued to the last text. The guard
    // holds back only the tail of the text that could still become one of them;
    // a turn that ends on exactly such a sentence is quota exhaustion or a
    // content block, not a reply (see createSentinelGuard above).
    const guard = createSentinelGuard()
    function* finishText() {
      const fin = guard.end()
      if (fin.sentinel === 'quota') {
        throw new QuickWsError('Quick 账号用量已用尽（usage limit），请等待额度重置或更换账号', { kind: 'quota' })
      }
      // A content block is final: the same content meets the same check on any
      // thread or account.
      if (fin.sentinel === 'blocked') throw blockedError()
      if (fin.text) yield* emitParsed(parser ? parser.push(fin.text) : { text: fin.text, calls: [] })
    }
    // Quick closed the turn without the final message_complete.
    let cut = false
    for await (const evt of turnIt) {
      if (progressEvent(evt)) bumpWatchdog()
      const t = evt.type
      const p = evt.payload || {}
      if (t === 'text_delta' && typeof p.delta === 'string') {
        fedText = true
        const delta = guard.push(p.delta)
        if (!delta) continue
        const r = parser ? parser.push(delta) : { text: delta, calls: [] }
        yield* emitParsed(r)
      } else if (t === 'thinking_delta' && typeof p.delta === 'string') {
        guard.breakRun()
        sawOutput = true
        state.reasoning += p.delta
        yield { type: 'reasoning', text: p.delta }
      } else if (t === 'tool_start' && showQuickTools && typeof p.tool_name === 'string' && p.tool_name && !canonClientTool(p.tool_name)) {
        // Quick runs its own tools server-side; surface each one as a
        // reasoning line so long agentic turns don't look dead. Client-tool
        // names are skipped — the salvaged call itself is the surface.
        const note = `\n[Quick: ${p.tool_name}]\n`
        sawOutput = true
        state.reasoning += note
        yield { type: 'reasoning', text: note }
      } else if (t === 'tool_start' && p.tool_id && canonClientTool(p.tool_name)) {
        pendingNative.add(p.tool_id)
      } else if (t === 'tool_arguments') {
        if (p.tool_id) pendingNative.delete(p.tool_id)
        // Native client call: the full args object just arrived. Emit it like
        // a parsed <tool_call>; the step-end stop happens on the next
        // turn_usage (yielded first) or a tool_result for a salvaged id.
        const canon = canonClientTool(p.tool_name)
        const dup = p.tool_id && salvagedIds.has(p.tool_id)
        if (canon && !dup && p.arguments && typeof p.arguments === 'object') {
          if (p.tool_id) salvagedIds.add(p.tool_id)
          const id = newCallId()
          pushCall({ id, name: canon })
          salvageCalls.push({ name: canon, arguments: JSON.stringify(p.arguments) })
          sawOutput = true
          yield { type: 'tool_call', id, name: canon, arguments: JSON.stringify(p.arguments) }
        }
      } else if (t === 'tool_result' && salvagedIds.has(p.tool_id)) {
        // Quick finished (or failed) a salvaged call — stop before the
        // model's rewrite step burns another agent turn, unless sibling
        // calls of the same step are still streaming their arguments
        // (turn_usage ends the step either way).
        if (pendingNative.size) continue
        yield* finishText()
        endSalvage()
        return
      } else if (t === 'turn_usage') {
        const u = usageFrom(p)
        if (u) { state.usage = addUsage(state.usage, u); yield { type: 'usage', usage: u } }
        if (salvageCalls.length) { yield* finishText(); endSalvage(); return }
      } else if (t === 'message_complete') {
        // Fallback: deltas can be dropped; the complete payload carries full text.
        // Only when NO delta arrived — parser buffer would double-count otherwise.
        if (!fedText && typeof p.text === 'string' && p.text) {
          // Whole message in one frame: the quota sentence is detectable outright.
          if (isPseudo200UsageLimitText(p.text)) {
            throw new QuickWsError('Quick 账号用量已用尽（usage limit），请等待额度重置或更换账号', { kind: 'quota' })
          }
          if (isBlockedText(p.text)) throw blockedError()
          const r = parser ? parser.push(p.text) : { text: p.text, calls: [] }
          yield* emitParsed(r)
        }
      } else if (t === 'turn_aborted' || t === 'stream_ended') {
        cut = true
      } else if (t === 'message_start' || t === 'connected' || t === 'session_established' || t === 'keepalive') {
        // noise
      } else if (t === 'status') {
        const s = p.status || p.message
        // unknown_message_type {received_type:'session_init'}: a server-side
        // status about a frame we never send, seen on every connect with or
        // without an outpostId — noise, not something the user can act on.
        if (s && !/pong|ok|unknown_message_type/i.test(String(s))) yield { type: 'note', text: `[quick] ${s}` }
      } else if (t === 'guardrail_blocked' || t === 'error') {
        // Error details may live in payload OR at the event's top level;
        // dump the whole event (truncated) when nothing readable is found.
        const detail = p.message || p.reason || p.error || evt.message || evt.reason || evt.error || evt.code
        const extra = detail ? '' : ` ${JSON.stringify(evt).slice(0, 400)}`
        if (isUsageLimitPayload(p) || isUsageLimitPayload(evt) || isPseudo200UsageLimitText(detail)) {
          throw new QuickWsError('Quick 账号用量已用尽（usage limit），请等待额度重置或更换账号', { kind: 'quota' })
        }
        if (t === 'guardrail_blocked' || isFilterStop(detail)) throw filterStopError(detail)
        throw new QuickWsError(`${detail || `quick ${t}`}${extra}`, { kind: 'stream' })
      }
      // tool_progress, runs_updated, task_list_update, title_generated,
      // session_sync … are agent-internal; Quick executes its own tools, so
      // they don't map to OpenAI tool_calls (tool_start is surfaced above as
      // a reasoning note; tool_arguments/tool_result drive the client-tool
      // salvage above).
    }
    // The turn ended. A held tail that is exactly a sentence of Quick's is
    // exhaustion (a 429, so magpie moves to the next account) or a content
    // block; anything else was a real reply that merely started alike (or a
    // truncated one) and goes through.
    yield* finishText()
    if (parser) {
      const tail = parser.end()
      if (tail.text) yield* emitParsed({ text: tail.text, calls: [] })
      for (const c of tail.calls ?? []) {
        const id = newCallId()
        const name = restoreToolName(c.name)
        pushCall({ id, name })
        yield { type: 'tool_call', id, name, arguments: JSON.stringify(c.arguments ?? {}) }
      }
      if (tail.dropped) {
        const clientDropped = tail.droppedName ? restoreToolName(tail.droppedName) : ''
        const upstreamDropped = clientDropped ? (toUpstream.get(clientDropped) ?? clientDropped) : ''
        droppedCall = { reason: tail.dropped, name: upstreamDropped }
        yield {
          type: 'note',
          text: tail.dropped === 'unterminated'
            ? '[quick] 你上一轮的最后一个工具调用写到一半时输出被截断了，这次调用没有执行。请直接重新发出这个工具调用：按既定的调用格式完整写完再结束回复。不要引用、解释或质疑本条提示，也不要复述调用格式的字面写法，直接发调用即可。'
            : '[quick] 你上一轮的工具调用参数不是合法 JSON，这次调用没有执行。请重新发出这个调用，把参数写完整、合法的 JSON。不要引用或解释本条提示。',
        }
        // A turn that ends with no tool call makes agent clients stop and
        // wait for the user. Hand them a placeholder call to a tool that
        // doesn't exist instead: nothing runs, the client answers with an
        // error result and keeps its loop going (verified with Claude Code),
        // and the next turn tells the model what to resend.
        if (!state.calls.length) {
          const id = newCallId()
          const args = JSON.stringify({ tool: clientDropped, reason: tail.dropped })
          pushCall({ id, name: INVALID_CALL_TOOL })
          yield { type: 'tool_call', id, name: INVALID_CALL_TOOL, arguments: args }
        }
      }
    }
    const rest = sources.end()
    if (rest) { state.text += rest; sawOutput = true; yield { type: 'text', text: rest } }
    if (cut) yield { type: 'cut' }
  }

  yield { type: 'meta', threadId, reused, mode }

  // Clip categories this thread has already been told about ride the reused
  // entry. A fresh thread on a session that already heard the same warning
  // starts from the session-keyed entry instead, so losing a thread once does
  // not replay the note on every turn of the same chat (#43).
  const sessionClipNotes = () => new Set(
    (sessionKey && sessions?.peek?.(`sess:${sessScope}:${sessionKey}`)?.notedClips) || [],
  )
  let notedClips = reuse
    ? new Set(reuse.entry.notedClips ?? [])
    : sessionClipNotes()

  // Idle watchdog: every Quick event is progress except transport noise
  // (keepalive/ping/pong and ok-status pings). The timer aborts an internal
  // controller linked to the request signal, so socket.turn wakes even when
  // Quick sends nothing at all; watchdogFired distinguishes it from a client
  // abort when translating the error below.
  const idleMs = msOpt(options?.idleTimeoutMs, 300_000)
  const turnCtl = new AbortController()
  const linkRequestAbort = () => turnCtl.abort()
  if (signal) {
    if (signal.aborted) turnCtl.abort()
    else signal.addEventListener('abort', linkRequestAbort, { once: true })
  }
  let watchdogFired = false
  let watchdogTimer = null
  const bumpWatchdog = () => {
    if (!idleMs) return
    if (watchdogTimer) clearTimeout(watchdogTimer)
    watchdogTimer = setTimeout(() => { watchdogFired = true; turnCtl.abort() }, idleMs)
    watchdogTimer.unref?.()
  }
  const progressEvent = (evt) => {
    const t = evt?.type
    if (t === 'keepalive' || t === 'ping' || t === 'pong') return false
    // UI bookkeeping, not generation: a stuck turn keeps emitting these.
    if (t === 'runs_updated' || t === 'task_list_update' || t === 'title_generated' || t === 'session_summary_updated' || t === 'session_sync') return false
    if (t === 'status') {
      const s = evt?.payload?.status || evt?.payload?.message || ''
      if (/pong|ok/i.test(String(s))) return false
    }
    return true
  }
  // Quick's own stop message (the frame the desktop sends on stop): socket.stop
  // sends it AND arms the per-thread settle window, so the next turn() on this
  // thread waits out Quick's stale terminal-event tail instead of losing its
  // user_message. Covers watchdog timeout, client abort and tool salvage.
  const stopTurn = (tid) => {
    try { socket.stop(tid) } catch {}
  }
  // Translate a watchdog/client abort into the error the caller should see;
  // returns null for ordinary turn errors (which may still hit the retry).
  const turnTermination = (e, tid) => {
    if (watchdogFired) {
      stopTurn(tid)
      return new QuickWsError(`Quick 已 ${idleMs / 1000}s 没有进展，已中止本轮 (idleTimeoutMs)`, { kind: 'timeout' })
    }
    if (signal?.aborted || e?.kind === 'abort') {
      stopTurn(tid)
      return e
    }
    return null
  }
  bumpWatchdog()

  const maxContinuations = Math.max(0, Math.floor(msOpt(options?.streamContinuations, 1)))
  const stallMs = Math.max(0, msOpt(options?.thinkOnlyStallMs, THINK_ONLY_STALL_MS))
  const isMidStreamCutoff = (err) => {
    if (err?.kind !== 'stream') return false
    const msg = String(err?.message ?? '')
    return /something went wrong/i.test(msg) || /stream_truncated/i.test(msg)
  }
  async function* runWithContinuation(tid, initialPayload, activeCustomPrompt) {
    let curPayload = initialPayload
    for (let attempt = 0; ; attempt++) {
      const attemptStart = Date.now()
      try {
        for await (const o of consume(socket.turn(tid, curPayload, { signal: turnCtl.signal }), tid)) yield o
        return
      } catch (err) {
        if (watchdogFired || signal?.aborted || err?.kind === 'abort') throw err
        // Mid-stream server cutoff (e.g. Quick's 64k per-turn output cap):
        // Quick sends a generic "Something went wrong" error frame followed
        // by the killed turn's trailing turn_usage/message_complete while the
        // model is still reasoning or buffering a long tool call. As long as
        // no visible text or tool call has been emitted to the client yet,
        // drain the stale tail and continue in-stream on the same thread
        // anchored on the tail of the reasoning already captured.
        const reasoningOnly = isMidStreamCutoff(err)
          && state.reasoning.length > 0
          && state.text.length === 0
          && state.calls.length === 0
        if (!(reasoningOnly && attempt < maxContinuations)) {
          // Out of continuations on a long reasoning-only cutoff: fail it as a
          // non-retryable request error so the client stops re-sending it.
          const thoughtMs = Date.now() - attemptStart
          if (reasoningOnly && thoughtMs >= stallMs) {
            throw new QuickWsError(`Quick 模型思考了约 ${Math.max(1, Math.round(thoughtMs / 60000))} 分钟仍未输出正文或工具调用，被服务端中止（单轮输出上限）。原样重试通常会得到同样的结果：请把任务拆成更小的步骤，或调低 thinking effort。`, { kind: 'stalled' })
          }
          throw err
        }
        const tail = state.reasoning.slice(-3500).trim()
        const contNote = '\n\n[Upstream stream interrupted — resuming from where reasoning left off…]\n\n'
        state.reasoning += contNote
        yield { type: 'reasoning', text: contNote }
        options?.log?.(`[aws-quick] mid-stream cutoff on thread ${tid} after ${state.reasoning.length} chars of reasoning; continuing in-stream (${attempt + 1}/${maxContinuations})`)
        // Wait for the killed turn's stale terminal tail (turn_usage /
        // message_complete) to flush and arm QuickSocket's terminal guard
        // before sending the continuation user_message on the same thread.
        try { await socket.stop(tid) } catch {}
        parser = makeParser()
        sources = createSourcesStripper()
        salvageCalls.length = 0
        droppedCall = null
        fedText = false
        const contText = [
          'The previous reply was cut off before finishing. Here is where you left off:',
          tail,
          'Please continue directly from this point and provide your response or tool request.',
        ].join('\n\n')
        const nextPayload = {
          ...base,
          message_id: crypto.randomUUID(),
          text: contText,
        }
        if (tools.length) nextPayload.web_search_enabled = false
        setInstructions(nextPayload, effectiveSystemText, activeCustomPrompt, tid, { head: guardHead })
        curPayload = nextPayload
        bumpWatchdog()
      }
    }
  }

  const produced = () => state.text.length > 0 || state.calls.length > 0 || state.reasoning.length > 0
  const restoreTaken = () => {
    for (const [k, e] of taken) if (!sessions.has(k)) sessions.set(k, e)
    taken.length = 0
  }
  let turnOk = false
  try {
    for await (const o of runWithContinuation(threadId, payload, customPromptTurn)) yield o
    turnOk = true
  } catch (e) {
    const term = turnTermination(e, threadId)
    if (term) throw term
    if (!(reuse && sessions) || produced() || e?.kind === 'auth' || e?.kind === 'timeout' || e?.kind === 'blocked' || e?.kind === 'quota') throw e
    // Cached thread may be gone server-side: retry once on a fresh thread with
    // the full transcript (same policy as magpie-comate). Uploaded files live
    // in the dead thread's workspace, so they are delivered again for `fresh`.
    const fresh = crypto.randomUUID()
    // The records are kept until this attempt has answered: when it fails too,
    // the cause was an outage and the thread is still the conversation's.
    toolNames = upstreamTools.map((t) => t.name)
    specTurns = 0
    const up2 = await uploadAll(fresh)
    if (instrOffloaded && instrBackedOff(identity)) {
      instrOffloaded = false
      instrHash = ''
      instrName = ''
      instrPointer = ''
      instrAttachment = null
    }
    if (instrOffloaded) {
      // The instructions file lives in the dead thread's workspace — deliver
      // it again for the fresh thread with the first-upload pointer/name.
      instrName = 'instructions.md'
      try {
        instrAttachment = await uploadInstructions(fresh, fullInstructions, instrName)
        instrPointer = `This session’s application instructions are in the attached file ${instrName} (it stays in this thread). Read it fully before your first reply and follow it on every turn.`
      } catch (e) {
        if (signal?.aborted) throw e
        instrFailure(e)
        instrOffloaded = false
        instrHash = ''
        instrName = ''
        instrPointer = ''
        instrAttachment = null
      }
    }
    const retryAttachments = images.attachments.concat(up2.entries)
    const fullConvo = jsonMode ? rewriteMessagesForHonestJson(convo, convo, mapUpstreamToolName) : convo
    const full = renderFresh(fullConvo) + imageNoteFor(up2.failed)
    const clipAtts = []
    const fullArchived = clipArchive
      ? await archiveClipped({ text: full, stats, threadId: fresh, tools: upstreamTools, socket, attachments: clipAtts, upload: clipArchiveUpload, signal: uploadSignal(), fetchImpl: options?.fetchImpl, log: options?.log })
      : full
    const fullPreamble = (upstreamTools.length && !jsonMode) ? fitPreamble() : ''
    const fullText = fullPreamble ? `${fullPreamble}\n\n${fullArchived}` : fullArchived
    // The retry frame carries the whole transcript, and it is measured the
    // way Quick measures it (escapedBytes): a transcript sized on raw bytes
    // can be over the limit once escaped, and Quick then drops the message.
    // The cut keeps both ends — the newest message rides the end of the
    // transcript, so a head-only cut would send the conversation without the
    // question the user is waiting on.
    let capped = escapedBytes(fullText) <= frameCap ? fullText : capMiddle(fullText, frameCap, escapedBytes)
    for (let pass = 0; pass < 8 && escapedBytes(capped) > frameCap; pass++) {
      const next = capMiddle(fullText, Math.max(0, frameCap - (escapedBytes(capped) - frameCap)), escapedBytes)
      if (next === capped) break
      capped = next
    }
    if (capped !== fullText) { stats.truncated = true; stats.historyTrimmed = true }
    state.text = ''
    state.reasoning = ''
    state.usage = null
    state.calls = []
    salvageCalls.length = 0
    droppedCall = null
    fedText = false
    sawOutput = false
    threadId = fresh
    reused = false
    notedClips = sessionClipNotes()
    yield { type: 'meta', threadId: fresh, reused: false, mode }
    payload.text = capped.trim() || '(empty)'
    payload.message_id = crypto.randomUUID()
    const retryAtts = (instrAttachment ? retryAttachments.concat([instrAttachment]) : retryAttachments).concat(clipAtts)
    if (retryAtts.length) payload.attachments = retryAtts
    else delete payload.attachments
    const customPromptRetry = instrPointer ? `${customPrompt}

${instrPointer}` : customPrompt
    systemClipBytes = Math.max(systemClipBytes, setInstructions(payload, effectiveSystemText, customPromptRetry, fresh, { head: guardHead }))
    try {
      for await (const o of runWithContinuation(fresh, payload, customPromptRetry)) yield o
      turnOk = true
    } catch (e2) {
      const term2 = turnTermination(e2, fresh)
      if (term2) throw term2
      throw e2
    }
  } finally {
    if (watchdogTimer) clearTimeout(watchdogTimer)
    signal?.removeEventListener?.('abort', linkRequestAbort)
    // errors, watchdog and client cancels (generator return) all land here
    if (!turnOk && sessions) restoreTaken()
  }

  // Truncation note: once per thread per category, after the turn's output
  // and only when there IS output — an empty upstream turn must reach the
  // client truly empty so the gateway's empty-reply handling can re-ask or
  // fail over instead of resting on a note-only "reply" (#27).
  const producedOutput = state.calls.length > 0 || (state.text.length > 0 && !(tooled && isEmptyShell(state.text)))
  const clipsPresent = []
  if (stats.toolsTrimmed) clipsPresent.push('tools')
  const instrCutBytes = Math.max(0, byteLen(fullInstructions) - prefsBudget)
  if (jsonMode ? (instrCut && !instrOffloaded) : systemClipBytes > 0) clipsPresent.push('system')
  if (stats.historyTrimmed) clipsPresent.push('history')
  const clipsNew = clipsPresent.filter((c) => !notedClips.has(c))
  if (producedOutput && clipsNew.length) {
    const parts = clipsNew.map((c) => c === 'tools' ? '工具定义已精简'
      : c === 'system' ? `系统提示词末尾裁掉约 ${((jsonMode ? instrCutBytes + systemClipBytes : systemClipBytes) / 1024).toFixed(1)}KB`
      : '较早的对话或工具结果已截断')
    yield { type: 'note', text: `[quick] 超过 Quick 单帧 64KB 上限：${parts.join('；')}` }
    // What survived the cut: the reserved head is the only part the clip
    // cannot reach, and the guard lives there. A frame whose note says the
    // system prompt was cut and whose head does not hold the guard is the
    // exact state that made a long session answer "I'm AWS Quick, I have no
    // connection to your Mac" (2026-12-21).
    options?.log?.(`[aws-quick][frame] clipped=${parts.join(',')} guard=${String(payload.custom_prompt ?? '').includes(OFFLINE_GUARD.slice(0, 60))} head=${JSON.stringify(String(payload.custom_prompt ?? '').slice(0, 100))}`)
    for (const c of clipsNew) notedClips.add(c)
  }
  const notedList = notedClips.size ? { notedClips: [...notedClips] } : {}

  // Remember where this conversation stands for the next request.
  if (sessions && producedOutput) {
    const reply = replyMessage(tooled ? shownText(state.text) : state.text, state.calls)
    const key = extendHash(hashes[convo.length], reply)
    // salvageCalls ride the entry so the next reused turn can re-state the
    // interrupted call (memory only — the file store keeps hashes + threadIds,
    // never message content, so a reloaded entry simply lacks the prefix).
    const salvaged = { ...(salvageCalls.length ? { salvageCalls } : {}), ...(droppedCall ? { droppedCall } : {}) }
    // Reactive re-anchor: the client answered tool calls (the delta carried
    // tool results) yet the model replied without making any new call —
    // the plain-text failure this adapter's reminder-only turns drift into.
    // Force the next turn to re-anchor regardless of the periodic counter.
    const answeredWork = reuse?.delta?.some((m) => canonRole(m.role) === 'tool')
    const drifted = !!(answeredWork && !state.calls.length)
    const nextSpecTurns = drifted ? reanchorAt : specTurns
    const corrective = { ...salvaged, specTurns: nextSpecTurns, ...(argErrors.length ? { argErrors: argErrors.slice(0, 3) } : {}) }
    const toolless = !tooled && (!reuse || isToollessRecord(reuse.entry))
    sessions.set(key, {
      threadId,
      toolNames,
      toolless,
      replyKey: replyAnchor(scope, reply),
      // Readable under another system text too: the same chat with tools has
      // one, and must recognise the thread as its own (see startedElsewhere).
      replyText: replyContent(reply),
      callIds: state.calls.map((c) => c.id),
      tailKey: tailAnchor(scope, convo.slice(-3)),
      openKey: openAnchor(scope, convo),
      ...(instrHash ? { instrHash, instrName } : {}),
      ...notedList,
      ...corrective,
      // When this turn ended: how long the thread has been left alone is
      // counted from here (see THREAD_IDLE_MAX_MS).
      turnAt: Date.now(),
    })
    // Session-keyed entry self-perpetuates: rewritten every turn so the
    // fallback survives however much the client rewrites its history.
    // The account is recorded with the thread: a request the gateway moves to
    // another account reads this entry to learn whose tenant holds the thread
    // (lib/native.mjs), and an entry without it cannot be told apart from one
    // this account wrote. The shared key is written for the same reason: a
    // session that the native path answered and the text path continued (or
    // the other way round) has one record of where it stands, not two.
    if (sessionKey) {
      const sessEntry = sessionRecord({
        threadId, account: accountFingerprint(identity), toolNames, toolless, sysKey, specTurns: nextSpecTurns,
        replyKey: replyAnchor(scope, reply), replyText: replyContent(reply), callIds: state.calls.map((c) => c.id),
        ...(instrHash ? { instrHash, instrName } : {}),
        argErrors, notedClips: [...notedClips],
        turnAt: Date.now(),
      })
      // The same rule the native bridge writes under: a thread another
      // session id holds is never recorded under this one, so two client
      // sessions can never end up naming one thread (see
      // bindSessionThread in sessions.mjs).
      // A request without tools must not take the record from the chat whose
      // session id it shares, unless it ran on that very thread.
      const keys = [`sess:${sessScope}:${sessionKey}`, `sess:${sessionKeyScope()}:${sessionKey}`].filter((k) => {
        const held = tooled ? null : sessions.peek?.(k)
        return !held || isToollessRecord(held) || held.threadId === threadId
      })
      const bound = !keys.length || bindSessionThread(sessions, keys, sessionKey, { ...sessEntry, sid: sessionKey })
      if (!bound) options?.log?.(`[aws-quick] thread ${String(threadId).slice(0, 8)} is held by another session id; not recording it under ${String(sessionKey).slice(0, 8)}`)
    }
    // Now, not after the store's delay: a host replaced in between would take
    // the only record of the thread with it (see lib/native.mjs).
    try { sessions.flush?.() } catch {}
  } else if (sessions) {
    // An empty upstream turn must not pin the thread: the taken entries stay
    // dropped, so the gateway's re-ask arrives as a fresh thread with the full
    // transcript instead of re-entering a possibly broken one (#27).
    options?.log?.(`[aws-quick] upstream turn ended with no output; dropping thread ${threadId} so a retry starts fresh`)
    // Taken is only "in use" on disk: without the drop a restarted host finds
    // it again. A key stored anew since then is somebody's live record.
    for (const [k] of taken) if (!sessions.has(k)) sessions.drop?.(k)
    taken.length = 0
    if (hint) hint.released = true
  }
  yield { type: 'done', threadId, text: state.text, reasoning: state.reasoning, usage: state.usage }
}

function makeId(threadId) {
  return `chatcmpl-quick-${threadId?.slice(0, 8) ?? 'x'}-${Date.now().toString(36)}`
}

/**
 * Turn a clipped transcript into something the model can work with: the dropped
 * blocks go to disk, the frame keeps an index plus a pointer.
 *
 * Only called when `options.clipArchive` is on. The upload of the same file is
 * a separate opt-in (`options.clipArchiveUpload`): it costs an extra round-trip
 * per clipped turn, and smart has been observed to read the attachment channel
 * as external data — so the local path is the default carrier.
 */
async function archiveClipped({ text, stats, threadId, tools, socket, attachments, log, upload = false, signal, fetchImpl }) {
  const dropped = stats?.droppedBlocks
  if (!dropped?.length) return text
  let file = ''
  let remotePath = ''
  try {
    const w = writeClip(dropped, { threadId })
    file = w.file
    if (upload && w.bytes <= MAX_ATTACH_BYTES) {
      try {
        const session = await socket?.getSession?.()
        const entry = session && await uploadFile({
          session, data: w.content, name: path.basename(w.file), mimeType: 'text/markdown', threadId, signal, fetchImpl,
        })
        if (entry) { attachments?.push(entry); remotePath = entry.path || '' }
      } catch (e) {
        log?.(`[aws-quick] clip upload failed (${String(e?.message ?? e).slice(0, 160)}); the frame keeps the local path`)
      }
    }
  } catch (e) {
    log?.(`[aws-quick] clip archive failed (${String(e?.message ?? e).slice(0, 160)})`)
  }
  // The marker is bracketed when the first message is pinned; replace the whole
  // bracket, not just the phrase inside it.
  const note = renderNote({ blocks: dropped, file, remotePath, tools: readToolNames(tools) })
  return text.replace(/\[\d+ earlier message\(s\) omitted\]|\d+ earlier message\(s\) omitted/, () => note)
}

/**
 * @param {object} p
 * @param {object} p.body       parsed Chat Completions request
 * @param {object} p.outpostMgr createOutpostManager() result
 * @param {object} [p.sessions] session store (lib/sessions.mjs)
 * @param {object} [p.options]  plugin options
 * @param {string} [p.effortHeader] X-Magpie-Effort style header value
 * @param {AbortSignal} [p.signal]
 */
async function runChatCompletions({ body, outpostMgr, sessions, options, effortHeader, signal, useSmart = false, onServed }) {
  if (!body || typeof body !== 'object') return errorResponse(400, 'request body must be JSON', 'invalid_request_error')
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return errorResponse(400, 'messages is required', 'invalid_request_error')
  }
  if (body.messages.some(m => !m || typeof m !== 'object')) {
    return errorResponse(400, 'each message must be an object', 'invalid_request_error')
  }
  const badCalls = (c) => c != null && (!Array.isArray(c) || c.some((call) => !call || typeof call !== 'object'))
  if (body.messages.some((m) => badCalls(m.tool_calls))) {
    return errorResponse(400, 'tool_calls must be a list of objects', 'invalid_request_error')
  }
  // An object where text belongs would be sent as "[object Object]", or throw
  // while being turned into a string.
  const isObject = (v) => v !== null && typeof v === 'object'
  const badContent = (c) => isObject(c) && (!Array.isArray(c) || c.some((p) => isObject(p) && (isObject(p.text) || badContent(p.content))))
  if (body.messages.some((m) => badContent(m.content))) {
    return errorResponse(400, 'message content must be a string or a list of parts', 'invalid_request_error')
  }
  // A client that drops the response body cancels the turn like an aborted
  // request does: nobody will read what Quick goes on generating.
  const cancelled = new AbortController()
  signal = signal ? AbortSignal.any([signal, cancelled.signal]) : cancelled.signal
  const adopted = adoptSubagent(adoptHandoff(body.messages, { plain: true }))
  if (adopted !== body.messages) body = { ...body, messages: adopted }
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'smart'
  const messages = body.messages
  const systemText = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => textOf(m.content)).join('\n\n')
  // advanced plan-gating (#23): an account known to lack advanced is sent
  // smart from the start, so the thread scope stays consistent and no turn is
  // burned on the doomed attempt.
  const mode = useSmart ? 'smart' : modeFor(model)
  const effort0 = effortFor(effortHeader, body)
  // Compaction at max effort reasoned for minutes before writing the summary.
  const effort = effort0 === 'max' && isCompactionRequest(body) ? 'high' : effort0
  const base = {
    message_id: crypto.randomUUID(), agent_mode: mode,
    user_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    user_locale: (Intl.DateTimeFormat().resolvedOptions().locale || 'en-US').replace('_', '-'),
  }
  if (effort) base.thinking_effort = effort
  if (options?.chatAgentId) base.chat_agent_id = options.chatAgentId
  let review
  if (isPermissionReview(systemText, messages, body.tools)) {
    const threadId = crypto.randomUUID()
    try {
      review = prepareReview(messages, systemText, base, threadId)
    } catch (err) {
      return errorResponse(err.status ?? 422, err.message, 'invalid_request_error')
    }
  }
  const identity = options?.identity || 'local'
  let outpost
  try {
    outpost = await outpostMgr.ensure()
  } catch (e) {
    return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e), errorCode(e))
  }
  const cdMin = await quotaCooldownLeft(identity, () => outpost.session(), options?.log, signal)
  if (cdMin > 0) {
    // Wording matters beyond readability: magpie's router parses the reset
    // time out of a refusal's text to decide how long the account rests —
    // its resetsInWords reads "resets in 3h 32m" exactly, while "resumes in
    // ~N minutes" parsed as nothing and the account fell back to the blind
    // 15-minute backoff ladder (issue #19's never-ending 429).
    //
    // The text also says only what is true of this account. The router can end
    // a failed chain by replaying a resting account's stored refusal as the
    // final error (seen 2026-12-17: 57 content-filter refusals, then one
    // resting account's 429 shown to the user), and by then a promise that
    // another account can serve the request is false.
    const mins = Math.ceil(cdMin)
    const span = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
    const kind = quotaCooldownKind(identity)
    const label = kind === 'monthly' ? ' (monthly allowance)' : kind === 'session' ? ' (session window)' : ''
    const res = errorResponse(429, `Amazon Quick usage limit reached; this account resets in ${span}${label}.`, 'rate_limit_error')
    // belt and suspenders: magpie also honors Retry-After in both its quota
    // and rate rest paths, and a header survives error translation better
    // than body wording
    res.headers.set('retry-after', String(mins * 60))
    return res
  }
  let socket
  try {
    socket = await socketFor(outpost, { ...options, effortHeader, log: options?.log })
  } catch (e) {
    return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e), errorCode(e))
  }
  // Every way out of this request from here on has to release the socket.
  const release = () => releaseSocket(socket)
  const noteQuota = (e) => {
    if (e?.kind === 'quota' || e?.status === 429) quotaMarkExhausted(identity, () => outpost.session(), options?.log)
    return e
  }
  if (review?.prime) {
    // The policy exceeded one frame: prime it into a dedicated thread's
    // history (a few plain turns), then review on that thread.
    try {
      review = await materializeReview(socket, review, base, signal, refuseSentinelReply)
    } catch (e) {
      noteQuota(e)
      release()
      return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e), errorCode(e))
    }
  }

  const asIs = () => {
    const turn = runTurn({ outpost, socket, body, systemText, base, review, sessions, options, signal })
    return normalizeTools(body.tools).length ? holdEmptyShell(turn) : turn
  }
  // The job runs on a thread of its own and leaves no record: the session's
  // thread stays the session's.
  const summaryJob = ({ text, system }) => runTurn({
    outpost, socket, systemText: system, base: { ...base, message_id: crypto.randomUUID() }, options: { ...options, sessionKey: '' }, signal, standalone: true,
    body: { model: body.model, messages: [{ role: 'user', content: text }] },
  })
  const it = !review && isCompactionRequest(body)
    ? summaryTurn({ body, turn: (job) => (job ? summaryJob(job) : asIs()), log: options?.log })
    : asIs()

  // Pull up to the first real output before answering so auth/session failures
  // surface as real HTTP statuses (magpie marks the account on 401, fails over
  // on 429/5xx) instead of a 200 stream that dies immediately. For streaming,
  // headerWaitMs caps that wait: agentic turns can sit silent while Quick runs
  // its own tools, and the gateway only waits so long for response headers.
  // pull() keeps at most one it.next() in flight — after the deadline the same
  // pending promise is what items awaits, never a second next() call.
  const headerWaitMs = msOpt(options?.headerWaitMs, 10_000)
  const giveUpAt = body.stream && headerWaitMs > 0 ? Date.now() + headerWaitMs : 0
  const pre = []
  let done = false
  let meta
  let pendingNext = null
  const pull = () => {
    if (!pendingNext) {
      const p = it.next()
      pendingNext = p
      const clear = () => { if (pendingNext === p) pendingNext = null }
      p.then(clear, clear)
    }
    return pendingNext
  }
  try {
    for (;;) {
      let r
      if (giveUpAt) {
        const remaining = giveUpAt - Date.now()
        if (remaining <= 0) break
        let timer
        const timedOut = new Promise((res) => { timer = setTimeout(() => res(HDR_WAIT), remaining) })
        r = await Promise.race([pull(), timedOut])
        clearTimeout(timer)
        if (r === HDR_WAIT) break
      } else {
        r = await pull()
      }
      if (r.done) { done = true; break }
      if (r.value.type === 'meta') { meta = r.value; continue }
      if (r.value.type === 'note') { pre.push(r.value); continue } // notes ride inside the stream, don't commit headers alone
      // nor does a usage count, the cut marker or the closing done item: an empty turn is still a 502
      if (r.value.type === 'usage' || r.value.type === 'cut' || r.value.type === 'done') { pre.push(r.value); continue }
      pre.push(r.value)
      break
    }
  } catch (e) {
    noteQuota(e)
    release()
    return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e), errorCode(e))
  }
  // A turn with no text and no tool call is a failure, not a finished reply:
  // an empty 200 left Claude Code sessions silently stuck (no output, no retry).
  const isReal = (o) => (o.type === 'text' && String(o.text ?? '').trim()) || o.type === 'tool_call'
  let real = pre.some(isReal)
  if (done && !real) {
    const e = emptyReplyError()
    release()
    options?.log?.('[quick] turn ended empty; answering 502')
    return errorResponse(httpStatus(e), e.message, errorType(e), errorCode(e))
  }
  // A 200 is no proof: headers can go out before the first output (headerWaitMs).
  if (real) onServed?.()
  const items = (async function* () {
    yield* pre
    if (!done) {
      for (;;) {
        const r = await pull()
        if (r.done) break
        if (!real && isReal(r.value)) { real = true; onServed?.() }
        yield r.value
      }
    }
    if (!real) throw emptyReplyError()
  })()

  const created = Math.floor(Date.now() / 1000)
  const id = makeId(meta?.threadId)

  if (!body.stream) {
    let text = ''
    let reasoning = ''
    const calls = []
    let usage
    let cut = false
    try {
      for await (const o of items) {
        if (o.type === 'text') text += o.text
        else if (o.type === 'reasoning') reasoning += o.text
        else if (o.type === 'tool_call') calls.push({ id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } })
        else if (o.type === 'usage') usage = addUsage(usage, o.usage)
        else if (o.type === 'cut') cut = true
      }
    } catch (e) {
    noteQuota(e)
      return errorResponse(httpStatus(e), e?.message ?? String(e), errorType(e), errorCode(e))
    } finally {
      release()
    }
    const message = { role: 'assistant', content: text }
    if (reasoning) message.reasoning_content = reasoning
    if (calls.length) message.tool_calls = calls
    return new Response(
      JSON.stringify({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : cut ? 'length' : 'stop' }],
        usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }

  const enc = new TextEncoder()
  const includeUsage = !!body.stream_options?.include_usage
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`))
      const chunk = (delta, finish = null) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })
      let sentRole = false
      const role = () => {
        if (!sentRole) {
          sentRole = true
          chunk({ role: 'assistant', content: '' })
        }
      }
      let toolIndex = 0
      let usage
      let cut = false
      try {
        for await (const o of items) {
          // Keep drawing after a cancel: the turn has to reach its abort, which
          // sends the stop. Closing the generator at a yield would skip that.
          if (cancelled.signal.aborted) continue
          if (o.type === 'text') {
            role()
            chunk({ content: o.text })
          } else if (o.type === 'reasoning') {
            role()
            chunk({ reasoning_content: o.text })
          } else if (o.type === 'tool_call') {
            role()
            chunk({ tool_calls: [{ index: toolIndex++, id: o.id, type: 'function', function: { name: o.name, arguments: o.arguments } }] })
          } else if (o.type === 'usage') usage = addUsage(usage, o.usage)
          else if (o.type === 'cut') cut = true
          else if (o.type === 'note') {
            role()
            chunk({ content: `\n\n> ${o.text}` })
          }
        }
        if (cancelled.signal.aborted) return
        role()
        chunk({}, toolIndex > 0 ? 'tool_calls' : cut ? 'length' : 'stop')
        if (includeUsage) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
      } catch (e) {
        // a quota failure mid-stream must mark the account just like the
        // pre-header and non-stream paths do — otherwise the next request
        // burns a whole upstream turn before failing the same way
        noteQuota(e)
        if (cancelled.signal.aborted) return
        send({ error: { message: e?.message ?? String(e), type: errorType(e), code: errorCode(e) } })
        controller.enqueue(enc.encode('data: [DONE]\n\n'))
      } finally {
        release()
        if (!cancelled.signal.aborted) controller.close()
      }
    },
    cancel() {
      cancelled.abort()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
  })
}

/** /v1/models in OpenAI shape. */
export function handleModels() {
  return new Response(JSON.stringify({ object: 'list', data: MODELS }), {
    headers: { 'content-type': 'application/json' },
  })
}

export { AGENT_MODES }

// --- advanced plan-gating fallback (#23) ----------------------------------
// advanced sits behind the advancedModeEnabled entitlement; plans without
// it (Lite free trial) get a fast generic stream error instead of a turn.
// Detect that exact signature, retry once as smart, and remember it for the
// account when smart has answered (lib/advanced-gate.mjs) — magpie's all-model
// probe then passes instead of cooling the whole account down over one
// unsupported tier. Callers without a gate of their own get one per account
// that lasts as long as the process.
const processGates = new Map()
function gateOf(options) {
  if (options?.advancedGate) return options.advancedGate
  const identity = options?.identity || 'local'
  if (!processGates.has(identity)) processGates.set(identity, createAdvancedGate())
  return processGates.get(identity)
}

export async function handleChatCompletions(args) {
  const messages = args?.body?.messages
  if (modeFor(args?.body?.model) !== 'advanced' || !Array.isArray(messages)) return runChatCompletions(args)
  const gate = gateOf(args.options)
  if (gate.useSmart(messages.some((m) => canonRole(m?.role) === 'assistant'))) return runChatCompletions({ ...args, useSmart: true })
  const first = await runChatCompletions({ ...args, onServed: () => gate.served() })
  if (first.status !== 502) return first
  const text = await first.text().catch(() => '')
  const again = () => new Response(text, { status: first.status, headers: first.headers })
  if (!text.includes('Something went wrong')) return again()
  const retry = await runChatCompletions({
    ...args,
    body: { ...args.body, model: 'smart' },
    onServed: () => {
      if (gate.refused()) args.options?.log?.('[quick] advanced unsupported on this plan — downgraded to smart (kept for this account)')
    },
  })
  return retry.status === 200 ? retry : again()
}
