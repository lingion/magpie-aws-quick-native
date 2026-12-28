// The host roster: which plugin host processes run under one magpie, so a
// host magpie replaced can let go of the Quick connections the new host needs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHostRoster, hostRosterDir } from '../lib/host-roster.mjs'

const newDir = () => mkdtempSync(path.join(tmpdir(), 'host-roster-'))
// The pids of these tests are made up: every one of them is taken as running.
const allAlive = () => true

test('新宿主比旧宿主新，旧宿主被判成被替换', () => {
  const dir = newDir()
  const old = createHostRoster({ dir, pid: 4101, ppid: 900, startedAt: 1_000, isAlive: allAlive })
  const next = createHostRoster({ dir, pid: 4102, ppid: 900, startedAt: 2_000, isAlive: allAlive })
  old.announce()
  next.announce()
  assert.equal(old.retired(), true)
  assert.equal(next.retired(), false)
})

test('父进程不同的宿主互不影响，即使父进程都还活着', () => {
  const dir = newDir()
  const a = createHostRoster({ dir, pid: 4201, ppid: 901, startedAt: 1_000, isAlive: allAlive })
  const b = createHostRoster({ dir, pid: 4202, ppid: 902, startedAt: 2_000, isAlive: allAlive })
  a.announce()
  b.announce()
  assert.equal(a.retired(), false)
  assert.equal(b.retired(), false)
})

test('更新的那张卡片的进程已经不在时，旧宿主不被替换', () => {
  const dir = newDir()
  const old = createHostRoster({ dir, pid: 4301, ppid: 900, startedAt: 1_000, isAlive: allAlive })
  const gone = createHostRoster({ dir, pid: 4302, ppid: 900, startedAt: 2_000, isAlive: allAlive })
  old.announce()
  gone.announce()
  const reader = createHostRoster({ dir, pid: 4301, ppid: 900, startedAt: 1_000, now: () => 3_000, isAlive: (pid) => pid !== 4302 })
  assert.equal(reader.retired(), false)
})

test('判定为被替换之后保持为真，卡片消失也不改口', () => {
  const dir = newDir()
  const old = createHostRoster({ dir, pid: 4401, ppid: 900, startedAt: 1_000, isAlive: allAlive })
  const next = createHostRoster({ dir, pid: 4402, ppid: 900, startedAt: 2_000, isAlive: allAlive })
  old.announce()
  next.announce()
  assert.equal(old.retired(), true)
  const card = path.join(hostRosterDir(dir), '4402.json')
  writeFileSync(card, '{ broken')
  assert.equal(old.retired(), true)
})

test('announce 清掉 pid 已经不在的卡片，留下活着的', () => {
  const dir = newDir()
  const hosts = hostRosterDir(dir)
  mkdirSync(hosts, { recursive: true })
  writeFileSync(path.join(hosts, '4501.json'), JSON.stringify({ pid: 4501, ppid: 700, startedAt: 1 }))
  writeFileSync(path.join(hosts, '4502.json'), JSON.stringify({ pid: 4502, ppid: 700, startedAt: 1 }))
  const me = createHostRoster({ dir, pid: 4503, ppid: 900, startedAt: 5_000, isAlive: (pid) => pid === 4502 || pid === 4503 })
  me.announce()
  const names = readdirSync(hosts).sort()
  assert.deepEqual(names, ['4502.json', '4503.json'])
  assert.equal(JSON.parse(readFileSync(path.join(hosts, '4503.json'), 'utf8')).pid, 4503)
})

test('卡片文件损坏时按没有被替换处理', () => {
  const dir = newDir()
  const hosts = hostRosterDir(dir)
  mkdirSync(hosts, { recursive: true })
  writeFileSync(path.join(hosts, '4602.json'), 'not json at all')
  const old = createHostRoster({ dir, pid: 4601, ppid: 900, startedAt: 1_000, isAlive: allAlive })
  old.announce()
  assert.equal(old.retired(), false)
  assert.doesNotThrow(() => old.retired())
})

