// Claude Code 2.1.x declares its thinking level in output_config.effort and
// sends no x-magpie-effort header. Left unread, every Claude Code turn ran at
// the server default and streamed zero thinking blocks, even with --effort max
// (live 2026-12-20, captured request: keys were model, messages, system, tools,
// metadata, max_tokens, output_config, stream).
//
// Locks: output_config.effort is read, the header still wins over it, and the
// other spellings keep working.
import test from 'node:test'
import assert from 'node:assert/strict'
import { effortFor } from '../lib/translate.mjs'

test('output_config.effort is read as the thinking level', () => {
  assert.equal(effortFor(undefined, { output_config: { effort: 'max' } }), 'max')
  assert.equal(effortFor(undefined, { output_config: { effort: 'xhigh' } }), 'max')
  assert.equal(effortFor(undefined, { output_config: { effort: 'medium' } }), 'medium')
  assert.equal(effortFor(undefined, { output_config: { effort: 'off' } }), 'off')
})

test('the header still wins over output_config', () => {
  assert.equal(effortFor('low', { output_config: { effort: 'max' } }), 'low')
})

test('reasoning_effort and thinking_effort keep working', () => {
  assert.equal(effortFor(undefined, { reasoning_effort: 'high' }), 'high')
  assert.equal(effortFor(undefined, { thinking_effort: 'low' }), 'low')
  assert.equal(effortFor(undefined, {}), undefined)
})
