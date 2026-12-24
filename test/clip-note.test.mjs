// The note that stands in for clipped turns only points at a copy that exists.
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderNote } from '../lib/archive.mjs'

const blocks = [{ role: 'user', text: 'secret step' }]

test('when the clip file could not be written the note does not send the model to a path', () => {
  const note = renderNote({ blocks, file: '', tools: ['exec'] })
  assert.match(note, /^1 earlier message\(s\) omitted/)
  assert.ok(note.includes('secret step'), 'the index still says what was left out')
  assert.ok(!/path above|Read it|not discarded|Read them/.test(note), note)
})

test('with a clip file the note names it', () => {
  const note = renderNote({ blocks, file: '/tmp/clip.md', tools: ['exec'] })
  assert.match(note, /Full text on disk: \/tmp\/clip\.md[\s\S]*the path above/)
})
