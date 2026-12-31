// Which accounts are out of quota, and until when: one record for every
// account of a store folder, shared by the native bridge and the text path.
//
// The gateway asks every account in turn, on every request, also while they
// all rest. An account that has to find out again costs 3 to 4 s (websocket,
// refused turn, usage lookup). With all accounts out (2026-12-31) one request
// took minutes, the clients left first, and nobody was told why. So:
//  - an account inside its window refuses at once;
//  - once two accounts were refused, the usage of all others is looked up at
//    the same time, before the gateway gets to them;
//  - the windows are kept in a file, for the next host process.
// Only a usage reading, or a refused turn of the account itself, sets a
// window. A lookup that fails says nothing about the account.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { accountFingerprint, withFileLock } from './sessions.mjs'
import { exhaustionKind, exhaustionMinutes } from './handler.mjs'
import { profileUsage } from './usage.mjs'

const MINUTE = 60_000
// A lookup is one small call; a hung one is given up after this long.
const PROBE_MS = 10_000
// How long a request waits for the lookup of its own account.
const WAIT_MS = 4_000
// After one such wait ran out, no request waits for this long: with many
// accounts, one unreachable service would otherwise cost WAIT_MS for each.
const NO_WAIT_MS = MINUTE
// Two accounts refused within this time: the others are looked up as well.
const REFUSALS_MS = 2 * MINUTE
// A reading that found quota left, and a failed lookup, are not repeated sooner.
const FRESH_MS = 10 * MINUTE
const AT_ONCE = 12
const SAVE_MS = 50

/** The account's name in the record; the same one the thread records carry. */
export const quotaAccountId = (key) => accountFingerprint(`aws-quick-native|${key}`)

// Session buckets refill all the time and a reading can be wrong, so a running
// window is checked again: short ones soon, month-long ones every half hour.
const recheckMs = (left) => Math.min(30 * MINUTE, Math.max(3 * MINUTE, left / 10))

/**
 * @param accounts  keys of all accounts that may be asked
 * @param sessionOf key → function returning the account's live session
 */