test('目录不可用时 announce 和 retired 都不抛出，按没有被替换处理', () => {
  const dir = newDir()
  const file = path.join(dir, 'not-a-directory')
  writeFileSync(file, 'x')
  const r = createHostRoster({ dir: file, pid: 4701, ppid: 900, isAlive: allAlive })
  assert.doesNotThrow(() => r.announce())
  assert.equal(r.retired(), false)
})

test('同一进程的两个名册实例得到同一张卡片', () => {
  const dir = newDir()
  const a = createHostRoster({ dir, pid: 4801, ppid: 900, startedAt: 1_000, now: () => 1_000, isAlive: allAlive })
  const b = createHostRoster({ dir, pid: 4801, ppid: 900, startedAt: 9_000, now: () => 1_000, isAlive: allAlive })
  a.announce()
  b.announce()
  const card = JSON.parse(readFileSync(path.join(hostRosterDir(dir), '4801.json'), 'utf8'))
  assert.equal(card.startedAt, 1_000, 'the card keeps the first instance\'s start time')
  assert.deepEqual(readdirSync(hostRosterDir(dir)), ['4801.json'])
  const old = createHostRoster({ dir, pid: 4802, ppid: 900, startedAt: 500, isAlive: allAlive })
  old.announce()
  assert.equal(old.retired(), true, 'a newer card of the same pid still counts')
  assert.equal(a.retired(), false)
})


// The cards carry when the process started, not when it announced: the older
// host may announce last (it opens its first device only when magpie hands it
// a request), and a random token says nothing about order.
test('新旧按进程启动时间比，不按 announce 的先后', () => {
  const dir = newDir()
  let clock = 100_000
  const now = () => clock
  const next = createHostRoster({ dir, pid: 7002, ppid: 900, now, startedAt: 5_000, isAlive: allAlive })
  const old = createHostRoster({ dir, pid: 7001, ppid: 900, now, startedAt: 1_000, isAlive: allAlive })
  // The new host gets a request first and announces first; the old one
  // announces when its first device opens, seconds later.
  next.announce()
  clock += 3_000
  old.announce()
  const cards = readdirSync(hostRosterDir(dir)).sort()
  assert.deepEqual(cards, ['7001.json', '7002.json'])
  const card = JSON.parse(readFileSync(path.join(hostRosterDir(dir), '7001.json'), 'utf8'))
  assert.equal(card.startedAt, 1_000, 'the card says when the process started')
  clock += 1_000
  assert.equal(old.retired(), true, 'the host started earlier is the replaced one, however late it announced')
  clock += 1_000
  assert.equal(next.retired(), false, 'the host that is serving now is not replaced')
})

test('反过来也一样：先启动的先 announce，后启动的仍算替换', () => {
  const dir = newDir()
  let clock = 100_000
  const now = () => clock
  const old = createHostRoster({ dir, pid: 7011, ppid: 900, now, startedAt: 1_000, isAlive: allAlive })
  old.announce()
  clock += 3_000
  const next = createHostRoster({ dir, pid: 7012, ppid: 900, now, startedAt: 5_000, isAlive: allAlive })
  next.announce()
  clock += 1_000
  assert.equal(old.retired(), true)
  clock += 1_000
  assert.equal(next.retired(), false)
})

test('启动时间相同的两张卡片谁也不被替换', () => {
  const dir = newDir()
  let clock = 100_000
  const now = () => clock
  const a = createHostRoster({ dir, pid: 7021, ppid: 900, now, startedAt: 7_000, isAlive: allAlive })
  const b = createHostRoster({ dir, pid: 7022, ppid: 900, now, startedAt: 7_000, isAlive: allAlive })
  a.announce()
  b.announce()
  clock += 1_000
  assert.equal(a.retired(), false)
  clock += 1_000
  assert.equal(b.retired(), false, 'a coin toss on a random token is not a reason to drop connections')
  clock += 10_000
  assert.equal(a.retired(), false)
  assert.equal(b.retired(), false)
})

