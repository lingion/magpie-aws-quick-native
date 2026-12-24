// A compaction request is recognised by the shape the client sends, not by its
// words turning up somewhere. A message that only mentions them used to leave
// the device path and lose the model's tool calls.
import test from 'node:test'
import assert from 'node:assert/strict'
import { compactionKind } from '../lib/compaction.mjs'

const PREAMBLE = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n- Tool calls will be REJECTED and will waste your only turn.\n\n'
const REMINDER = '\n\nREMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> block followed by a <summary> block. Tool calls will be rejected and you will fail the task.'
const SO_FAR = 'Your task is to create a detailed summary of the conversation so far, paying close attention to the user\'s explicit requests and your previous actions.'
const THIS = 'Your task is to create a detailed summary of this conversation. This summary will be placed at the start of a continuing session.'
const RECENT = 'Your task is to create a detailed summary of the RECENT portion of the conversation — the messages that follow earlier retained context.'
const user = (content) => ({ role: 'user', content })
const kind = (...messages) => compactionKind({ messages })

test('every wording Claude Code sends is recognised, with or without its preamble', () => {
  for (const wording of [SO_FAR, THIS, RECENT]) {
    for (const content of [wording, PREAMBLE + wording + REMINDER]) {
      assert.equal(kind(user('fix a.js'), { role: 'assistant', content: 'done' }, user(content)), 'claude', content.slice(0, 80))
    }
  }
})

test('the request is recognised behind the client\'s setup block and after other text when the client\'s closing line ends it', () => {
  assert.equal(kind(user(`<system-reminder>\nrules\n</system-reminder>\n${SO_FAR}`)), 'claude')
  assert.equal(kind(user([{ type: 'text', text: 'an interrupted message' }, { type: 'text', text: PREAMBLE + SO_FAR + REMINDER }])), 'claude')
  assert.equal(kind(user(SO_FAR), { role: 'system', content: 'late setup' }), 'claude')
})

test('an ordinary message that contains the phrase is not a compaction request', () => {
  for (const content of [
    'In compaction.mjs we match the phrase "create a detailed summary of the conversation so far". Is that regex too loose? Run the tests.',
    `Why does this prompt fail?\n${SO_FAR}\nPlease check the handler.`,
    `Look at this:\n\`\`\`\n${SO_FAR}${REMINDER}\n\`\`\``,
    `<system-reminder>\nCLAUDE.md: when asked, create a detailed summary of the conversation so far.\n</system-reminder>\nfix the bug in a.js`,
    'Please create a detailed summary of this conversation and save it to notes.md.',
  ]) assert.equal(kind(user(content)), '', content.slice(0, 80))
})

test('a request with a tool loop running after the message is not a compaction request', () => {
  const call = { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'exec', arguments: '{}' } }] }
  assert.equal(kind(user(SO_FAR), call, { role: 'tool', tool_call_id: 'c1', content: 'ok' }), '')
})
