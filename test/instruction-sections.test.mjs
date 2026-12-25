// What happens to the client's instructions when they do not fit Quick's
// frame. Claude Code sends about 70 KB of them and a session with a long
// instruction file about 98 KB; the frame holds 60 KB with everything else in
// it. The text used to be cut once, in its middle, wherever the middle fell:
// of two live conversations on 2026-12-25 every frame that carried
// instructions lost 15 % of them in one and 39 to 45 % in the other, whole
// sections of rules among them, and the model had no way to know what they
// said or to get them back.
//
// Now the text is taken section by section. Short sections arrive whole
// wherever they stand; the room that is missing is taken from the longest
// ones, and each section that was shortened says so, with the number under
// which the model can read it in full from the plugin (a device tool the
// plugin answers itself, without a round trip through the client).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createSessionStore } from '../lib/sessions.mjs'
import {
  setInstructions, instructionParts, splitSections, recallAnswer, frameBytes, escapedBytes, RECALL_TOOL,
  UPSTREAM_TEXT_LIMIT, CLIENT_CONTEXT_HEAD, CLIENT_CONTEXT_END,
} from '../lib/translate.mjs'
import { harness, answerTurns, until, tool } from './helpers/quick-harness.mjs'
import { clientContextBlock } from '../lib/native.mjs'

const TID = '11111111-2222-3333-4444-555555555555'
const ROUTING = '\n\n# QuickWay tool routing\nThis request\'s client executes its own tools on device d-1 (QuickWay ABCDEF), which is connected and working.\n'

// Prose whose every line is different, so a test can tell which lines arrived.
const prose = (label, bytes) => {
  const lines = []
  for (let i = 0, n = 0; n < bytes; i++) {
    const line = `${label} sentence ${i}: the build is run from the project root and its output is read before anything else is tried.`
    lines.push(line)
    n += line.length + 1
  }
  return lines.join('\n') + '\n'
}

// A long text with short rule sections placed where a cut in the middle falls.
const LONG = [
  'You work in the user\'s terminal. Opening rule: answer briefly.\n\n',
  `# Tool use\n${prose('tool-use', 50_000)}\n`,
  '# Branch names\nRule in the middle: every new branch is named wip/<area>-<ticket>.\n\n',
  `# Editing files\n${prose('editing', 60_000)}\n`,
  '# Style\nClosing rule: no emoji.\n',
].join('')

function sent(system, opt = {}, text = 'hello') {
  const payload = { text }
  const clipped = setInstructions(payload, system, ROUTING, TID, opt)
  return { payload, clipped, prompt: payload.custom_prompt }
}

test('instructions that fit go out exactly as the client wrote them', () => {
  const system = '# One\nfirst rule\n\n# Two\nsecond rule\n'
  const { prompt, clipped } = sent(system, { recall: RECALL_TOOL })
  assert.equal(prompt, `${ROUTING}\n\n${system}`)
  assert.equal(clipped, 0)
})

test('a short section in the middle of a long text arrives whole', () => {
  const { payload, prompt, clipped } = sent(LONG, { recall: RECALL_TOOL })
  assert.ok(clipped > 0, 'the text is longer than the frame')
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT, `frame is ${frameBytes(TID, payload)} bytes`)
  assert.ok(prompt.startsWith(`${ROUTING}\n\n`), 'the routing block is in front and whole')
  for (const rule of ['Opening rule: answer briefly.', 'Rule in the middle: every new branch is named wip/<area>-<ticket>.', 'Closing rule: no emoji.']) {
    assert.ok(prompt.includes(rule), `missing: ${rule}`)
  }
  for (const heading of ['# Tool use\n', '# Branch names\n', '# Editing files\n', '# Style\n']) {
    assert.ok(prompt.includes(heading), `missing heading: ${heading.trim()}`)
  }
})

test('each shortened section says what is missing and under which number to read it', () => {
  const { prompt } = sent(LONG, { recall: RECALL_TOOL })
  const notes = [...prompt.matchAll(/\[[^\]\n]*not shown in this turn[^\]\n]*\]/g)].map((m) => m[0])
  assert.equal(notes.length, 2, 'one note in each of the two long sections')
  const parts = instructionParts(LONG)
  const numbers = notes.map((n) => Number(/call the tool read_omitted_instructions with part (\d+)/.exec(n)?.[1]))
  assert.deepEqual(numbers.map((n) => parts[n - 1].split('\n')[0]), ['# Tool use', '# Editing files'])
  for (const n of notes) assert.match(n, /still in force/)
  // Every part is a piece of the text, and together they are the text.
  assert.equal(parts.join(''), LONG)
})

test('without a way to read it back the note does not name a tool', () => {
  const { prompt } = sent(LONG)
  assert.match(prompt, /not shown in this turn/)
  assert.ok(!prompt.includes(RECALL_TOOL))
})

test('a shortened section is cut between lines, never inside one', () => {
  const { prompt } = sent(LONG, { recall: RECALL_TOOL })
  const original = new Set(LONG.split('\n'))
  const body = prompt.slice(ROUTING.length + 2)
  const strange = body.split('\n').filter((l) => !original.has(l) && !/^\[.*not shown in this turn.*\]$/.test(l) && !/^\[Some sections of these instructions are shortened.*\]$/.test(l))
  assert.deepEqual(strange, [])
})

