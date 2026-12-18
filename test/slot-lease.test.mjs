// Device slot leases shared across the plugin host processes of one
// installation. magpie runs the old host and the new host at once while a
// plugin updates; without the table both hosts took slot 0, registered the
// same device id, and one unregistered the other's live device (2026-12-18
// 11:22, the user's "调了一堆说设备离线").
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSlotLeases, MAX_SLOTS, LEASE_STALE_MS } from '../lib/slot-lease.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'slot-lease-'))

test('two live hosts on one installation lease different slots', async () => {
  const dir = tmp()
  const a = createSlotLeases({ dir, key: 'acct|host-a', owner: `${process.pid}:a` })
  const b = createSlotLeases({ dir, key: 'acct|host-a', owner: `${process.pid}:b` })
  const sa = await a.acquire()
  const sb = await b.acquire()
  assert.notEqual(sa, sb, 'a second host never takes the slot the first host holds')
  assert.equal(sa, 0)
  assert.equal(sb, 1)
})

test('a released slot is reused and a live lease is never taken', async () => {
  const dir = tmp()
  const a = createSlotLeases({ dir, key: 'k', owner: `${process.pid}:a` })
  const b = createSlotLeases({ dir, key: 'k', owner: `${process.pid}:b` })
  const sa = await a.acquire()
  assert.equal(sa, 0)
  assert.equal(await b.acquire(), 1, 'live lease is not taken')
  await a.release(sa)
  assert.equal(await b.acquire(new Set([1])), 0, 'released slot is free again')
})

test('a lease whose process died is reclaimed', async () => {
  const dir = tmp()
  const dead = createSlotLeases({ dir, key: 'k', owner: '999999:a', isAlive: () => false })
  const live = createSlotLeases({ dir, key: 'k', owner: `${process.pid}:b`, isAlive: (pid) => pid === process.pid })
  const sd = await dead.acquire()
  assert.equal(sd, 0)
  assert.equal(await live.acquire(), 0, 'a lease held by a dead pid does not block the slot')
})

test('a lease not refreshed for LEASE_STALE_MS is reclaimed', async () => {
  const dir = tmp()
  let t = 1_000_000
  const old = createSlotLeases({ dir, key: 'k', owner: `${process.pid}:a`, now: () => t, isAlive: () => true })
  const fresh = createSlotLeases({ dir, key: 'k', owner: `${process.pid}:b`, now: () => t + LEASE_STALE_MS + 1, isAlive: () => true })
  assert.equal(await old.acquire(), 0)
  assert.equal(await fresh.acquire(), 0, 'a stale lease is abandoned even if its pid is alive')
})

test('the table stops at MAX_SLOTS instead of handing out one slot twice', async () => {
  const dir = tmp()
  const host = createSlotLeases({ dir, key: 'k', owner: `${process.pid}:a` })
  const taken = new Set()
  for (let i = 0; i < MAX_SLOTS; i++) taken.add(await host.acquire(taken))
  assert.equal(taken.size, MAX_SLOTS)
  await assert.rejects(() => host.acquire(taken), /all \d+ device slots are leased/)
})
