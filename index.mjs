// magpie-aws-quick-native — an independent magpie plugin.
//
// It does not fork or patch the upstream provider: it depends on the
// published magpie-aws-quick package, runs that plugin's own loader (sign-in
// methods, accounts, usage all stay upstream's), and wraps the fetch that
// loader returns. Requests with client tools on a browser-login session go
// through the native device-tool bridge (lib/native.mjs) so Amazon Quick
// calls the client's tools natively instead of the text convention; anything
// the bridge declines goes to upstream's fetch unchanged.
//
// The provider id stays 'aws-quick': accounts signed in through upstream are
// used as they are, no second sign-in. Two plugins naming one provider id —
// the host runs one, the later loaded wins, or the user's pick (plugins.json
// prefer). Installing this plugin alongside upstream therefore takes over
// serving; removing it hands serving back to upstream untouched.
//
// Options (magpie plugin options aws-quick-native '{…}'):
//   nativeTools   false disables the bridge; every request goes upstream
//   (all upstream magpie-aws-quick options are passed through unchanged)
// Environment: AWS_QUICK_NATIVE=0 disables the bridge as well.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { AwsQuickAuthPlugin, hostLog } from './lib/provider.mjs'
import { createSessionStore as createOAuthStore, oauthDeviceId, defaultStoreDir, createDirectBackend, storedSession } from './lib/oauth.mjs'
import { createQuotaBoard } from './lib/quota-board.mjs'
import { sharedSessionStore, createSessionStore, SESSION_DEFAULTS, resolveSessionKey, accountFingerprint } from './lib/sessions.mjs'
import { createNativeBridge } from './lib/native.mjs'
import { handleChatCompletions } from './lib/handler.mjs'
import { importAccountTexts } from './lib/import.mjs'
import { withAsk, createAskMemo } from './lib/ask.mjs'
import { createAdvancedGate } from './lib/advanced-gate.mjs'
import { conversationKey, sharedFilterMemo, isContentFilterResponse, filterMemoResponse } from './lib/filter-memo.mjs'
import { textOf, effortFor } from './lib/translate.mjs'
import { isNextPromptPrediction, lastTextIndex, withoutLeadingContext } from './lib/next-prompt-prediction.mjs'

// One bridge per account, kept at module level so its devices live across
// loader calls. The thread cache is persisted to disk (see the `sessions`
// argument below): a Quick thread outlives the device it was opened on and
// even the host process (verified live: unregister + re-register of the same
// outpost, and the same thread_id bound to a completely different outpost id,
// both continued the model's own history), for as long as it is not left
// unused too long (THREAD_IDLE_MAX_MS in lib/sessions.mjs: Quick holds a
// thread's earlier turns for a limited time). Dropping the cache on every host
// restart was what turned a mid-session turn into a full replay of the
// transcript, and a replayed transcript is what the model called a forwarded
// record rather than its own context.
const nativeBridges = new Map()

// The bridge of the account whose sessions carry `account` (see
// accountFingerprint), for a request the gateway sent to another one. After a
// restart that account may not have been asked yet, so its bridge is made
// here the way the loader makes it. Only accounts still signed in, and still
// switched on in the host, count. Throws when the sign-ins cannot be read and
// the bridge is not here either: that is not the same as signed out.
function bridgeOfAccount(account, opts) {
  const store = createOAuthStore({ dir: opts.sessionDir })
  const find = (keys) => keys.find((k) => accountFingerprint(bridgeIdentity(k)) === account)
  let key
  try {
    const all = store.all()
    key = find(Object.keys(all).filter((k) => all[k]))
  } catch (e) {
    key = find([...nativeBridges.keys()])
    if (!key) throw e
  }
  if (!key || withdrawnInHost(key, opts.hostDirectory)) return undefined
  return nativeBridges.get(key) ?? nativeBridgeFor(directBackend(store, key, opts), { ...opts, identityKey: key }, bridgeIdentity(key)) ?? undefined
}

