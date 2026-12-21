// A turn's own text has to fit the frame the instruction block leaves behind.
//
// Live 2026-12-21, a Claude Code session that fanned out to seven subagents:
// the subagents read large test files and sent the results back as the turn
// text while the client's own system prompt was also in the frame. The whole
// frame went past Quick's 64 KB limit and the server refused the message
// outright — "API Error: 502 This message is over the 64 KB size limit, so it
// was not sent" — 33 times. setInstructions clipped the instruction block to
// the room the frame had, but nothing measured the text against what was left
// after that clip, so the two could still overflow together.
//
// The check here is the invariant the fix establishes: whatever
// setInstructions produces, the text is cut to the room the resulting payload
// leaves, and the frame that goes out is under the limit.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setInstructions, frameTextRoomAfter, frameBytes, capMiddle, byteLen, UPSTREAM_TEXT_LIMIT } from '../lib/translate.mjs'

const base = (text) => ({ outpostId: 'outpost-1', text })

test('a large turn text is cut to the room the clipped instruction leaves', () => {
  const tid = 'thread-1'
  const system = '客户端系统提示'.repeat(12_000) // ~170 KB of client system text
  const routing = '# QuickWay tool routing\n' + '- Read: quickway__abc_read\n'.repeat(200)
  const payload = base('读回的文件内容。'.repeat(40_000)) // ~700 KB of turn text
  const clipped = setInstructions(payload, system, routing, tid)
  assert.ok(clipped > 0, 'the instruction block is clipped')
  const room = frameTextRoomAfter(payload, tid, { routing })
  assert.ok(room >= 4 * 1024, 'a usable floor survives')
  payload.text = capMiddle(payload.text, room)
  const frame = frameBytes(tid, payload)
  assert.ok(frame <= UPSTREAM_TEXT_LIMIT, `frame ${frame} must stay under ${UPSTREAM_TEXT_LIMIT}`)
  assert.ok(payload.text.length > 1000, 'the text keeps both ends')
})

test('a short turn is left alone', () => {
  const tid = 'thread-2'
  const payload = base('只回答两个字：收到')
  setInstructions(payload, 'You are Claude Code.', '', tid)
  const room = frameTextRoomAfter(payload, tid)
  assert.ok(room > 40 * 1024, `a short turn has a large room, got ${room}`)
  assert.ok(byteLen(payload.text) <= room, 'the short text needs no cut')
})

test('a subagent prompt with its own context still fits', () => {
  const tid = 'thread-3'
  const system = 'You are Claude Code. '.repeat(6_000) // ~120 KB
  const prompt = '任务：批判性审查下列测试文件。\n' + 'app/src/test/java/com/lingion/sleepy/data/jw/FooTest.kt\n'.repeat(2_000)
  const payload = base(prompt)
  setInstructions(payload, system, '', tid)
  const room = frameTextRoomAfter(payload, tid, {})
  payload.text = capMiddle(payload.text, room)
  assert.ok(frameBytes(tid, payload) <= UPSTREAM_TEXT_LIMIT, 'the subagent prompt frame stays under the limit')
})
