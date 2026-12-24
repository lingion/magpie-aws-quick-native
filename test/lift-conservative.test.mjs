// Text leaves the user's message only when it is unmistakably a block the
// client wrapped. Anything quoted, partial or ambiguous stays where it is, so
// the user's own words are never moved out of the turn.
import test from 'node:test'
import assert from 'node:assert/strict'
import { liftClientContext, splitCompactionHandoff } from '../lib/native.mjs'

const before = [{ role: 'user', content: 'set up the project' }, { role: 'assistant', content: 'Done.' }]
const after = (content) => liftClientContext([...before, { role: 'user', content }])
const part = (text) => ({ type: 'text', text })
const PAIR = '<command-message>deploy</command-message>\n<command-name>/deploy</command-name>'
const SKILL = 'Deploy to staging: run the deploy script and report the result.'
const REMINDER = '<system-reminder>\nA notice from the client.\n</system-reminder>'
const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }

test('a slash command without arguments stays the request of the turn', () => {
  for (const content of [[part(PAIR), part(SKILL)], PAIR, [part(PAIR)]]) {
    const { convo, lifted } = after(content)
    assert.equal(convo.length, 3, 'the request is still there')
    assert.deepEqual(convo[2].content, content)
    assert.equal(lifted, '')
  }
})

test('a reminder beside a bare slash command is lifted, the command and its reference stay', () => {
  const { convo, lifted } = after([part(REMINDER), part(PAIR), part(SKILL)])
  assert.deepEqual(convo[2].content, [part(PAIR), part(SKILL)])
  assert.match(lifted, /A notice from the client/)
  assert.ok(!lifted.includes('Deploy to staging'))
  const joined = after(`look${REMINDER}`)
  assert.equal(joined.convo[2].content, 'look')
})

test('a bare slash command stays the same once it is an older turn', () => {
  const messages = [{ role: 'user', content: [part(PAIR), part(SKILL)] }, { role: 'assistant', content: 'deployed' }, { role: 'user', content: 'thanks' }]
  const { convo } = liftClientContext(messages)
  assert.deepEqual(convo, messages)
})

const untouched = (said) => {
  const { convo, lifted } = after(said)
  assert.deepEqual(convo.at(-1).content, said)
  assert.equal(lifted, '')
}

test('a hook line quoted inside the words of the user is not taken out, nor what follows it', () => {
  untouched('The terminal shows this line:\nPreToolUse:Bash hook additional context: blocked by policy\nWhich hook prints it, and how do I turn it off?')
  untouched('PostToolUse:Write hook additional context: Concord: no claim.\nPlease add the missing test for parseDate now.')
  untouched('Question: where is the hook additional context printed, and how do I turn it off?')
})

test('a message of hook reports and the model line alone is still the client’s context', () => {
  for (const notice of [
    'PreToolUse:Bash hook additional context: a\n\nUserPromptSubmit hook additional context: b',
    'SessionStart:startup hook additional context: c\nYou are powered by the model aws-quick/smart.',
    'You are powered by the model gemini-2.5-pro.',
    'You are powered by the model named Sonnet 4.5. The exact model ID is claude-sonnet-4-5-20250929. Assistant knowledge cutoff is January 2026.',
  ]) {
    const { convo, lifted } = liftClientContext([...before, { role: 'user', content: notice }, { role: 'user', content: 'go on' }])
    assert.deepEqual(convo.map((m) => m.content), ['set up the project', 'Done.', 'go on'], notice)
    assert.ok(lifted.length > 0)
    for (const line of notice.split('\n').filter(Boolean)) assert.ok(lifted.includes(line), line)
  }
})

test('the model line followed by words of the user is left whole, not cut at a dot', () => {
  untouched('You are powered by the model named Sonnet 4.5. Is that true?')
  untouched('You are powered by the model gemini-2.5-pro.\nfix the parser')
})

const HANDOFF_LINE = 'This session is being continued from a previous conversation that ran out of context.'

test('a message that quotes the compaction sentence on its own line is not a hand-off', () => {
  for (const said of [
    `After compaction the first message reads:\n${HANDOFF_LINE} The summary below covers it.\nWhy does it forget my rules?`,
    `My session starts with:\n${HANDOFF_LINE}\nWhy?`,
  ]) {
    for (const content of [said, [part(said)]]) {
      assert.equal(splitCompactionHandoff([...before, { role: 'user', content }]), null, said)
    }
  }
})

test('a hand-off behind the client’s own blocks is still recognised', () => {
  const env = '<environment_context>\n<cwd>/w</cwd>\n</environment_context>'
  for (const front of ['', `${REMINDER}\n\n`, `${REMINDER}\n${env}\n`]) {
    const r = splitCompactionHandoff([{ role: 'user', content: `${front}${HANDOFF_LINE}\nNOTES-1` }])
    assert.equal(r?.context, 'NOTES-1', front)
    assert.ok(!front || r.convo[0].content.includes('A notice from the client'), 'the blocks in front are kept for lifting')
  }
})

