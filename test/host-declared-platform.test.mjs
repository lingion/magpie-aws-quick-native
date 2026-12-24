// The announced surface follows what the client declares about its machine,
// not a mention of an operating system somewhere in the lifted prose: a Mac
// announced as Windows makes its own paths read as another environment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { surfaceFor } from '../lib/native.mjs'

test('prose that names an operating system does not change the announced surface', () => {
  for (const environment of [
    '# AGENTS.md instructions for /w\nCI also builds on Linux and Windows.\n\n<cwd>/w</cwd>',
    'The following skills are available:\n- winui-app: build Windows apps',
    'Deploy target OS: linux (Docker). Develop on the Mac.',
    'Supported systems:\nbuild system: windows installers only',
    'Platform: linux servers in production, laptops are Macs.',
  ]) {
    assert.equal(surfaceFor('darwin', { environment }), 'QUICK_WORK_DESKTOP_MAC', environment)
  }
})

test('a platform declared on a line of its own still wins', () => {
  for (const environment of [' - Platform: win32', 'Platform: windows\r', '<platform>win32</platform>', 'OS: Windows']) {
    assert.equal(surfaceFor('darwin', { environment }), 'QUICK_WORK_DESKTOP_WINDOWS', environment)
  }
})