test('a long list keeps the name of every entry', () => {
  const entries = Array.from({ length: 220 }, (_, i) => `- skill-${i}: ${`use this when the task is of kind ${i} and the user asks for it by name or by description; `.repeat(4)}`)
  const system = `# Rules\nKeep answers short.\n\n# Available skills\n${entries.join('\n')}\n\n# Style\nNo emoji.\n`
  const { payload, prompt } = sent(system, { recall: RECALL_TOOL })
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
  for (let i = 0; i < 220; i++) assert.ok(prompt.includes(`- skill-${i}: use this when`), `entry ${i} is gone`)
  assert.match(prompt, /Long entries of this list are shortened[^\]\n]*with part 2\b/)
  assert.ok(prompt.includes('Keep answers short.') && prompt.includes('No emoji.'))
})

test('the client instruction file is reserved whole and the rest is taken by section', () => {
  const head = `${CLIENT_CONTEXT_HEAD}\n\n# Project instructions\nAlways run the linter before a commit.\n\n${CLIENT_CONTEXT_END}`
  const system = `${head}\n\n${LONG}`
  const { payload, prompt } = sent(system, { head, recall: RECALL_TOOL })
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
  assert.ok(prompt.startsWith(`${ROUTING}\n\n[Some sections of these instructions are shortened`), 'the routing block is in front, then the line naming what is shortened')
  assert.ok(openingOf(prompt).after.startsWith(`\n\n${head}\n\n`), 'the block follows, whole')
  assert.equal(prompt.split(CLIENT_CONTEXT_HEAD).length, 2, 'the block is there once')
  assert.ok(prompt.includes('Rule in the middle: every new branch is named wip/<area>-<ticket>.'))
  // The numbers count the whole text, the block included.
  const parts = instructionParts(system, head)
  assert.equal(parts.join(''), system)
  const n = Number(/with part (\d+)/.exec(prompt)[1])
  assert.equal(parts[n - 1].split('\n')[0], '# Tool use')
})

test('an instruction file larger than its share is shortened by section too, and keeps its end marker', () => {
  const head = `${CLIENT_CONTEXT_HEAD}\n\n# Short project rule\nNever push without asking.\n\n# Long project notes\n${prose('notes', 70_000)}\n${CLIENT_CONTEXT_END}`
  const system = `${head}\n\n# Base rules\nAnswer briefly.\n`
  const { payload, prompt } = sent(system, { head, recall: RECALL_TOOL })
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
  for (const kept of ['Never push without asking.', CLIENT_CONTEXT_END, 'Answer briefly.']) assert.ok(prompt.includes(kept), `missing: ${kept}`)
  const parts = instructionParts(system, head)
  const n = Number(/with part (\d+)/.exec(prompt)[1])
  assert.equal(parts[n - 1].split('\n')[0], '# Long project notes')
})

test('a text with no headings is still cut between lines and still fits', () => {
  const system = prose('flat', 130_000)
  const { payload, prompt } = sent(system, { recall: RECALL_TOOL })
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
  assert.ok(prompt.includes('flat sentence 0:'), 'the opening is kept')
  assert.ok(prompt.trimEnd().endsWith(system.trimEnd().split('\n').at(-1)), 'the end is kept')
  assert.match(prompt, /with part 1\b/)
})

test('a heading inside a code fence does not start a section', () => {
  const system = '# Real\ntext\n```sh\n# a shell comment\necho hi\n```\nmore\n\n# Next\ntext\n'
  assert.deepEqual(instructionParts(system).map((p) => p.split('\n')[0]), ['# Real', '# Next'])
})

test('a block in tags is a section of its own', () => {
  const system = 'Preamble line.\n<identity>\nYou help with code.\n</identity>\n<tool_calling>\nUse absolute paths.\n</tool_calling>\n'
  assert.deepEqual(instructionParts(system).map((p) => p.split('\n')[0]), ['Preamble line.', '<identity>', '<tool_calling>'])
})

test('reading a part back returns the section in full', () => {
  const parts = instructionParts(LONG)
  const n = parts.findIndex((p) => p.startsWith('# Tool use')) + 1
  const first = recallAnswer(LONG, '', { part: n })
  assert.equal(first.isError, false)
  assert.ok(first.text.includes('# Tool use\ntool-use sentence 0:'))
  // A section longer than one answer is read page by page, each page whole lines.
  const pages = Number(/Page 1 of (\d+)/.exec(first.text)?.[1])
  assert.ok(pages >= 2, 'a 50 KB section takes more than one answer')
  let all = ''
  for (let page = 1; page <= pages; page++) {
    const a = recallAnswer(LONG, '', { part: n, page })
    assert.equal(a.isError, false)
    assert.ok(Buffer.byteLength(a.text) <= 32 * 1024, `page ${page} is ${Buffer.byteLength(a.text)} bytes`)
    all += a.text
  }
  for (const line of parts[n - 1].split('\n').filter(Boolean)) assert.ok(all.includes(line), `missing line: ${line.slice(0, 40)}`)
})

