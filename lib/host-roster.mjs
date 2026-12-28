// Which plugin host processes run under one magpie.
//
// magpie starts a new plugin host when the old one stops answering (a plugin
// directory read that timed out, an update) and lets the old host finish the
// requests it already has. Quick allows five open connections per account and
// the old host's devices stay registered and connected until it is killed, so
// for a minute or more every session the old host held waits on a connection
// the new host needs; the new host's own registration was refused with "Too
// many active connections. Maximum allowed: 5" 165 times in two logs.
//
// The old host cannot be told that it was replaced, and the plugin must not
// read the host's stdin (that is magpie's channel to it). Each host therefore
// leaves a small card, <dir>/<pid>.json, with its own pid, its parent's pid
// and when its process started, and reads the other cards: a card with the
// same parent, a different pid, a live pid and a later start means this host
// was replaced, and what it holds for sessions nobody reads any more is not
// needed. Comparing the parent keeps two magpie installations, or the
// isolated test server, from replacing each other's hosts. Two cards with the
// same start time replace nobody: a random tie-breaker would drop the
// connections of whichever host lost the coin toss.
//
// Every error is swallowed: a roster that cannot be read says nothing was
// replaced, and the hosts behave as they did before this file existed.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { defaultSlotDir, pidAlive } from './device-lease.mjs'

// Whether this process is a test run, from the values it is given. A test run
// gets no roster at all (see createNativeBridge): a card written here is a file
// left in the directory a running plugin host reads, and one per test process
// in a root nobody cleans up.
//
//   - `NODE_TEST_CONTEXT` is set by `node --test` in every test process.
//   - `NODE_ENV=test` alone is not enough: a real host may carry it, and the
//     fix would then quietly not work. The entry script has to be a test file
//     too. Under Bun, `Bun.main` is the test file the running test came from
//     (measured with `bun test ./test/`: every test file reported itself),
//     while `process.argv[1]` is only ever the first test file of the run.
export function isTestRun({ env = process.env, argv = process.argv, bunMain = globalThis.Bun?.main } = {}) {
  if (env.NODE_TEST_CONTEXT) return true
  if (env.NODE_ENV !== 'test') return false
  const entries = [bunMain, argv?.[1]].filter((v) => typeof v === 'string' && v)
  return entries.some((entry) => /\.test\.[cm]?jsx?$/.test(String(entry).split(/[?#]/)[0]))
}

// The directory of the cards, next to the device tables of the same root. A
// name of 16 hex digits is a device table; "hosts" never is.
export const hostRosterDir = (dir = defaultSlotDir()) => path.join(dir, 'hosts')

// One card per process: every bridge of a host, and a host that announces
// again, is the same host with the same start time.
const cards = new Map()
// How often one process reads the roster directory: once per this many
// milliseconds, for every bridge and every request that asks. The host is
// slow and the disk may be full when this matters; a read per bridge per
// second (twenty accounts) is not worth it.
const SCAN_EVERY_MS = 250
function cardFor({ dir, pid, ppid, startedAt, isAlive, readDir }) {
  const key = `${path.resolve(dir)}\n${pid}`
  let state = cards.get(key)
  if (!state) {
    const card = { pid, ppid, startedAt }
    // What this host is: its card, whether it was found replaced, and when the
    // roster was last read. Every roster instance of this (directory, pid)
    // shares this one object, so they agree on all three. The card keeps the
    // first instance's start time, whichever bridge asked first.
    state = { card, replaced: false, scannedAt: -Infinity }
    cards.set(key, state)
  }
  const { card } = state
  // Strictly later: a host that started in the same millisecond replaces
  // nobody. A card without a start time (written by an older version, or
  // damaged) says nothing about order and is not a reason to drop anything.
  const later = (o) => Number.isFinite(o.startedAt) && o.startedAt > card.startedAt
  const readCard = (file) => {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!c || typeof c !== 'object') throw new Error('not a card')
    if (!Number.isInteger(c.pid) || !Number.isInteger(c.ppid) || !Number.isFinite(c.startedAt)) throw new Error('not a card')
    return c
  }
  return {
    state,
    write() {
      const file = path.join(dir, `${card.pid}.json`)
      const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(card))
      fs.renameSync(tmp, file)
    },
    /** A card of a live host with the same parent, that started later than this one. */
    replaced() {
      for (const name of readDir(dir)) {
        const m = /^(\d+)\.json$/.exec(name)
        if (!m) continue
        const pid = Number(m[1])
        if (pid === card.pid) continue
        let other
        try { other = readCard(path.join(dir, name)) } catch { continue }
        if (other.pid !== pid || other.ppid !== card.ppid) continue
        if (!later(other)) continue
        if (isAlive(pid)) return true
      }
      return false
    },
    /** Cards of pids that are gone. A card this process wrote is kept. */
    prune() {
      for (const name of readDir(dir)) {
        const m = /^(\d+)\.json$/.exec(name)
        if (!m) continue
        const pid = Number(m[1])
        if (pid === card.pid) continue
        try {
          const other = readCard(path.join(dir, name))
          if (other.pid === pid && !isAlive(pid)) fs.rmSync(path.join(dir, name), { force: true })
        } catch { /* damaged or half-written: left for its own host */ }
      }
    },
  }
}

/**
 * This host's card in the roster. `announce()` writes it (and clears the cards
 * of hosts that are gone); `retired()` says whether a host magpie started
 * later than this one, under the same magpie, is running now. Once it says
 * yes it keeps saying yes.
 */
export function createHostRoster({ dir = defaultSlotDir(), pid = process.pid, ppid = process.ppid, now = Date.now, startedAt = Math.round(Date.now() - process.uptime() * 1000), isAlive = pidAlive, readDir = fs.readdirSync } = {}) {
  // `dir` is the root the device tables live under; the cards sit in `hosts`.
  const { state, ...own } = cardFor({ dir: hostRosterDir(dir), pid, ppid, startedAt, isAlive, readDir })
  let announced = false
  return {
    announce() {
      if (announced) return
      announced = true
      try { fs.mkdirSync(hostRosterDir(dir), { recursive: true }) } catch {}
      try { own.prune() } catch {}
      try { own.write() } catch {}
    },
    retired() {
      if (state.replaced) return true
      // One scan per window for the whole host, whichever bridge asks.
      const at = now()
      if (state.scannedAt !== -Infinity && at - state.scannedAt < SCAN_EVERY_MS) return state.replaced
      state.scannedAt = at
      try { state.replaced = own.replaced() } catch { state.replaced = false }
      return state.replaced
    },
  }
}