test('XML or JSX the user wrote is not taken for a client block', () => {
  untouched('<system.webServer>\n  <rewrite><rules><rule name="a" /></rules></rewrite>\n</system.webServer>')
  untouched('<Tooltip>\n  <Button label="x" />\n</Tooltip>\nwhy does this not render?')
  untouched('<environment>\n  <name>prod</name>\n</environment>\nwhat does this set?')
  untouched('<rules>\n  <rule/>\n</rules>')
  untouched('<UserAgent>\nMozilla\n</UserAgent>')
  untouched('<systemProperties>\n<a/>\n</systemProperties>')
})

test('a reminder in a part behind an image is lifted like any other', () => {
  const { convo, lifted } = after([part('what is in this picture?'), image, part(REMINDER), part('answer briefly')])
  assert.deepEqual(convo.at(-1).content, [part('what is in this picture?'), image, part('answer briefly')])
  assert.match(lifted, /A notice from the client/)
})

test('a client block quoted in a part behind an image stays with the words of the user', () => {
  const said = [image, part('<environment_context>\n<cwd>/w</cwd>\n</environment_context>')]
  const { convo, lifted } = after(said)
  assert.deepEqual(convo.at(-1).content, said)
  assert.equal(lifted, '')
})

// A real hook report often runs over several lines. It arrives as a user
// message of its own beside the request.
const REPORT = 'PreToolUse:Bash hook additional context: [current time] 2026-01-01 10:00:00\nA write landed in a linked work tree and was claimed for this session.'
const call = { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'sh', arguments: '{}' } }] }
const result = { role: 'tool', tool_call_id: 'c1', content: 'ok' }

const liftsReport = (messages, report = REPORT) => {
  const { convo, lifted } = liftClientContext(messages)
  assert.deepEqual(convo, messages.filter((m) => m.content !== report && m.content?.[0]?.text !== report))
  assert.ok(lifted.includes(report), lifted)
}

test('a multi-line hook report in front of the request is lifted whole', () => {
  for (const content of [REPORT, [part(REPORT)]]) {
    liftsReport([...before, { role: 'user', content }, { role: 'user', content: 'go on' }])
  }
})

test('a multi-line hook report behind the request is lifted whole', () => {
  for (const content of [REPORT, [part(REPORT)]]) {
    liftsReport([...before, { role: 'user', content: 'fix the parser' }, { role: 'user', content }])
  }
})

test('a multi-line hook report behind a tool result is lifted whole', () => {
  liftsReport([...before, { role: 'user', content: 'run it' }, call, result, { role: 'user', content: REPORT }])
})

test('a message that does not begin with a hook line is not taken for a report', () => {
  const said = `Why does this appear?\n${REPORT}`
  for (const content of [said, [part('look at this'), part(REPORT)], [part(REPORT), image]]) {
    const messages = [...before, { role: 'user', content }, { role: 'user', content: 'go on' }]
    const { convo, lifted } = liftClientContext(messages)
    assert.deepEqual(convo, messages)
    assert.equal(lifted, '')
  }
})

test('a multi-line report that is the only user-side message of its turn stays', () => {
  untouched(REPORT)
})

const SECOND = 'Stop hook additional context: x\nmore of it'
const QUOTED = 'PostToolUse:Write hook additional context: Concord: no claim.\nPlease add the missing test for parseDate now.'
const users = (...contents) => contents.map((content) => ({ role: 'user', content }))

test('a quoted hook line with a question stays when only a one-line notice stands beside it', () => {
  const notice = 'UserPromptSubmit hook additional context: x'
  const { convo, lifted } = liftClientContext([...before, ...users(notice, QUOTED)])
  assert.deepEqual(convo, [...before, ...users(QUOTED)])
  assert.equal(lifted, notice)
})

test('messages that all could be a report or a notice are not lifted on each other’s account', () => {
  for (const group of [users(REPORT, QUOTED), users(REPORT, SECOND)]) {
    const messages = [...before, ...group]
    const { convo, lifted } = liftClientContext(messages)
    assert.deepEqual(convo, messages)
    assert.equal(lifted, '')
  }
})

test('a reminder-only message is no companion for a quoted hook line', () => {
  const { convo } = liftClientContext([...before, ...users(REMINDER, QUOTED)])
  assert.deepEqual(convo, [...before, ...users(QUOTED)])
})

test('a conversation of nothing but multi-line reports stays as written', () => {
  const messages = users(REPORT, SECOND)
  assert.deepEqual(liftClientContext(messages).convo, messages)
})

test('behind a compaction hand-off, reports stay the request unless a real one stands beside them', () => {
  const handoff = `${HANDOFF_LINE}\nNOTES-1`
  const alone = splitCompactionHandoff(users(handoff, REPORT, SECOND))
  assert.deepEqual(alone.convo, users(REPORT, SECOND))
  assert.deepEqual(liftClientContext(alone.convo).convo, users(REPORT, SECOND))
  const asked = splitCompactionHandoff(users(handoff, REPORT, 'go on'))
  assert.deepEqual(liftClientContext(asked.convo).convo, users('go on'))
})