test('a part that does not exist is answered with the numbers that do', () => {
  const none = recallAnswer(LONG, '', { part: 99 })
  assert.equal(none.isError, true)
  assert.match(none.text, /parts 1 to 5/)
  assert.equal(recallAnswer(LONG, '', {}).isError, true)
  assert.equal(recallAnswer('', '', { part: 1 }).isError, true)
})

// ---- through the bridge ----------------------------------------------------

// Every page of a part, put together again.
const readWhole = (system, head, n, why = '') => {
  let read = ''
  for (let page = 1; ; page++) {
    const a = recallAnswer(system, head, { part: n, page })
    assert.equal(a.isError, false, `${why}part ${n} page ${page}`)
    const body = a.text.slice(a.text.indexOf('\n\n') + 2)
    const more = body.lastIndexOf(`\n\n[Part ${n} continues`)
    read += more < 0 ? body : body.slice(0, more)
    if (more < 0) return read
  }
}

// The client's instruction file and its notices are lifted into one block,
// which has a ceiling of its own inside the frame. That ceiling cut the block
// in the middle too: with a long skill listing ahead of the project's rules,
// the rules were what went. What the ceiling takes out is read back like any
// other shortened section.
test('a client block over its ceiling loses length from its long parts, not a short rule in the middle', () => {
  const skills = Array.from({ length: 260 }, (_, i) => `- skill-${i}: ${'when to use it, at length; '.repeat(6)}`).join('\n')
  const lifted = [
    `# Available skills\n${skills}\n`,
    '# Project rules\nRule in the middle: commit messages are written in Chinese.\n',
    `# Notes\n${prose('notes', 20_000)}`,
  ].join('\n')
  assert.ok(Buffer.byteLength(lifted) > 48 * 1024, 'the block is well over its ceiling')
  const block = clientContextBlock(lifted)
  assert.ok(block.startsWith(CLIENT_CONTEXT_HEAD) && block.endsWith(CLIENT_CONTEXT_END), 'the block keeps its frame')
  const system = `${block}\n\n# Base rules\nAnswer briefly.\n`
  const report = {}
  const { prompt } = sent(system, { head: block, headCap: 32 * 1024, recall: RECALL_TOOL, report })
  const shown = prompt.slice(prompt.indexOf(CLIENT_CONTEXT_HEAD), prompt.indexOf(CLIENT_CONTEXT_END) + CLIENT_CONTEXT_END.length)
  assert.ok(escapedBytes(shown) <= 33 * 1024, `the block is ${escapedBytes(shown)} bytes in the frame`)
  assert.ok(shown.includes('# Project rules\nRule in the middle: commit messages are written in Chinese.'), 'the short rule section is whole')
  assert.ok(shown.includes('- skill-0: ') && shown.includes('- skill-259: '), 'every skill is still named')
  const named = [...shown.matchAll(/call the tool read_omitted_instructions with part (\d+)/g)].map((m) => Number(m[1]))
  assert.ok(named.length > 0, 'the notes name their parts')
  assert.deepEqual(named, report.shortened)
  const parts = instructionParts(system, block)
  for (const n of named) assert.equal(readWhole(system, block, n), parts[n - 1], `part ${n} reads back as the client wrote it`)
})

// A line that is its own paragraph is longer than the room, so the newlines
// around the note are counted as the frame counts them, two bytes each.
test('a long one-line section is shortened without the whole text being cut in its middle', () => {
  for (const n of [80_000, 80_001, 80_002, 80_003, 80_199, 80_399]) {
    const { payload, prompt } = sent(`# Rule\nshort\n# Blob\n${'y'.repeat(n)}\n# End\nlast\n`, { recall: RECALL_TOOL })
    assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
    assert.ok(!prompt.includes('[middle truncated]'), `the text of ${n} was cut in its middle`)
    assert.ok(prompt.includes('# Rule\nshort') && prompt.includes('# End\nlast'), `short sections of ${n}`)
    assert.match(prompt, /with part 2\b/)
  }
})

test('a list of long entries is shortened without the whole text being cut in its middle', () => {
  const notes = prose('notes', 60_000)
  for (const size of [3800, 3802, 3804, 3806]) {
    const list = Array.from({ length: 12 }, (_, i) => `- entry-${i}: ${'z'.repeat(size)}`).join('\n')
    const { payload, prompt } = sent(`# Entries\n${list}\n# Notes\n${notes}# End\nlast\n`, { recall: RECALL_TOOL })
    assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
    assert.ok(!prompt.includes('[middle truncated]'), `entries of ${size} were cut in the middle`)
    assert.ok(prompt.includes('# End\nlast'))
    for (let i = 0; i < 12; i++) assert.ok(prompt.includes(`- entry-${i}: z`), `entry ${i} of ${size}`)
  }
})