test('同一进程的几个名册实例写同一个启动时间', () => {
  const dir = newDir()
  const a = createHostRoster({ dir, pid: 7031, ppid: 900, now: () => 1_000, startedAt: 4_242, isAlive: allAlive })
  const b = createHostRoster({ dir, pid: 7031, ppid: 900, now: () => 9_000, startedAt: 9_999, isAlive: allAlive })
  a.announce()
  b.announce()
  const card = JSON.parse(readFileSync(path.join(hostRosterDir(dir), '7031.json'), 'utf8'))
  assert.equal(card.startedAt, 4_242, 'the first instance\'s start time, as with the rest of the card')
})

test('名册目录在设备登记表根目录的 hosts 子目录，默认目录也在这里', () => {
  const dir = newDir()
  const r = createHostRoster({ dir, pid: 5001, ppid: 900, isAlive: allAlive })
  r.announce()
  assert.ok(existsSync(path.join(dir, 'hosts', '5001.json')))
  // Under the test runner the default root is this process's own, and the
  // cards still live in its `hosts` directory.
  assert.equal(path.basename(hostRosterDir()), 'hosts')
  assert.ok(hostRosterDir().startsWith(tmpdir()))
})

test('同一进程里第二个名册实例同样查到被替换', () => {
  const dir = newDir()
  let clock = 1_000
  const now = () => clock
  // One host process builds a roster per account (index.mjs): two instances
  // of the same (directory, pid) are one host and share one answer.
  const first = createHostRoster({ dir, pid: 5101, ppid: 900, now, startedAt: 1_000, isAlive: allAlive })
  const second = createHostRoster({ dir, pid: 5101, ppid: 900, now, startedAt: 1_000, isAlive: allAlive })
  first.announce()
  second.announce()
  assert.equal(first.retired(), false)
  clock += 1_000
  assert.equal(second.retired(), false)
  const next = createHostRoster({ dir, pid: 5102, ppid: 900, now, startedAt: 5_000, isAlive: allAlive })
  next.announce()
  clock += 1_000
  assert.equal(first.retired(), true)
  assert.equal(second.retired(), true, 'the second instance of the same host knows it was replaced')
})

test('同一进程里任何一个实例查到被替换，其余实例立刻为真', () => {
  const dir = newDir()
  let clock = 1_000
  const now = () => clock
  const first = createHostRoster({ dir, pid: 5111, ppid: 900, now, startedAt: 1_000, isAlive: allAlive })
  const second = createHostRoster({ dir, pid: 5111, ppid: 900, now, startedAt: 1_000, isAlive: allAlive })
  first.announce()
  second.announce()
  clock += 500
  createHostRoster({ dir, pid: 5112, ppid: 900, now, startedAt: 5_000, isAlive: allAlive }).announce()
  assert.equal(second.retired(), true)
  clock += 500
  assert.equal(first.retired(), true, 'the answer is the host\'s, not one instance\'s')
})

test('同一进程对同一目录每 250 毫秒最多扫一次，结论为真后不再扫', () => {
  const dir = newDir()
  let clock = 1_000
  let scans = 0
  const readDir = (d) => { scans++; return readdirSync(d) }
  const now = () => clock
  const a = createHostRoster({ dir, pid: 5121, ppid: 900, now, startedAt: 1_000, isAlive: allAlive, readDir })
  const b = createHostRoster({ dir, pid: 5121, ppid: 900, now, startedAt: 1_000, isAlive: allAlive, readDir })
  a.announce()
  b.announce()
  scans = 0
  a.retired()
  assert.equal(scans, 1, 'the first question scans')
  clock += 100
  a.retired()
  b.retired()
  a.retired()
  assert.equal(scans, 1, 'nothing rescans within the 250 ms window, whatever instance asks')
  clock += 150
  a.retired()
  assert.equal(scans, 2, 'the next window scans once')
  writeFileSync(path.join(hostRosterDir(dir), '5122.json'), JSON.stringify({ pid: 5122, ppid: 900, startedAt: 5_000 }))
  clock += 250
  assert.equal(a.retired(), true)
  assert.equal(b.retired(), true)
  const settled = scans
  clock += 10_000
  a.retired()
  b.retired()
  assert.equal(scans, settled, 'no scan once the host is known to be replaced')
})