// Whether the user removed this account from the host or switched it off
// there. The host tells no plugin about either, and the store here keeps the
// sign-in, so the host's own lists are read: plugin-auth.json (sign-ins by
// entry id) and logins.json (which are on). They sit in the host's
// configuration folder, the plugin directory or its parent. A host without
// them, or one that cannot be read, withdraws nothing.
const readHostList = (dir, name) => { try { return JSON.parse(readFileSync(path.join(dir, name), 'utf8')) } catch { return undefined } }
function withdrawnInHost(key, directory, read = readHostList) {
  if (typeof directory !== 'string' || !directory) return false
  for (const dir of [directory, path.dirname(directory)]) {
    const auth = read(dir, 'plugin-auth.json')
    if (!auth || typeof auth !== 'object') continue
    const ours = Object.entries(auth).filter(([id]) => /^aws-quick(#|$)/.test(id))
    if (!ours.length) return false
    const ids = ours.filter(([, v]) => v?.key === key).map(([id]) => id)
    if (!ids.length) return true
    const logins = read(dir, 'logins.json')
    const off = (id) => Array.isArray(logins) && logins.some((l) => l?.agent === 'plugin:aws-quick' && l.home === id && l.on === false)
    return ids.every(off)
  }
  return false
}

const bridgeIdentity = (key) => `aws-quick-native|${key}`

// The direct (browser-login) backend of one stored account.
function directBackend(store, key, opts) {
  const log = typeof opts.log === 'function' ? opts.log : (l) => console.error(l)
  return createDirectBackend({
    ...storedSession(store, key, log),
    deviceId: opts.stableDeviceId !== false ? oauthDeviceId(store, key) : undefined,
    fetchImpl: opts.fetchImpl,
    log,
  })
}

function nativeBridgeFor(outpost, opts, threadIdentity) {
  if (outpost?.direct !== true || typeof outpost.session !== 'function') return null
  if (opts.nativeTools === false || opts.nativeTools === 'false' || process.env.AWS_QUICK_NATIVE === '0') return null
  const key = String(opts.identityKey || threadIdentity)
  const identity = String(threadIdentity)
  let bridge = nativeBridges.get(key)
  if (!bridge) {
    const sessions = sharedSessionStore({
      ttlMs: SESSION_DEFAULTS.ttlMs,
      max: SESSION_DEFAULTS.max,
      file: path.join(opts.sessionDir || defaultStoreDir(), 'native-threads.json'),
    })
    const quotaAccount = opts.quotaBoard?.account(key)
    // Shared with the text path (lib/provider.mjs): same file, same account key.
    const advancedGate = createAdvancedGate({ file: path.join(opts.sessionDir || defaultStoreDir(), 'advanced-refused.json'), account: key })
    bridge = createNativeBridge({
      advancedGate,
      backend: outpost,
      sessions,
      // Upstream's text path, for a request that needs no device (a
      // compaction, a turn that may not call tools). It runs on this same
      // account backend and thread store. A request that needs its device
      // never comes here: it waits for the device (see DEVICE_WAIT_MS).
      textPath: async (args) => {
        // The same identity the bridge scopes its threads with: a thread the
        // text path writes is found by the bridge again, and
        // a thread the bridge wrote is found here. Two identities would put
        // one conversation's two halves in different key spaces.
        return handleChatCompletions({
          ...args,
          outpostMgr: { ensure: async () => outpost },
          sessions,
          // With the bridge's own fallback for a host that gives no log function
          // (see `log` below): this path wrote nothing at all without it.
          options: { ...opts, log: hostLog(opts), identity, advancedGate, sessionKey: args.sessionKey, quotaAccount },
        })
      },
      identity,
      getUser: async () => {
        try {
          const store = createOAuthStore({ dir: opts.sessionDir })
          const s = store.get(key) || {}
          return { name: s.display_name || '', email: s.email || '', role: s.user_info?.role || '' }
        } catch { return {} }
      },
      fetchImpl: opts.fetchImpl,
      // Per-host random id from this session store: two hosts on one account
      // must never compute the same device ids.
      deviceId: () => oauthDeviceId(createOAuthStore({ dir: opts.sessionDir }), key)(),
      surfaceType: opts.surfaceType,
      appVersion: opts.appVersion,
      // Device slot leases scoped like every other piece of local state here
      // (the session file, the oauth store): without this they fell back to
      // slot-lease.mjs's own default, one fixed path under the machine's
      // temp dir shared by every installation regardless of sessionDir. Two
      // installations (or, live, two test runs reusing the same identity key
      // and device id fixture) then leased from the same table and could
      // take each other's slots — within one real installation sessionDir is
      // the same across a plugin update's old and new host, so this keeps
      // the slot table shared exactly where it must be, and separates it
      // everywhere else (reproduced 2026-12-22: a second, unrelated test run
      // found slot 0 already leased and opened on slot 1 instead).
      slotDir: opts.sessionDir ? path.join(opts.sessionDir, 'slots') : undefined,
      // Hosts pass options as plain JSON, so opts.log is usually absent.
      // Default to stderr: the magpie host pipes plugin stderr into its log,
      // which is where priming outcomes and setup failures must be visible.
      log: typeof opts.log === 'function' ? (l) => opts.log(l) : (l) => console.error(l),
      // Same option names as upstream's text-convention handler.
      streamContinuations: opts.streamContinuations,
      thinkOnlyStallMs: opts.thinkOnlyStallMs,
      clipArchive: opts.clipArchive,
      // The option, else the environment variable (the parameter's default).
      sessionBinding: opts.sessionBinding,
      // How long a request waits for its device (default DEVICE_WAIT_MS).
      deviceWaitMs: opts.deviceWaitMs,
      peer: (account) => bridgeOfAccount(account, opts),
      quotaAccount,
    })
    nativeBridges.set(key, bridge)
  }
  return bridge
}

async function readBody(input, init) {
  let raw = init?.body
  if (raw == null && input instanceof Request) raw = await input.text()
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw)
  if (typeof raw !== 'string') raw = raw == null ? '' : String(raw)
  return JSON.parse(raw || '{}')
}

function headerOf(input, init, name) {
  try {
    const own = init?.headers ? new Headers(init.headers).get(name) : null
    return own ?? (input instanceof Request ? input.headers.get(name) : null) ?? undefined
  } catch {
    return undefined
  }
}

// The client's own "suggest next prompt" sample (see isNextPromptPrediction)
// gets none of the real conversation's bookkeeping: no device, no thread
// lookup by hash or by session id, no record written anywhere, and it must
// never be mistaken for content the content filter's memo has to remember
// against the real conversation. It runs once, by itself, on the text path.
//
// The context it is given is capped, not replayed in full: it is guessing
// one short line, not continuing the conversation, and a full replay would
// burn a whole turn's budget on history the guess barely needs.
const PREDICTION_TAIL_MESSAGES = 6 // enough recent back-and-forth to guess from
const PREDICTION_CAP_CHARS = 1500 // longer than this is almost always pasted/tool output
// `role()` keeps `system` as `system`: the default branch used to catch it
// (only `developer` was special-cased) and a folded system prompt read back
// as something the user supposedly said.
function predictionBody(body) {
  const all = Array.isArray(body.messages) ? body.messages : []
  const idx = lastTextIndex(all)
  const lastAt = idx >= 0 ? idx : all.length - 1
  const last = all[lastAt]
  const context = all.slice(0, lastAt < 0 ? 0 : lastAt).slice(-PREDICTION_TAIL_MESSAGES)
  const capped = (m) => {
    const text = textOf(m?.content) || ''
    return text.length > PREDICTION_CAP_CHARS ? `${text.slice(0, PREDICTION_CAP_CHARS)}…` : text
  }
  const role = (r) => (r === 'tool' || r === 'function' ? 'user' : r === 'developer' || r === 'system' ? r : r === 'assistant' ? 'assistant' : 'user')
  const messages = [
    ...context.map((m) => ({ role: role(m?.role), content: capped(m) })).filter((m) => m.content),
    { role: 'user', content: withoutLeadingContext(textOf(last?.content)) },
  ]
  return { model: body.model, stream: body.stream, messages }
}
async function predictionResponse(body, bridge, opts, log, signal, effortHeader) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  log(`[native] client's own "suggest next prompt" sample; handling it on its own, ${messages.length} message(s)`)
  // The client's requested thinking strength travels with the sample like
  // everything else about it: effortFor already reads the header first, then
  // body.output_config.effort / reasoning_effort / thinking_effort, so
  // resolving it here once and handing the result back as `effortHeader`
  // makes handleChatCompletions's own effortFor(...) call return the same
  // answer. Neither header nor body gives one here only when the client
  // asked for nothing in particular — low, not the server's own default, is
  // what this sample runs at.
  const effort = effortFor(effortHeader, body) ?? 'low'
  return handleChatCompletions({
    body: predictionBody(body),
    effortHeader: effort,
    outpostMgr: { ensure: async () => bridge.backend },
    // A throwaway, in-memory store: nothing under it is ever read again, and
    // nothing is ever flushed to the real thread file.
    sessions: createSessionStore(),
    signal,
    options: {
      ...opts, sessionKey: '', log,
      // handleChatCompletions keys its own per-account socket cache
      // (lib/handler.mjs's `sockets` Map) on `options.identity`, not on
      // `identityKey`: without this it defaulted every account to 'local' and
      // two accounts' prediction samples shared one socket.
      identity: bridgeIdentity(String(opts.identityKey ?? 'aws-quick')),
      // The prediction prompt explicitly allows an empty answer ("reply with
      // nothing"). Every other caller's empty turn is a 502 (see
      // emptyReplyError in lib/handler.mjs) so a hung session gets retried
      // instead of shown as done; this sample is not a hung session, so it
      // is let through as a normal finished turn — streamed or not, with no
      // special-cased response of its own to keep in step with
      // runChatCompletions's real output shape.
      allowEmptyReply: true,
    },
  })
}

