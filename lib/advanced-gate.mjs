// Which accounts are known not to serve advanced (#23).
//
// A plan without advanced answers an advanced turn with "Something went
// wrong"; the request is then sent again as smart. That conclusion used to
// live in memory only. The host restarts whenever the system proxy changes (53
// times on 2026-12-23), so every restart asked for advanced again — and when an
// old advanced thread of the conversation was still on record, the request
// first went there, sent it every tool result it had missed and waited out the
// turn before it was refused (live 2026-12-23 14:54 and 15:12: 96 s each time).
//
// The conclusion is kept in a small file next to the session records, shared by
// the native bridge, the text path and an old and a new host running at once.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { accountFingerprint, withFileLock } from './sessions.mjs'

// The refusal is also Quick's sentence for a passing fault, and a plan can be
// upgraded, so advanced is asked for again after this long.
export const ADVANCED_RETRY_MS = 6 * 60 * 60_000
// An account that has served advanced before is not judged by one refusal: it
// loses advanced only when it is still refused this much later, with no
// advanced answer in between.
export const FAULT_MS = 10 * 60_000
// A served account's date is written again only once it is this old.
const SERVED_EVERY_MS = 24 * 60 * 60_000
// What nobody has confirmed for this long is dropped from the file.
const FORGET_MS = 30 * 24 * 60 * 60_000
const LOCK_WAIT_MS = 50
const RETRY_MS = 50
// Times by account: advanced refused; refused once though it served before;
// last known to have served.
const KINDS = ['refused', 'doubted', 'served']

/** `file` omitted: what is learned lasts as long as this object. */
export function createAdvancedGate({ file, account = 'local', now = Date.now } = {}) {
  const key = accountFingerprint(account)
  let unsaved = null // this account's row while it is not on disk
  let retry = null

  const read = () => {
    let db
    try { db = JSON.parse(readFileSync(file, 'utf8')) } catch { /* none yet, or broken */ }
    return Object.fromEntries(KINDS.map((kind) => [kind, Object.fromEntries(
      Object.entries(db?.[kind] && typeof db[kind] === 'object' ? db[kind] : {}).filter(([, at]) => Number.isFinite(at) && now() - at < FORGET_MS),
    )]))
  }
  const rowOf = (db) => Object.fromEntries(KINDS.map((kind) => [kind, db[kind][key]]))
  const current = () => unsaved ?? (file ? rowOf(read()) : {})
  // `next` sees the row as it is under the lock: another host may have moved it.
  const change = (next) => {
    let row
    try {
      if (!file) throw new Error('memory only')
      withFileLock(`${file}.lock`, () => {
        const db = read()
        row = next(unsaved ?? rowOf(db))
        for (const kind of KINDS) {
          if (row[kind] === undefined) delete db[kind][key]
          else db[kind][key] = row[kind]
        }
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(`${file}.tmp`, JSON.stringify(db))
        renameSync(`${file}.tmp`, file)
      }, { waitMs: LOCK_WAIT_MS })
      unsaved = null
    } catch (err) {
      row = next(current())
      unsaved = row
      // This runs on the request path, so a held lock is not waited out here.
      if (err?.code === 'ELOCKED') retry ??= setTimeout(() => { retry = null; if (unsaved) change((kept) => kept) }, RETRY_MS)
    }
    return row
  }

  return {
    /**
     * Whether an advanced request goes out as smart. Once the conclusion is
     * old, only a new conversation asks for advanced again: a refusal there
     * costs seconds, while a running conversation would send its tool results
     * to a turn that is about to be refused.
     */
    useSmart(continuing) {
      const at = current().refused
      if (at === undefined) return false
      const age = now() - at
      return continuing || (age >= 0 && age < ADVANCED_RETRY_MS)
    },
    /** advanced was refused and smart then answered. Returns whether the account is now sent smart. */
    refused() {
      return change((row) => {
        if (row.served === undefined || now() - row.doubted >= FAULT_MS) return { refused: now() }
        return { served: row.served, doubted: row.doubted ?? now() }
      }).refused !== undefined
    },
    /** advanced answered. */
    served() {
      const row = current()
      const age = now() - row.served
      if (row.refused === undefined && row.doubted === undefined && age >= 0 && age < SERVED_EVERY_MS) return
      change(() => ({ served: now() }))
    },
  }
}
