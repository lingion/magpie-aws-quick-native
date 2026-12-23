// Device leases shared across the plugin host processes of one installation.
// magpie runs the old host and the new host at once while a plugin updates,
// and both compute the same device id for the same session; without the table
// one unregistered the other's live device (2026-12-18 11:22, the user's
// "调了一堆说设备离线").
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDeviceLeases, LEASE_STALE_MS } from '../lib/device-lease.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'device-lease-'))
const pair = (extra = {}) => {
  const dir = tmp()
  return ['a', 'b'].map((n) => createDeviceLeases({ dir, key: 'k', owner: `${process.pid}:${n}`, ...extra }))
}

test('a device another live host generates on is never taken', async () => {
  const [a, b] = pair()
  assert.equal(await a.claim('dev'), 'ok')
  await a.refresh('dev', () => true)
  assert.equal(await b.claim('dev'), 'live')
  assert.equal(await b.claim('other'), 'ok', 'only that device is refused')
})

test('an idle device moves to the host that asks, and the old host may not unregister it', async () => {
  const [a, b] = pair()
  await a.claim('dev')
  await a.refresh('dev', () => true)
  await a.refresh('dev', () => false)
  assert.equal(await b.claim('dev'), 'ok')
  assert.equal(await a.beginClose('dev'), false)
  await a.refresh('dev', () => true)
  await a.release('dev')
  assert.equal(await b.beginClose('dev'), true, 'the old host changed nothing about the new lease')
})

test('a device being unregistered is refused until the unregister settles', async () => {
  const [a, b] = pair()
  await a.claim('dev')
  await a.beginClose('dev')
  await a.refresh('dev', () => true)
  assert.equal(await b.claim('dev'), 'closing')
  assert.equal(await a.claim('dev'), 'closing', 'the same bridge waits too')
  await a.release('dev')
  assert.equal(await b.claim('dev'), 'ok')
})

test('devices of a dead host are handed out once, to be unregistered', async () => {
  const dir = tmp()
  const isAlive = (pid) => pid === process.pid
  const dead = createDeviceLeases({ dir, key: 'k', owner: '999999:a', isAlive })
  const one = createDeviceLeases({ dir, key: 'k', owner: `${process.pid}:b`, isAlive })
  const two = createDeviceLeases({ dir, key: 'k', owner: `${process.pid}:c`, isAlive })
  await dead.claim('left')
  await one.claim('mine')
  assert.deepEqual(await one.takeDead(), ['left'])
  assert.deepEqual(await two.takeDead(), [])
  assert.equal(await two.claim('left'), 'closing')
})

test('a lease not refreshed for LEASE_STALE_MS is abandoned even if its pid is alive', async () => {
  const dir = tmp()
  const t = 1_000_000
  const old = createDeviceLeases({ dir, key: 'k', owner: `${process.pid}:a`, now: () => t, isAlive: () => true })
  const fresh = createDeviceLeases({ dir, key: 'k', owner: `${process.pid}:b`, now: () => t + LEASE_STALE_MS + 1, isAlive: () => true })
  await old.claim('dev')
  await old.refresh('dev', () => true)
  assert.equal(await fresh.claim('dev'), 'ok')
})