// The conversation id a client or gateway stamps on every request of one chat.
// Content matching alone cannot follow a client that rewrites the part of its
// history the thread never saw (Claude Code re-emits its environment and
// reminder blocks when a session is resumed), and a replay of that history is
// what the model reads as a forwarded record; the id identifies the thread
// instead (see the fallback in lib/native.mjs).
// The conversation id headers and body lookup live in lib/sessions.mjs: the
// gateway wrapper and the isolated test proxy must read them identically.
// A client session can carry several agents at once (Claude Code runs its
// subagents on the parent's session id), so the key also carries which agent
// sent the request: keyed on the session id alone, a subagent and its parent
// read each other's thread and were answered with each other's tool output
// (see agentKeyOf).
const sessionKeyOf = (input, init, body) => resolveSessionKey((name) => headerOf(input, init, name), body)

const twoDigits = (n) => String(n).padStart(2, '0')
/** Local date and time: the host keeps an answer and shows it again later. */
const clockOf = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${twoDigits(d.getMonth() + 1)}-${twoDigits(d.getDate())} ${twoDigits(d.getHours())}:${twoDigits(d.getMinutes())}`
}
/**
 * A refused sign-in, with when the used-up accounts are back. The client sees
 * only the answer of the account asked last, and a refused sign-in there hid
 * that all the others are out for hours.
 *
 * The wording matters: Magpie sorts a failure by its words. "Quota", "usage
 * limit" or "resets in" would put this account down as used up, and back by
 * itself, when it needs a new sign-in.
 */
async function withOthersOut(res, others) {
  if (!others || (res.status !== 401 && res.status !== 403)) return res
  let body
  try { body = JSON.parse(await res.clone().text()) } catch { return res }
  if (typeof body?.error?.message !== 'string') return res
  const many = others.count === 1 ? '1 other account is used up; it' : `${others.count} other accounts are used up; the first`
  body.error.message = `${many} is back at about ${clockOf(others.until)}. This account: ${body.error.message}`
  const headers = new Headers(res.headers)
  headers.delete('content-length')
  return new Response(JSON.stringify(body), { status: res.status, headers })
}

// Wrap upstream's fetch: clone the request so the body can be read here and
// still be read by upstream when the bridge declines it.
//
// A conversation the content filter already stopped on one account fails at
// once here on every other account (see lib/filter-memo.mjs): the gateway
// retries 400s on every account, and each retry used to run the model again.
export function wrapFetch(upstreamFetch, bridge, opts = {}) {
  const memo = opts.filterMemo ?? sharedFilterMemo
  // Hosts pass options as plain JSON, so opts.log is usually absent. Default to
  // stderr like the bridge does (the host pipes it into its log); without this
  // the memo's own lines never appeared anywhere.
  const log = (s) => { try { (typeof opts.log === 'function' ? opts.log : (l) => console.error(l))(s) } catch {} }
  // The gateway shows only the FINAL error of a failed chain, and when every
  // account left is resting, a resting account's stored refusal in its place.
  // Every answer that is an error therefore names the account that gave it, by
  // a short hash, so the chain can be read back from the log.
  const account = opts.identityKey ? createHash('sha256').update(String(opts.identityKey)).digest('hex').slice(0, 6) : '-'
  const quotaAccount = opts.quotaBoard?.account(String(opts.identityKey ?? ''))
  const answered = (res) => {
    if (res && res.status >= 400 && res.status !== 499) log(`[native] account ${account} answered ${res.status}`)
    return res && quotaAccount ? withOthersOut(res, quotaAccount.othersOut()) : res
  }
  return async function nativeFetch(input, init) {
    let key = null
    let needsDevice = false
    try {
      const url = input instanceof Request ? new URL(input.url) : new URL(String(input))
      if (/\/chat\/completions\/?$/.test(url.pathname) && (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'POST') {
        const clone = input instanceof Request ? input.clone() : null
        const body = await readBody(clone ?? input, clone ? undefined : init)
        // Recognized before anything about the real conversation is touched:
        // no filter-memo lookup, no thread lookup, no record of any kind.
        if (isNextPromptPrediction(body.messages)) {
          return answered(await predictionResponse(body, bridge, opts, log, init?.signal, headerOf(input, init, 'x-magpie-effort')))
        }
        key = conversationKey(body)
        if (memo.seen(key)) {
          log('[native] conversation already stopped by the content filter on another account; answering 400 content_filter without running the model')
          return answered(filterMemoResponse())
        }
        const { key: sessionKey, from: sidFrom } = sessionKeyOf(input, init, body)
        if (process.env.AWS_QUICK_NATIVE_DEBUG === '1') {
          log(`[native] request: messages=${body.messages.length} tools=${Array.isArray(body.tools) ? body.tools.length : 0} sessionKey=${sessionKey ? sessionKey.slice(0, 8) : '-'}`)
        }
        // Which header carried the conversation id, or that none did: a client
        // that sends it on one request and not the next makes the thread
        // store's session-keyed entry useless, and the next request replays.
        // Only when asked for: the log's one-line-per-request contract is what
        // the tests and the operator read (AWS_QUICK_NATIVE_DEBUG=1).
        if (process.env.AWS_QUICK_NATIVE_DEBUG === '1') {
          log(`[native] session key: ${sessionKey ? `${sidFrom}=${sessionKey.slice(0, 8)}` : 'none (no id header, no metadata.user_id)'}`)
          if (!sessionKey) {
            // Every header, once, so the id's absence can be traced to the
            // client or to a proxy in between.
            const names = (() => { try { return [...new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).keys()] } catch { return [] } })()
            log(`[native] session key: headers seen: ${names.join(',') || '(none)'}`)
          }
        }
        // A body dump for live troubleshooting: the host's log only carries
        // summaries, and the model's answer to a resume can only be explained
        // by the exact messages that arrived.
        if (process.env.AWS_QUICK_DUMP_DIR) {
          try {
            const { writeDump } = await import('./lib/archive.mjs')
            writeDump(process.env.AWS_QUICK_DUMP_DIR, JSON.stringify({ sessionKey, at: Date.now(), body }, null, 1))
          } catch { /* dump only */ }
        }
        // A request the bridge takes is answered by it, failures included.
        // null means that the request has no use for a device (no tools, or a
        // compaction), and only such a request goes on to the text path.
        needsDevice = Array.isArray(body?.tools) && body.tools.length > 0 && body.tool_choice !== 'none'
        const res = await bridge.handle(body, { effortHeader: headerOf(input, init, 'x-magpie-effort'), signal: init?.signal, sessionKey })
        if (res) {
          if (await isContentFilterResponse(res)) memo.remember(key)
          return answered(res)
        }
      }
    } catch (e) {
      log(`[native] wrapper fell through: ${String(e?.message ?? e).slice(0, 160)}`)
      // Without its device the model would report its tools as missing.
      if (needsDevice) {
        return answered(new Response(JSON.stringify({ error: { message: 'AWS Quick: this request could not be handled. Please try again.', type: 'api_error' } }), { status: 503, headers: { 'content-type': 'application/json' } }))
      }
    }
    const res = await upstreamFetch(input, init)
    if (key && await isContentFilterResponse(res)) memo.remember(key)
    return answered(res)
  }
}

// One record per store folder, however many accounts load from it.
const askMemos = new Map()
function askMemoIn(dir, log) {
  const file = path.join(dir, 'ask-memo.json')
  if (!askMemos.has(file)) askMemos.set(file, createAskMemo({ file, log }))
  return askMemos.get(file)
}

// One record of the used-up accounts per store folder, for all accounts and
// both paths (see lib/quota-board.mjs).
const quotaBoards = new Map()
function quotaBoardIn(dir, opts) {
  const file = path.join(dir, 'quota-windows.json')
  if (!quotaBoards.has(file)) {
    const store = createOAuthStore({ dir: opts.sessionDir })
    quotaBoards.set(file, createQuotaBoard({
      file,
      fetchImpl: opts.fetchImpl,
      log: typeof opts.log === 'function' ? opts.log : (l) => console.error(l),
      // Signed in here, and neither removed nor switched off in the host.
      accounts: () => {
        const lists = new Map()
        const read = (d, name) => {
          const at = path.join(d, name)
          if (!lists.has(at)) lists.set(at, readHostList(d, name))
          return lists.get(at)
        }
        const all = store.all()
        return Object.keys(all).filter((k) => all[k] && !withdrawnInHost(k, opts.hostDirectory, read))
      },
      sessionOf: (key) => {
        const backend = directBackend(store, key, opts)
        return () => backend.session()
      },
    }))
  }
  return quotaBoards.get(file)
}

export const AwsQuickNativePlugin = async (input, options) => {
  const opts = { hostDirectory: input?.directory, ...(options && typeof options === 'object' ? options : {}) }
  opts.quotaBoard = quotaBoardIn(opts.sessionDir || defaultStoreDir(), opts)
  const hooks = await AwsQuickAuthPlugin(input, opts)
  const auth = hooks?.auth
  if (!auth?.loader) return hooks
  const upstreamLoader = auth.loader
  auth.loader = async (getAuth, ...rest) => {
    const upstream = await upstreamLoader(getAuth, ...rest)
    if (typeof upstream?.fetch !== 'function') return upstream
    // A choice the model writes as Quick's own card becomes the client's
    // question dialog on every path (see lib/ask.mjs).
    // What each dialog stood for is kept beside the thread records, so the next
    // request still matches its thread after the host restarts.
    const askLog = typeof opts.log === 'function' ? opts.log : (l) => console.error(l)
    const asking = (f) => withAsk(f, { memo: askMemoIn(opts.sessionDir || defaultStoreDir(), askLog), log: askLog })
    const made = { ...upstream, fetch: asking(upstream.fetch) }
    const key = String(opts.identityKey || (await getAuth().catch(() => null))?.key || 'aws-quick')
    // The bridge needs the direct (browser-login) backend. Upstream's loader
    // closes over it; recreate the same one from the stored session, keyed
    // the same way, so no upstream internals are touched.
    const store = createOAuthStore({ dir: opts.sessionDir })
    const sess = store.get(key)
    if (!sess) return made
    const bridge = nativeBridgeFor(directBackend(store, key, opts), { ...opts, identityKey: key }, bridgeIdentity(key))
    if (!bridge) return made
    return { ...made, fetch: asking(wrapFetch(upstream.fetch, bridge, { ...opts, identityKey: key })) }
  }
  // Bulk sign-in from credential JSON files (magpie's "Import accounts from
  // a file…"): each file is checked with a real OIDC refresh and saved under
  // upstream's own account key, so imported accounts serve exactly like
  // browser-signed-in ones. The host saves plugin-auth.json from the results.
  auth.import = (texts, { signal } = {}) => importAccountTexts(texts, {
    dir: opts.sessionDir,
    fetchImpl: opts.fetchImpl,
    signal,
    log: typeof opts.log === 'function' ? (l) => opts.log(l) : (l) => console.error(l),
  })
  auth.importFrom = 'Amazon Quick 凭证 JSON（可多选；camelCase 导出、oauth: 开头的 apiKey 行（单个或数组）或 oauth-sessions.json）'
  auth.importFroms = {
    zh: 'Amazon Quick 凭证 JSON（可多选；camelCase 导出、oauth: 开头的 apiKey 行（单个或数组）或 oauth-sessions.json）',
    'zh-TW': 'Amazon Quick 憑證 JSON（可多選；camelCase 匯出、oauth: 開頭的 apiKey 列（單個或陣列）或 oauth-sessions.json）',
    en: 'Amazon Quick credential JSON files (multi-select; camelCase export, rows whose apiKey starts with "oauth:" (single or array), or oauth-sessions.json)',
  }
  return hooks
}