test('a part or page that is not a number is refused, never thrown', () => {
  const hostile = { toString: 1, valueOf: 1 }
  for (const bad of [hostile, null, true, false, [2], [], {}]) {
    for (const args of [{ part: bad }, ...(bad === null ? [] : [{ part: 2, page: bad }])]) {
      const a = recallAnswer(LONG, '', args)
      assert.equal(a.isError, true, `accepted ${Object.keys(args).join('+')} of kind ${Array.isArray(bad) ? 'array' : typeof bad}`)
      assert.equal(typeof a.text, 'string')
    }
  }
  for (const args of [null, undefined, [], true, 7, 'part']) assert.equal(recallAnswer(LONG, '', args).isError, true)
  assert.equal(recallAnswer(LONG, '', { part: '2', page: '1' }).isError, false)
  assert.equal(recallAnswer(LONG, '', { part: 2, page: null }).isError, false)
})

test('a long part of very short lines is paged without slowing down with its length', (t) => {
  const system = 'a\n'.repeat(150_000)
  const from = performance.now()
  const a = recallAnswer(system, '', { part: 1 })
  const took = performance.now() - from
  t.diagnostic(`one read of 300 KB in 2-byte lines took ${Math.round(took)} ms`)
  assert.equal(a.isError, false)
  // Generous: measuring the page again for every line took over 4 seconds.
  assert.ok(took < 1500, `one read took ${Math.round(took)} ms`)
})

// Whatever the text is made of, the frame fits, the numbered parts are the
// text, and every part a note names can be read back whole.
// Live, 2026-12-25: with only the note inside a shortened section, the model
// answered from what it saw and did not read the section (0 of 5 probes); with
// one line at the top naming the shortened sections it read the one the
// question was about every time (6 of 6).
const openingOf = (prompt) => {
  const body = prompt.slice(ROUTING.length + 2)
  return { first: body.slice(0, body.indexOf('\n')), after: body.slice(body.indexOf('\n')) }
}

test('a text with shortened sections opens by naming them, by number and heading', () => {
  const { payload, prompt } = sent(LONG, { recall: RECALL_TOOL })
  const { first, after } = openingOf(prompt)
  assert.equal(first, '[Some sections of these instructions are shortened in this message to fit, and stay in force in full: part 2 "Tool use", part 4 "Editing files". Before you answer or act on anything one of these sections covers, read that section in full with the tool read_omitted_instructions. Do not conclude that the instructions say nothing about a subject while a section on it is shortened.]')
  assert.ok(after.startsWith('\n\nYou work in the user\'s terminal.'), 'the client\'s own opening follows')
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT, `frame is ${frameBytes(TID, payload)} bytes`)
})

test('the opening line is counted in the frame however little room is left', () => {
  for (const pad of [0, 20_000, 40_000, 52_000, 56_000, 57_500]) {
    const payload = { text: 'x'.repeat(pad) }
    setInstructions(payload, LONG, ROUTING, TID, { recall: RECALL_TOOL })
    assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT, `with ${pad} bytes of turn text the frame is ${frameBytes(TID, payload)} bytes`)
    // Counted, not left out: while sections can still be shown by a piece, the line is there.
    if (pad <= 40_000) assert.match(openingOf(payload.custom_prompt).first, /^\[(Some|Most) sections of these instructions are shortened/, `with ${pad} bytes of turn text`)
  }
})

test('the room the opening line takes never turns a text that fits by section into one cut in its middle', () => {
  const system = Array.from({ length: 100 }, (_, i) => `# Section ${i}\n${prose(`s${i}`, 3000)}\n`).join('')
  // Across the turn sizes where the frame runs out of room for the headings:
  // first the line and the sections, then the sections without the line, and
  // only then the cut in the middle. The line is about 340 bytes, so the
  // stretch without it is about that wide.
  const states = []
  for (let pad = 37_000; pad <= 42_000; pad += 32) {
    const report = {}
    const { payload, prompt } = sent(system, { recall: RECALL_TOOL, report }, 'x'.repeat(pad))
    assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT, `with ${pad} bytes of turn text the frame is ${frameBytes(TID, payload)} bytes`)
    const middle = prompt.includes('[middle truncated]')
    const line = /^\[(Some|Most) sections of these instructions are shortened/.test(openingOf(prompt).first)
    assert.ok(!(middle && line), `with ${pad} bytes: the line names sections of a text cut in its middle`)
    if (!middle) assert.equal(report.shortened.length, 100, `with ${pad} bytes: every section is numbered`)
    states.push(middle ? 'middle' : line ? 'line' : 'bare')
  }
  const run = states.join(' ').replace(/(\w+)( \1)+/g, '$1')
  assert.equal(run, 'line bare middle', 'the three layouts come in this order, each once')
  assert.ok(states.filter((x) => x === 'bare').length >= 8, `the sections went without the line at ${states.filter((x) => x === 'bare').length} of the sizes tried`)
})

