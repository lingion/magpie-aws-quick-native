// Regression checks for the working directory the turn carries.
//
// A real request says "this directory" and leaves the path out; the path only
// exists in the client's environment block, which the bridge lifts into the
// application instruction channel. Quick treats that channel as client data,
// so it asked the user which directory was meant and called no tool. The turn
// text itself has to carry the path.
import test from 'node:test'
import assert from 'node:assert/strict'
import { workingDirOf, turnFooter, turnText } from '../lib/native.mjs'

test('the working directory is read from the Claude Code environment block', () => {
  const lifted = ' - Primary working directory: /private/tmp/aws-quick-real-test/claude\n - Is a git repository: false\n - Platform: darwin'

  assert.equal(workingDirOf(lifted), '/private/tmp/aws-quick-real-test/claude')
})

test('the working directory is read from the Codex environment block', () => {
  const lifted = '<environment_context>\n  <cwd>/Users/dev/project/live</cwd>\n  <approval_policy>on-request</approval_policy>\n</environment_context>'

  assert.equal(workingDirOf(lifted), '/Users/dev/project/live')
})

test('the working directory is read from the system message when it is not in the lifted block', () => {
  // Real Claude Code: the Environment section sits in the system message, the
  // lifted block only carries CLAUDE.md and the reminder blocks.
  const systemText = 'You are a Claude agent.\n\n# Environment\nYou have been invoked in the following environment: \n - Primary working directory: /private/tmp/aws-quick-real-test/claude\n - Is a git repository: false\n - Platform: darwin'

  assert.equal(workingDirOf('', systemText), '/private/tmp/aws-quick-real-test/claude')
  assert.equal(workingDirOf('CLAUDE.md content without a path', systemText), '/private/tmp/aws-quick-real-test/claude')
})

test('no directory in the client context means no directory in the turn', () => {
  assert.equal(workingDirOf('nothing about a directory here'), '')
  assert.equal(turnFooter(''), '')
})

test('the footer names the directory and says a path left out means it', () => {
  const footer = turnFooter('/private/tmp/aws-quick-real-test/claude')

  assert.ok(footer.includes('/private/tmp/aws-quick-real-test/claude'))
  assert.ok(footer.includes('this directory'))
  assert.ok(footer.startsWith('\n\n'), 'the footer follows the request, it does not lead it')
})

test('the turn carries the directory after the user request', () => {
  const text = turnText([{ role: 'user', content: '改写这个目录里的 README.md' }], { maxBytes: 20 * 1024, cwd: '/private/tmp/aws-quick-real-test/claude' })

  assert.ok(text.indexOf('/private/tmp/aws-quick-real-test/claude') > text.indexOf('README.md'))
})

test('a working directory with a space in it is kept whole', () => {
  for (const dir of ['/Users/dev/My Project', 'C:\\Users\\Jane Doe\\app', '~/code/two words']) {
    assert.equal(workingDirOf('', `# Environment\n - Primary working directory: ${dir}\n - Platform: darwin`), dir)
  }
  assert.equal(workingDirOf('', 'Primary working directory: the repository root'), '')
})
