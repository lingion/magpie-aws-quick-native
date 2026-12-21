// Every mode the plugin lists carries a label of its own.
//
// A mode returned with an empty name is listed by its bare id, and beside
// modes that have names it reads as if it were not one of them: Claude Code's
// picker offered fast, balanced and smart of the four (live, 2026-12-21), and
// a list that shows two of four looks like the other two are gone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AwsQuickNativePlugin } from '../index.mjs'
import { AGENT_MODES } from '../lib/translate.mjs'

const plugin = async () => (await AwsQuickNativePlugin({ directory: '/tmp', worktree: '/tmp' }, {})).provider

test('all four modes are listed, each with its own label', async () => {
  const provider = await plugin()
  const models = await provider.models({ models: {} }, { auth: { type: 'api', key: 'aws-quick-local' } })
  assert.deepEqual(Object.keys(models).sort(), [...AGENT_MODES].sort())
  for (const mode of AGENT_MODES) {
    const name = models[mode]?.name
    assert.equal(typeof name, 'string', `${mode} must have a name`)
    assert.ok(name.trim().length > 0, `${mode} must not be listed by a blank name`)
    assert.notEqual(name, mode, `${mode} must not be listed by its bare id`)
  }
  const names = AGENT_MODES.map((m) => models[m].name)
  assert.equal(new Set(names).size, names.length, 'no two modes share a label')
})

test('a signed-out provider keeps whatever it was given', async () => {
  const provider = await plugin()
  const given = { models: { only: { name: 'Only' } } }
  const models = await provider.models(given, { auth: { type: 'oauth', key: '' } })
  assert.deepEqual(models, given.models)
})