test('a tag block that goes by its heading keeps its closing tag', () => {
  const system = Array.from({ length: 100 }, (_, i) => `<block_${i}>\n${prose(`b${i}`, 3000)}</block_${i}>\n`).join('')
  const report = {}
  const { prompt } = sent(system, { recall: RECALL_TOOL, report })
  assert.ok(!prompt.includes('[middle truncated]'), 'the text was cut in its middle')
  assert.equal(report.shortened.length, 100)
  for (let i = 0; i < 100; i++) {
    const open = prompt.indexOf(`<block_${i}>\n`)
    const close = prompt.indexOf(`</block_${i}>\n`)
    assert.ok(open >= 0 && close > open, `block ${i} opens and closes`)
    if (i < 99) assert.ok(close < prompt.indexOf(`<block_${i + 1}>\n`), `block ${i} closes before the next one opens`)
  }
  const parts = instructionParts(system)
  for (const n of [1, 50, 100]) assert.equal(readWhole(system, '', n), parts[n - 1])
})

test('a section that opens with blank lines still goes by its heading', () => {
  const system = `\n\n# Important heading\n${prose('first', 9000)}\n` + Array.from({ length: 99 }, (_, i) => `# Section ${i}\n${prose(`s${i}`, 3000)}\n`).join('')
  const { prompt } = sent(system, { recall: RECALL_TOOL })
  assert.ok(!prompt.includes('[middle truncated]'), 'the text was cut in its middle')
  assert.ok(prompt.includes('# Important heading\n[About '), 'the heading is followed by its note')
})

test('a section with nothing to name it by is named by its number alone', () => {
  const { prompt } = sent(`#\n\n${prose('only', 90_000)}`, { recall: RECALL_TOOL })
  const { first } = openingOf(prompt)
  assert.match(first, /in full: part 1\. Before you answer/)
  assert.ok(!first.includes('""'), first)
})

test('nothing is said at the top when nothing is shortened, or when it cannot be read back', () => {
  assert.ok(!sent('# One\nfirst rule\n', { recall: RECALL_TOOL }).prompt.includes('shortened in this message'))
  assert.ok(!sent(LONG).prompt.includes('shortened in this message'))
})

test('a heading with quotes or great length is named in short', () => {
  const system = `# The "long" heading ${'h'.repeat(200)}\n${prose('a', 70_000)}\n# End\nlast\n`
  const { first } = openingOf(sent(system, { recall: RECALL_TOOL }).prompt)
  assert.match(first, /: part 1 "The 'long' heading h{40}…"\. Before/)
})

// Live, 2026-12-25: 7 of 47 frames with instructions had more long sections
// than the frame could show 700 bytes of (a rebuilt thread hands its work log
// over in the same frame), and went out cut in the middle with nothing to
// read back.
test('a text with more long sections than the frame can show keeps every heading, and every section reads back', () => {
  const system = Array.from({ length: 100 }, (_, i) => `# Section ${i}\n${prose(`s${i}`, 3000)}\n`).join('')
  const report = {}
  const { payload, prompt } = sent(system, { recall: RECALL_TOOL, report })
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT, `frame is ${frameBytes(TID, payload)} bytes`)
  assert.ok(!prompt.includes('[middle truncated]'), 'the text was cut in its middle')
  for (let i = 0; i < 100; i++) assert.ok(prompt.includes(`# Section ${i}\n`), `heading of section ${i}`)
  const numbers = [...prompt.matchAll(/call the tool read_omitted_instructions with part (\d+)\./g)].map((m) => Number(m[1]))
  assert.deepEqual(numbers, Array.from({ length: 100 }, (_, i) => i + 1), 'every section says how to read it')
  assert.deepEqual(report.shortened, numbers)
  const parts = instructionParts(system)
  for (const n of [1, 37, 100]) assert.equal(readWhole(system, '', n), parts[n - 1])
  // Too many to name one by one: the line at the top says so in general.
  assert.equal(openingOf(prompt).first, '[Most sections of these instructions are shortened in this message to fit, and stay in force in full; each carries a note with its part number. Before you answer or act on anything one of these sections covers, read that section in full with the tool read_omitted_instructions. Do not conclude that the instructions say nothing about a subject while a section on it is shortened.]')
  // The room goes to as many sections as can show a readable piece.
  const pieces = prompt.split(/(?=^# Section \d+$)/m).slice(1)
  assert.ok(pieces.filter((p) => p.length > 600).length >= 60, 'most sections still show a piece of their text')
})

test('a short rule among too many long sections arrives whole', () => {
  const long = (i) => `# Long ${i}\n${prose(`l${i}`, 4000)}\n`
  const system = `${Array.from({ length: 45 }, (_, i) => long(i)).join('')}# Branch names\nRule in the middle: every new branch is named wip/<area>-<ticket>.\n\n${Array.from({ length: 45 }, (_, i) => long(45 + i)).join('')}`
  const { payload, prompt } = sent(system, { recall: RECALL_TOOL })
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
  assert.ok(!prompt.includes('[middle truncated]'))
  assert.ok(prompt.includes('# Branch names\nRule in the middle: every new branch is named wip/<area>-<ticket>.\n'))
})

test('a text that cannot be read back is still cut in its middle when it has too many long sections', () => {
  const system = Array.from({ length: 100 }, (_, i) => `# Section ${i}\n${prose(`s${i}`, 3000)}\n`).join('')
  const { payload, prompt } = sent(system)
  assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT)
  assert.ok(prompt.includes('[middle truncated]'))
})