export function createQuotaBoard({ file, accounts = () => [], sessionOf, fetchImpl, probe, now = Date.now, log = () => {} } = {}) {
  const lookUp = probe ?? ((getSession, signal) => profileUsage(getSession, { fetchImpl, signal }))
  const rows = new Map() // id → { until, probedAt, kind }; until 0: quota was left at probedAt
  const triedAt = new Map() // id → when its last lookup began
  const jobs = new Map() // id → lookup waiting or under way
  const sessions = new Map() // key → getSession, of the accounts in use here
  const queue = []
  let running = 0
  let refusals = [] // { id, at }
  let noWaitUntil = 0
  let saving = null

  const readFile = () => {
    let db
    try { db = JSON.parse(readFileSync(file, 'utf8')) } catch { /* none yet, or broken */ }
    const from = db?.accounts && typeof db.accounts === 'object' ? db.accounts : {}
    return Object.entries(from).filter(([, r]) => Number.isFinite(r?.until) && Number.isFinite(r?.probedAt) && r.probedAt <= now() + MINUTE)
  }
  const adopt = () => {
    for (const [id, r] of readFile()) {
      if (r.probedAt > (rows.get(id)?.probedAt ?? 0)) rows.set(id, { until: r.until, probedAt: r.probedAt, kind: typeof r.kind === 'string' ? r.kind : 'usage' })
    }
  }
  if (file) adopt()

  function save() {
    saving = null
    try {
      withFileLock(`${file}.lock`, () => {
        adopt() // another host process may have read an account later
        for (const [id, r] of rows) if (r.until <= now() && now() - r.probedAt > FRESH_MS) rows.delete(id)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(`${file}.tmp`, JSON.stringify({ accounts: Object.fromEntries(rows) }))
        renameSync(`${file}.tmp`, file)
      }, { waitMs: SAVE_MS })
    } catch (e) {
      if (e?.code === 'ELOCKED') saveSoon()
    }
  }
  function saveSoon() { if (file) saving ??= setTimeout(save, SAVE_MS) }

  function setRow(id, row) { rows.set(id, row); saveSoon() }
  const windowOf = (id) => { const r = rows.get(id); return r && r.until > now() ? r : null }
  function due(id) {
    if (jobs.has(id)) return false
    const row = rows.get(id)
    const age = now() - Math.max(row?.probedAt ?? 0, triedAt.get(id) ?? 0)
    return age >= (windowOf(id) ? recheckMs(row.until - now()) : FRESH_MS)
  }

  function read(job, usage) {
    if (!usage || usage.error || !(usage.session || usage.monthly)) return
    const { id } = job
    const at = now()
    const mins = exhaustionMinutes(usage)
    job.found = mins > 0 ? 'out' : 'left'
    if (mins > 0) {
      if (!windowOf(id) || job.refused) log(`[quota] account ${id}: out of quota (${exhaustionKind(usage)}), refusing at once for ~${Math.ceil(mins)}min`)
      setRow(id, { until: at + mins * MINUTE, probedAt: at, kind: exhaustionKind(usage) })
    } else if (job.refused) {
      // The buckets look fine, so the limit was something else: a short rest.
      setRow(id, { until: at + 5 * MINUTE, probedAt: at, kind: 'usage' })
      log(`[quota] account ${id}: refused for usage, but its buckets have capacity; resting 5min`)
    } else {
      if (windowOf(id)) log(`[quota] account ${id}: buckets have capacity again; it serves`)
      setRow(id, { until: 0, probedAt: at, kind: 'usage' })
    }
  }

  async function run(job) {
    running++
    job.started = true
    triedAt.set(job.id, now())
    let timer
    try {
      const getSession = sessions.get(job.key) ?? sessionOf?.(job.key)
      if (getSession) {
        const late = new Promise((resolve) => { timer = setTimeout(resolve, PROBE_MS) })
        read(job, await Promise.race([lookUp(getSession, AbortSignal.timeout(PROBE_MS)), late]))
      }
    } catch { /* a failed lookup says nothing */ }
    clearTimeout(timer)
    jobs.delete(job.id)
    running--
    job.settle()
    pump()
  }
  function pump() { while (running < AT_ONCE && queue.length) run(queue.shift()) }
  /** `first`: the account a request is waiting on; it does not queue. */
  function ask(key, { first = false, refused = false } = {}) {
    const id = quotaAccountId(key)
    let job = jobs.get(id)
    if (!job) {
      job = { id, key }
      job.done = new Promise((resolve) => { job.settle = resolve })
      jobs.set(id, job)
      queue.push(job)
    }
    if (refused) job.refused = true
    if (first && !job.started) {
      queue.splice(queue.indexOf(job), 1)
      run(job)
    }
    return job
  }
  function sweep(which) {
    let keys = []
    try { keys = accounts() } catch { /* the sign-ins cannot be read now */ }
    const asked = keys.filter((key) => { const id = quotaAccountId(key); return which(id) && due(id) })
    const looked = asked.map((key) => ask(key))
    pump()
    return looked
  }
  /** Says what a look at all the accounts found, once every one is back. */
  async function report(looked) {
    await Promise.all(looked.map((job) => job.done))
    const count = (found) => looked.filter((job) => job.found === found).length
    log(`[quota] looked up ${looked.length} more accounts: ${count('out')} out of quota, ${count('left')} with quota left, ${count(undefined)} could not be read`)
  }

  async function wait(job, signal) {
    if (signal?.aborted || now() < noWaitUntil) return
    let timer
    let leave
    const late = new Promise((resolve) => { timer = setTimeout(() => { noWaitUntil = now() + NO_WAIT_MS; resolve() }, WAIT_MS) })
    const gone = new Promise((resolve) => { leave = resolve; signal?.addEventListener('abort', leave, { once: true }) })
    await Promise.race([job.done, late, gone])
    clearTimeout(timer)
    signal?.removeEventListener('abort', leave)
  }

  /** The window the account is in, or null: { until, kind }. */
  async function left(key, signal, getSession) {
    if (getSession) sessions.set(key, getSession)
    const id = quotaAccountId(key)
    if (windowOf(id) && due(id)) {
      ask(key, { first: true })
      // The gateway goes on to the other accounts: theirs are checked now too.
      sweep((other) => !!windowOf(other))
    }
    if (jobs.has(id)) await wait(ask(key, { first: true }), signal)
    const row = windowOf(id)
    return row && { until: row.until, kind: row.kind }
  }

  /** A turn of the account was refused for quota. Resolves to its window. */
  async function mark(key, getSession) {
    if (getSession) sessions.set(key, getSession)
    const id = quotaAccountId(key)
    const at = now()
    const row = windowOf(id)
    setRow(id, { until: Math.max(row?.until ?? 0, at + 15 * MINUTE), probedAt: at, kind: row?.kind ?? 'usage' })
    const job = ask(key, { first: true, refused: true })
    refusals = [...refusals.filter((r) => r.id !== id && at - r.at < REFUSALS_MS), { id, at }]
    if (refusals.length > 1) {
      const looked = sweep(() => true)
      if (looked.length) {
        log(`[quota] ${refusals.length} accounts refused for usage; looking up ${looked.length} more at once`)
        report(looked)
      }
    }
    await job.done
    const known = windowOf(id)
    return known && { until: known.until, kind: known.kind }
  }

  /** When the window of the account with this fingerprint ends; 0: none. */
  const untilOf = (id) => windowOf(id)?.until ?? 0

  /**
   * The other accounts that are out: { count, until }, with the time the first
   * of them is back. Null when none is known to be out, or one has quota left.
   * A 'usage' row ends when the account is asked again, not when it is back.
   */
  function othersOut(key) {
    let keys = []
    try { keys = accounts() } catch { /* the sign-ins cannot be read now */ }
    const self = quotaAccountId(key)
    const others = [...new Set(keys.map(quotaAccountId))].filter((id) => id !== self && rows.has(id))
    const windows = others.map(windowOf)
    const ends = windows.filter((w) => w && w.kind !== 'usage').map((w) => w.until)
    return ends.length && windows.every(Boolean) ? { count: windows.length, until: Math.min(...ends) } : null
  }

  /** The board as one account sees it. */
  return {
    account: (key) => ({
      othersOut: () => othersOut(key),
      left: (signal, getSession) => left(key, signal, getSession),
      mark: (getSession) => mark(key, getSession),
      untilOf,
    }),
  }
}
