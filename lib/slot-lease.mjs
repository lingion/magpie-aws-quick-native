// Device slot leases shared by every plugin host process of one installation.
//
// magpie restarts its plugin host whenever a plugin updates, dozens of times a
// day, and lets the old host finish its calls while a new host takes the calls
// to come: for a while two hosts run at once, each with its own bridge. Device
// ids are deterministic (identity, the host's device id, the slot), so the new
// host's first thread took slot 0 while a thread of the old host was still in
// the middle of a turn on it. The new putOutpost replaced the old device's
// registration, and whichever host finished first unregistered the id under
// the other one. Every later call of the surviving thread came back with
// "has no connector id", and the model told the user that the computer had
// gone offline (2026-12-18 11:22, four seconds after "host starts").
//
// A slot is taken in this table before its id is registered and given back
// once its unregister has settled, so two live hosts never share an id. Ids
// stay deterministic per slot: a crash still leaves at most one stale
// registration per slot, and the next registration of that slot replaces it.
//
// The table is one JSON file per installation and account, changed under a
// directory lock (mkdir is atomic). Every step is synchronous and short; only
// the wait for the lock yields the event loop.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

// More than one host's worth of slots: an old host can still hold all of its
// own while the new host opens devices.
export const MAX_SLOTS = 16
// A lock older than this was left by a process that died while holding it.
const LOCK_STALE_MS = 5_000
const LOCK_TRIES = 200
const LOCK_POLL_MS = 10
// A lease not refreshed for this long is abandoned even if its pid is alive
// (a reused pid). Leases are refreshed whenever their device is used.
export const LEASE_STALE_MS = 6 * 60 * 60 * 1000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const defaultSlotDir = () => path.join(os.tmpdir(), 'magpie-aws-quick-native', 'slots')

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

/**
 * Leases for the device slots of one bridge. `key` names the id space (the
 * identity and host id the device ids are built from); `owner` is unique per
 * bridge instance, so two bridges in one process do not take each other's
 * leases for their own.
 */
export function createSlotLeases({ dir = defaultSlotDir(), key, owner, now = Date.now, isAlive = pidAlive } = {}) {
  const me = owner || `${process.pid}:${crypto.randomUUID()}`
  const base = path.join(dir, crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16))
  const file = path.join(base, 'slots.json')
  const lock = path.join(base, 'slots.lock')
  const pidOf = (lease) => Number(String(lease?.owner ?? '').split(':')[0])
  const live = (lease) => !!lease && isAlive(pidOf(lease)) && now() - Number(lease.at || 0) < LEASE_STALE_MS

  async function locked(change) {
    fs.mkdirSync(base, { recursive: true })
    for (let i = 0; ; i++) {
      try {
        fs.mkdirSync(lock)
        break
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e
        let stale = false
        try { stale = now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS } catch {}
        if (stale) {
          try { fs.rmdirSync(lock) } catch {}
          continue
        }
        if (i >= LOCK_TRIES) throw new Error('the device slot table is locked')
        await sleep(LOCK_POLL_MS)
      }
    }
    try {
      let slots = {}
      try {
        const read = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (read && typeof read === 'object' && !Array.isArray(read)) slots = read
      } catch {}
      const result = change(slots)
      const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(slots))
      fs.renameSync(tmp, file)
      return result
    } finally {
      try { fs.rmdirSync(lock) } catch {}
    }
  }

  return {
    owner: me,
    /** Takes the lowest slot that is not in `skip` and not leased by a live owner. */
    acquire(skip = new Set()) {
      return locked((slots) => {
        for (let s = 0; s < MAX_SLOTS; s++) {
          if (skip.has(s)) continue
          const lease = slots[s]
          if (lease && (lease.owner === me || live(lease))) continue
          slots[s] = { owner: me, at: now() }
          return s
        }
        throw new Error(`all ${MAX_SLOTS} device slots are leased`)
      })
    },
    /** Gives a slot back; a slot another owner has taken over is left alone. */
    release(slot) {
      return locked((slots) => {
        if (slots[slot]?.owner === me) delete slots[slot]
      })
    },
    /** Marks a held slot as still in use. */
    refresh(slot) {
      return locked((slots) => {
        if (slots[slot]?.owner === me) slots[slot].at = now()
      })
    },
    /** The table as stored, for diagnostics and tests. */
    read() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} }
    },
  }
}