// Measured live, 2026-12-25: Quick shows the model a tool result of 19514
// bytes whole, and of one of 20017 only the first 1000 characters ("[preview
// 1000/20017 chars]", the rest saved to a file the model has to go and open).
test('one answer of a read is small enough for the model to be shown all of it', () => {
  const cjk = `# 规则\n${'每次提交之前都要先在项目根目录运行一次完整的构建。\n'.repeat(1500)}`
  for (const system of [LONG, cjk]) {
    const parts = instructionParts(system)
    parts.forEach((part, i) => {
      for (let page = 1; ; page++) {
        const a = recallAnswer(system, '', { part: i + 1, page })
        assert.equal(a.isError, false)
        assert.ok(Buffer.byteLength(a.text) < 19_000, `part ${i + 1} page ${page} is ${Buffer.byteLength(a.text)} bytes`)
        if (!a.text.includes(`[Part ${i + 1} continues`)) break
      }
    })
  }
})

test('texts of any make-up fit the frame and read back whole', (t) => {
  let seed = 20261225
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  const pieces = [
    () => `# Heading ${rnd(1000)}\n`,
    () => `## 小节 ${rnd(1000)}\n`,
    () => `<block_${rnd(5)}>\n${'inside the block.\n'.repeat(1 + rnd(300))}</block_${rnd(5)}>\n`,
    () => `${'A plain line of rules. '.repeat(1 + rnd(6))}\n`.repeat(1 + rnd(400)),
    () => `- item-${rnd(99)}: ${'what it is for, at length; '.repeat(rnd(30))}\n`.repeat(1 + rnd(200)),
    () => `${'规则说明，含"引号"和\\反斜杠\t制表。'.repeat(1 + rnd(400))}\n`,
    () => `${'x'.repeat(rnd(40_000))}\n`,
    () => '```\n# not a heading\n```\n',
    () => '\n\n',
    () => `😀 emoji line ${'🙂'.repeat(rnd(2000))}\n`,
  ]
  // The cut in the middle is the answer only when there are more sections
  // than the room can show the headings of: each needs its heading and its
  // note, 420 bytes at the most here, or all of itself when it is shorter.
  // The reserved head and the rest have a room each.
  let tooMany = 0
  let bySection = 0
  for (let round = 0; round < 60; round++) {
    let system = ''
    const want = 20_000 + rnd(220_000)
    while (system.length < want) system += pieces[rnd(pieces.length)]()
    const head = rnd(3) === 0 ? system.slice(0, system.indexOf('\n', rnd(Math.min(system.length, 50_000))) + 1) : ''
    const routing = `\n\n# QuickWay tool routing\n${'- Tool: quickway__0123456789abcdef_Tool\n'.repeat(rnd(500))}`
    // One round in three has a large turn text, so the frame is tight.
    const payload = { text: 'x'.repeat(rnd(3) === 0 ? rnd(Math.max(1, 56_000 - routing.length)) : rnd(3000)) }
    const report = {}
    const budget = UPSTREAM_TEXT_LIMIT - frameBytes(TID, { ...payload, system_prompt: 'Follow the application instructions supplied for this turn.', custom_prompt: `${routing}\n\n` })
    setInstructions(payload, system, routing, TID, { head, recall: RECALL_TOOL, report })
    assert.ok(frameBytes(TID, payload) <= UPSTREAM_TEXT_LIMIT, `round ${round}: frame of ${frameBytes(TID, payload)} bytes`)
    assert.ok(payload.custom_prompt.startsWith(routing), `round ${round}: the routing block is whole`)
    const parts = instructionParts(system, head)
    assert.equal(parts.join(''), system, `round ${round}: the parts are the text`)
    const floors = (list) => list.reduce((sum, p) => sum + Math.min(escapedBytes(p), 420), 0)
    const headCount = head && head.length < system.length ? splitSections(head).length : 0
    const headRoom = !headCount ? 0 : Math.min(escapedBytes(head), Math.max(Math.floor(budget / 2), budget - 16 - escapedBytes(system.slice(head.length))))
    const overfull = (headCount && floors(parts.slice(0, headCount)) > headRoom) || floors(parts.slice(headCount)) > budget - 16 - (headCount ? headRoom + 16 : 0)
    if (payload.custom_prompt.includes('[middle truncated]')) {
      assert.ok(overfull, `round ${round}: cut in the middle although every section had room for its heading`)
      tooMany++
    } else bySection++
    for (const m of payload.custom_prompt.matchAll(/call the tool read_omitted_instructions with part (\d+)/g)) {
      const n = Number(m[1])
      assert.ok(report.shortened.includes(n), `round ${round}: part ${n} is reported`)
      let read = ''
      for (let page = 1; ; page++) {
        const a = recallAnswer(system, head, { part: n, page })
        assert.equal(a.isError, false, `round ${round}: part ${n} page ${page}`)
        const body = a.text.slice(a.text.indexOf('\n\n') + 2)
        const more = body.lastIndexOf(`\n\n[Part ${n} continues`)
        read += more < 0 ? body : body.slice(0, more)
        if (more < 0) break
      }
      assert.equal(read, parts[n - 1], `round ${round}: part ${n} reads back whole`)
    }
  }
  assert.ok(tooMany < 30, `${tooMany} of 60 rounds were cut in the middle`)
  t.diagnostic(`of 60 rounds, ${bySection} were whole or cut by section and ${tooMany} had too many sections for that`)
})

