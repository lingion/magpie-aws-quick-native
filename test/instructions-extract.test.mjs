import test from 'node:test'
import assert from 'node:assert/strict'
import { extractUserInstructionsFull } from '../lib/tools.mjs'

const body = '# Project\nUse tabs.\n\n```bash\n# install deps\nnpm i\n```\n\n## Rules\nNEVER push to main.\n\n# Release\nAlways tag.'

test('an instruction file keeps every heading and shell comment after its first one', () => {
  assert.equal(extractUserInstructionsFull(`Contents of /p/CLAUDE.md (project):\n\n${body}\n`, []), body)
})

test('the next "Contents of" block ends an instruction file', () => {
  const got = extractUserInstructionsFull(`Contents of /p/AGENTS.md (project):\n\n${body}\n\nContents of /p/MEMORY.md (memory):\n\nremembered`, [])
  assert.equal(got, body)
})

test('the end of the wrapping block ends an instruction file', () => {
  const wrapped = `<system-reminder>\nContents of /p/CLAUDE.md (project):\n\n${body}\n</system-reminder>\nBASE PROMPT`
  assert.equal(extractUserInstructionsFull(wrapped, []), body)
  assert.equal(extractUserInstructionsFull('', [{ role: 'user', content: wrapped }]), body)
})

test("the client's own sections after the instruction file are not part of it", () => {
  const wrapped = `<system-reminder>\n# claudeMd\nContents of /p/CLAUDE.md (project):\n\n${body}\n# userEmail\nThe address is someone@example.com.\n# currentDate\nToday.\n</system-reminder>`
  assert.equal(extractUserInstructionsFull('', [{ role: 'user', content: wrapped }]), body)
})
