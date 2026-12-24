// Import spends the refresh token it checks, so whatever it decides afterwards,
// the rotated one must end up somewhere on disk.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionStore, keyForSession, maskAccount } from '../lib/oauth.mjs'
import { importAccountTexts } from '../lib/import.mjs'

const dirFor = () => mkdtempSync(join(tmpdir(), 'import-keeps-'))
const json = (status, body) => new Response(JSON.stringify(body), { status })
const file = (email, rt = 'rt-0') => JSON.stringify({ email, accessToken: 'a', refreshToken: rt, clientId: 'c', clientSecret: 'cs', issuerUrl: 'https://i.example', wsHost: 'ws.example' })
function vendor(email, onUserInfo) {
  return async (url, init) => {
    if (String(url).includes('well-known')) return json(404, {})
    if (String(url).includes('user-info')) { onUserInfo?.(); return json(200, { email }) }
    const { refreshToken } = JSON.parse(init.body)
    return json(200, { accessToken: 'at', refreshToken: `${refreshToken}-next`, expiresIn: 3600 })
  }
}

test('an email that differs only in case is the same account', async () => {
  const dir = dirFor()
  const [r] = await importAccountTexts([file('Someone@example.com')], { dir, fetchImpl: vendor('someone@example.com') })
  assert.equal(r.type, 'success')
  assert.equal(createSessionStore({ dir }).get(r.key).tokens.refresh_token, 'rt-0-next')
})

test('a credential that turns out to be another account is kept in a side file that imports', async () => {
  const dir = dirFor()
  const [r] = await importAccountTexts([file('one@example.com')], { dir, fetchImpl: vendor('two@example.com') })
  assert.equal(r.type, 'failed')
  assert.match(r.error, /mismatch/)
  assert.equal(createSessionStore({ dir }).list().length, 0)
  const names = readdirSync(dir).filter((n) => n.startsWith('unmatched-import-'))
  assert.equal(names.length, 1)
  assert.ok(r.error.includes(names[0]), 'the error names the file')
  const kept = join(dir, names[0])
  assert.equal(statSync(kept).mode & 0o777, 0o600)
  const [again] = await importAccountTexts([readFileSync(kept, 'utf8')], { dir, fetchImpl: vendor('two@example.com') })
  assert.equal(again.type, 'success')
  assert.equal(createSessionStore({ dir }).get(again.key).tokens.refresh_token, 'rt-0-next-next')
})

test('re-import stores a known account\'s rotated token before anything else', async () => {
  const dir = dirFor(); const store = createSessionStore({ dir })
  const key = keyForSession({ email: 'a@example.com' })
  store.set(key, { email: 'a@example.com', tokens: { refresh_token: 'rt-kept' }, tenant_url: '', ws_host: 'ws.example' })
  let during
  await importAccountTexts([file('a@example.com')], { dir, fetchImpl: vendor('a@example.com', () => { during = store.get(key).tokens.refresh_token }) })
  assert.equal(during, 'rt-kept-next')
})

test('a file saved with a byte-order mark imports from a folder', async () => {
  const folder = dirFor()
  writeFileSync(join(folder, 'a.json'), '\uFEFF' + file('a@example.com'))
  const [r] = await importAccountTexts([folder], { dir: dirFor(), fetchImpl: vendor('a@example.com') })
  assert.equal(r.type, 'success')
})

test('the import log does not spell out the account address', async () => {
  const logs = []
  await importAccountTexts([file('someone@example.com')], { dir: dirFor(), fetchImpl: vendor('someone@example.com'), log: (l) => logs.push(l) })
  assert.ok(logs.join('\n').includes('s***@example.com'), logs.join('\n'))
  assert.ok(!logs.join('\n').includes('someone@'))
  assert.equal(maskAccount('arn:aws:quicksight:us-east-1:1:user/default/fake.person@example.com'), 'arn:aws:quicksight:us-east-1:1:user/default/f***@example.com')
})