// The registered name of a client tool: its hash and the last 18 characters of its name.
const wireOf = (name) => `quickway__${createHash('sha256').update(name).digest('hex').slice(0, 16)}_${name.slice(-18)}`
const user = (content) => ({ role: 'user', content })
const requestTurn = (h, tid, text) => h.sockets().flatMap((s) => s.userMessages()).find((m) => m.thread_id === tid && String(m.text ?? '').includes(text))

test('the model reads a shortened section from the plugin, and the client never sees that call', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const body = { model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'system', content: LONG }, user('name the branch')] }
    const req = h.bridge.handle(body, { sessionKey: 's-1' })
    const { ws, tid } = await answerTurns(h, { untilText: 'name the branch' })
    const prompt = requestTurn(h, tid, 'name the branch').custom_prompt
    assert.ok(prompt.includes(`- ${RECALL_TOOL}: ${wireOf(RECALL_TOOL)}`), 'the routing block lists the plugin\'s own tool')
    const n = Number(/call the tool read_omitted_instructions with part (\d+)/.exec(prompt)?.[1])
    assert.ok(n > 0, 'a shortened section names its part')
    const wanted = instructionParts(LONG)[n - 1]

    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'own-1', tool_name: `QuickWay_X_${wireOf(RECALL_TOOL)}`, arguments: { part: n } } })
    const result = await until(() => ws.frames.find((f) => f.type === 'tool_result' && f.payload.tool_call_id === 'own-1'), 'the plugin\'s answer')
    assert.equal(result.payload.result.isError, false)
    assert.ok(result.payload.result.content[0].text.includes(wanted.split('\n').slice(0, 3).join('\n')))

    ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: 'wip/nv-5120' } })
    ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
    const message = (await (await req).json()).choices[0].message
    assert.equal(message.content, 'wip/nv-5120')
    assert.equal(message.tool_calls, undefined, 'the call stayed between the plugin and the thread')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('a client that has a tool of that name keeps it, and the notes name no tool', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const body = { model: 'smart', stream: false, tools: [tool('Read'), tool(RECALL_TOOL)], messages: [{ role: 'system', content: LONG }, user('name the branch')] }
    const req = h.bridge.handle(body, { sessionKey: 's-2' })
    const { ws, tid } = await answerTurns(h, { untilText: 'name the branch' })
    const prompt = requestTurn(h, tid, 'name the branch').custom_prompt
    assert.match(prompt, /not shown in this turn/)
    assert.ok(!/call the tool read_omitted_instructions/.test(prompt))
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'theirs-1', tool_name: wireOf(RECALL_TOOL), arguments: { part: 1 } } })
    const message = (await (await req).json()).choices[0].message
    assert.equal(message.tool_calls?.[0]?.function?.name, RECALL_TOOL)
    assert.equal(ws.frames.filter((f) => f.type === 'tool_result').length, 0)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

const readCall = (ws, tid, id, part, name = `QuickWay_X_${wireOf(RECALL_TOOL)}`) =>
  ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: id, tool_name: name, arguments: { part } } })
const answerTo = (ws, id) => until(() => ws.frames.find((f) => f.type === 'tool_result' && f.payload.tool_call_id === id), `the answer to ${id}`, 5000)
const finish = (ws, tid, text) => {
  ws.emit({ type: 'text_delta', thread_id: tid, payload: { delta: text } })
  ws.emit({ type: 'message_complete', thread_id: tid, payload: {} })
}

test('what the ceiling of the lifted block takes out is read back through the bridge', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const rules = `# Project rules\nOpening rule: answer briefly.\n\n# Long notes\n${prose('notes', 60_000)}\n# Last rule\nNo emoji.`
    const body = { model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'system', content: 'You help with code.' }, user(`<system-reminder>\n${rules}\n</system-reminder>\nname the branch`)] }
    const req = h.bridge.handle(body, { sessionKey: 's-3' })
    const { ws, tid } = await answerTurns(h, { untilText: 'name the branch' })
    const prompt = requestTurn(h, tid, 'name the branch').custom_prompt
    const n = Number(/call the tool read_omitted_instructions with part (\d+)/.exec(prompt)?.[1])
    assert.ok(n > 0, 'the shortened block names a part')
    const missing = rules.split('\n').find((l) => l.startsWith('notes sentence') && !prompt.includes(l))
    assert.ok(missing, 'the frame does not hold all of the notes')
    let read = ''
    for (let page = 1; ; page++) {
      ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: `page-${page}`, tool_name: `QuickWay_X_${wireOf(RECALL_TOOL)}`, arguments: { part: n, page } } })
      const text = (await answerTo(ws, `page-${page}`)).payload.result.content[0].text
      read += text
      if (!text.includes(`[Part ${n} continues`)) break
    }
    assert.ok(read.includes(missing), 'the answer holds what the frame left out')
    finish(ws, tid, 'done')
    await (await req).json()
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

