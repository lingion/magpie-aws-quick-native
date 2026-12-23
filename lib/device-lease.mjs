// Device leases shared by every plugin host process of one installation.
//
// magpie restarts its plugin host whenever a plugin updates, dozens of times a
// day, and lets the old host finish its calls while a new host takes the calls
// to come: for a while two hosts run at once, each with its own bridge. A
// device belongs to one session (see lib/device-binding.mjs), so both hosts
// compute the same device id for the same session. Without a shared table the
// new host's putOutpost replaced the registration the old host was in the
// middle of a turn on, and whichever host finished first unregistered the id
// under the other one. Every later call of the surviving thread came back with
// "has no connector id", and the model told the user that the computer had
// gone offline (2026-12-18 11:22, four seconds after "host starts").
//
// Three rules keep that from happening:
//   - An id is claimed here before it is registered. While another live host
//     holds it for a request, or is unregistering it, the claim is refused.
//   - An id another live host only keeps idle is handed over: the session moved
//     to this host, and the old host finds out when it closes the device (the
//     lease is no longer its own) and leaves the registration alone.
//   - Ids whose host died are handed to the next host, which unregisters them:
//     a device of a dead host still shows up in the account's tool list and is
//     a wrong device for every session that is left.
//
// The table is one JSON file per installation and account, changed under a
// directory lock (mkdir is atomic). Every step is synchronous and short; only
// the wait for the lock yields the event loop.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

// A lock older than this was left by a process that died while holding it.
const LOCK_STALE_MS = 5_000
const LOCK_TRIES = 200
const LOCK_POLL_MS = 10
// A lease not refreshed for this long is abandoned even if its pid is alive
// (a reused pid). Leases are refreshed whenever their device is used.
export const LEASE_STALE_MS = 6 * 60 * 60 * 1000

// Failed removals of one device before it is left alone.
const MAX_REMOVE_TRIES = 5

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
 * Leases for the devices of one bridge. `key` names the id space (the
 * identity and host id the device ids are built from); `owner` is unique per
 * bridge instance, so two bridges in one process do not take each other's
 * leases for their own.
 */
export function createDeviceLeases({ dir = defaultSlotDir(), key, owner, now = Date.now, isAlive = pidAlive } = {}) {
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
        if (i >= LOCK_TRIES) throw new Error('the device table is locked')
        await sleep(LOCK_POLL_MS)
      }
    }
    try {
      let table = {}
      try {
        const read = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (read && typeof read === 'object' && !Array.isArray(read)) table = read
      } catch {}
      const result = change(table)
      const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(table))
      fs.renameSync(tmp, file)
      return result
    } finally {
      try { fs.rmdirSync(lock) } catch {}
    }
  }

  return {
    owner: me,
    /**
     * Claims a device id before it is registered. Returns 'ok' when the id is
     * now this bridge's, 'live' while another live host generates a turn on
     * it, 'closing' while its unregister has not settled yet.
     */
    claim(id) {
      return locked((table) => {
        const lease = table[id]
        if (live(lease)) {
          if (lease.closing) return 'closing'
          if (lease.owner !== me && lease.live) return 'live'
        }
        // Live from the start: the request that claims it registers it, loads
        // the skill and may write the history before its own turn begins.
        table[id] = { owner: me, at: now(), live: true }
        return 'ok'
      })
    },
    /**
     * Marks an id as being unregistered. False when it is no longer this
     * bridge's: another host serves the session now, and unregistering the id
     * would take the device away from it.
     */
    beginClose(id) {
      return locked((table) => {
        if (table[id]?.owner !== me) return false
        table[id] = { owner: me, at: now(), closing: true }
        return true
      })
    },
    /** Gives an id back; an id another owner has taken over is left alone. */
    release(id) {
      return locked((table) => {
        if (table[id]?.owner === me) delete table[id]
      })
    },
    /**
     * Gives up on an id whose unregister failed: anyone may claim it, and the
     * next takeDead() hands it out again. Dropped after a few failures.
     */
    abandon(id) {
      return locked((table) => {
        const lease = table[id]
        if (lease?.owner !== me || !lease.closing) return
        const tries = (lease.tries ?? 0) + 1
        if (tries >= MAX_REMOVE_TRIES) delete table[id]
        else table[id] = { owner: '0:abandoned', at: now(), tries }
      })
    },
    /**
     * Marks a held id as in use; `isLive()` says whether a request holds it
     * now. False when the id is no longer this bridge's.
     */
    refresh(id, isLive = () => false) {
      return locked((table) => {
        const lease = table[id]
        if (lease?.owner !== me || lease.closing) return false
        lease.at = now()
        if (isLive()) lease.live = true
        else delete lease.live
        return true
      })
    },
    /**
     * Takes over the ids whose host is gone and returns them, marked as being
     * unregistered: the caller unregisters each one and releases it.
     */
    takeDead() {
      return locked((table) => {
        const dead = Object.keys(table).filter((id) => !live(table[id]))
        for (const id of dead) table[id] = { owner: me, at: now(), closing: true, tries: table[id]?.tries }
        return dead
      })
    },
    /** The table as stored, for diagnostics and tests. */
    read() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} }
    },
  }
}
