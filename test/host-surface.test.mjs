// 2026-12-18, live account, plugin bridge, real Claude Code history: the device
// was online and the skill loaded, yet the model's own reply said "This
// conversation history describes a different session entirely ... a Claude Code
// CLI session working on ... /Users/lingion_k/sleepy-desktop on a Mac, with ...
// a completely different user persona than this conversation's actual context
// (Alice Chen, on a Windows desktop via QuickWay)". The bridge announced itself
// as a Windows desktop on a Mac, so every macOS path in the client's own
// history read as an environment mismatch, and the mismatch was the reason it
// refused to continue.
//
// The surface the bridge announces must describe the machine the tools run on,
// and the client's own environment block must win over any default.
import test from 'node:test'
import assert from 'node:assert/strict'
import { surfaceFor } from '../lib/native.mjs'

test('the announced surface follows the host platform', () => {
  assert.equal(surfaceFor('darwin'), 'QUICK_WORK_DESKTOP_MAC')
  assert.equal(surfaceFor('win32'), 'QUICK_WORK_DESKTOP_WINDOWS')
  // Quick's gateway answers surfaceType=QUICK_WORK_DESKTOP_LINUX with HTTP
  // 401 Unsupported surface type (live 2026-12-23), so Linux announces the
  // vendor default like any unknown platform.
  assert.equal(surfaceFor('linux'), 'QUICK_WORK_DESKTOP_WINDOWS')
})

test('an unknown platform keeps the vendor default', () => {
  assert.equal(surfaceFor('freebsd'), 'QUICK_WORK_DESKTOP_WINDOWS')
  assert.equal(surfaceFor(''), 'QUICK_WORK_DESKTOP_WINDOWS')
  assert.equal(surfaceFor(undefined), 'QUICK_WORK_DESKTOP_WINDOWS')
})

// The client states the platform it runs on; that machine is the one whose
// tools execute, so its statement wins over the host process. This is what
// keeps a Mac's own macOS paths from reading as a Windows environment.
test('a platform stated by the client wins over the host default', () => {
  assert.equal(surfaceFor('darwin', { platform: 'win32' }), 'QUICK_WORK_DESKTOP_WINDOWS')
  assert.equal(surfaceFor('darwin', { platform: 'linux' }), 'QUICK_WORK_DESKTOP_WINDOWS')
  assert.equal(surfaceFor('win32', { platform: 'darwin' }), 'QUICK_WORK_DESKTOP_MAC')
  assert.equal(surfaceFor('win32', { environment: '<platform>darwin</platform>' }), 'QUICK_WORK_DESKTOP_MAC')
})

test('the platform is read from the client environment block', () => {
  assert.equal(surfaceFor('win32', { environment: '<environment_context>\n  <platform>darwin</platform>\n</environment_context>' }), 'QUICK_WORK_DESKTOP_MAC')
  assert.equal(surfaceFor('darwin', { environment: 'Platform: linux' }), 'QUICK_WORK_DESKTOP_WINDOWS')
  assert.equal(surfaceFor('darwin', { environment: 'Primary working directory: /Users/x/repo' }), 'QUICK_WORK_DESKTOP_MAC')
})