// The turn's own text is sized beside the block as it goes out, which is no
// larger than its ceiling, and not beside everything that was lifted.
test('a lifted block over its ceiling does not take the room of the conversation that is handed over', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const history = Array.from({ length: 6 }, (_, i) => [user(`step ${i}`), { role: 'assistant', content: prose(`answer-${i}`, 6000) }]).flat()
    const first = user(`<system-reminder>\n# Notes\n${prose('notes', 90_000)}\n</system-reminder>\nstart`)
    const body = { model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'system', content: 'You help with code.' }, first, { role: 'assistant', content: 'ok' }, ...history, user('name the branch')] }
    const req = h.bridge.handle(body, { sessionKey: 's-6' })
    const { ws, tid } = await answerTurns(h, { untilText: 'name the branch' })
    const sent = requestTurn(h, tid, 'name the branch')
    assert.ok(Buffer.byteLength(sent.text) > 14 * 1024, `the turn text is ${Buffer.byteLength(sent.text)} bytes`)
    finish(ws, tid, 'done')
    await (await req).json()
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('the count of reads starts again with each client request, tool results included', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const messages = [{ role: 'system', content: LONG }, user('name the branch')]
    const req = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages }, { sessionKey: 's-4' })
    const { ws, tid } = await answerTurns(h, { untilText: 'name the branch' })
    for (let i = 1; i <= 24; i++) {
      readCall(ws, tid, `first-${i}`, 3)
      assert.equal((await answerTo(ws, `first-${i}`)).payload.result.isError, false, `read ${i}`)
    }
    ws.emit({ type: 'tool_call', thread_id: tid, payload: { tool_call_id: 'client-1', tool_name: wireOf('Read'), arguments: {} } })
    const message = (await (await req).json()).choices[0].message
    assert.equal(message.tool_calls?.[0]?.id, 'client-1')

    const next = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [...messages, message, { role: 'tool', tool_call_id: 'client-1', content: 'read ok' }] }, { sessionKey: 's-4' })
    await answerTo(ws, 'client-1')
    readCall(ws, tid, 'second-1', 3)
    const answer = (await answerTo(ws, 'second-1')).payload.result
    assert.equal(answer.isError, false, answer.content[0].text.slice(0, 120))
    finish(ws, tid, 'done')
    assert.equal((await (await next).json()).choices[0].message.content, 'done')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

test('the read tool called by its plain name, or behind a prefix, is answered', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const req = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'system', content: LONG }, user('name the branch')] }, { sessionKey: 's-5' })
    const { ws, tid } = await answerTurns(h, { untilText: 'name the branch' })
    for (const [id, name] of [['plain-1', RECALL_TOOL], ['prefixed-1', `QuickWay_X_${RECALL_TOOL}`]]) {
      readCall(ws, tid, id, 3, name)
      const result = (await answerTo(ws, id)).payload.result
      assert.equal(result.isError, false, `${name}: ${result.content[0].text.slice(0, 80)}`)
      assert.ok(result.content[0].text.includes('Rule in the middle'), name)
    }
    finish(ws, tid, 'done')
    const message = (await (await req).json()).choices[0].message
    assert.equal(message.tool_calls, undefined)
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})

// Past its limit a read is refused and the model is told to go on. A model
// that goes on reading all the same was answered with that refusal for as
// long as it kept asking: the turn never ended and the client waited on it.
test('a turn that keeps reading after it was told to go on is stopped, and the request fails without a retry', { timeout: 60_000 }, async () => {
  const h = harness('account-a', createSessionStore())
  try {
    const req = h.bridge.handle({ model: 'smart', stream: false, tools: [tool('Read')], messages: [{ role: 'system', content: LONG }, user('name the branch')] }, { sessionKey: 's-7' })
    const { ws, tid } = await answerTurns(h, { untilText: 'name the branch' })
    for (let i = 1; i <= 24; i++) {
      readCall(ws, tid, `read-${i}`, 3)
      assert.equal((await answerTo(ws, `read-${i}`)).payload.result.isError, false, `read ${i}`)
    }
    for (let i = 1; i <= 8; i++) {
      readCall(ws, tid, `over-${i}`, 3)
      assert.equal((await answerTo(ws, `over-${i}`)).payload.result.isError, true, `refused read ${i}`)
    }
    readCall(ws, tid, 'one-too-many', 3)
    await until(() => ws.frames.some((f) => f.type === 'stop_generation' && f.payload.thread_id === tid), 'the turn being stopped', 5000)
    ws.emit({ type: 'turn_aborted', thread_id: tid, payload: {} })
    const res = await req
    assert.equal(res.status, 422)
    assert.match((await res.json()).error.message, /read_omitted_instructions/)
    assert.equal(ws.frames.filter((f) => f.type === 'tool_result' && f.payload.tool_call_id === 'one-too-many').length, 0, 'the stopped turn gets no further answer')
    assert.equal(h.sockets().flatMap((s) => s.userMessages()).filter((m) => String(m.text ?? '').includes('name the branch')).length, 1, 'the request is not sent again')
  } finally { await h.bridge.close().catch(() => {}); h.restore() }
})
