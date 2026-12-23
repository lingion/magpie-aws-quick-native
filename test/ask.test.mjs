// A choice the model writes as Quick's own <decision> card becomes the client's
// question dialog, and the answer reaches the thread as an ordinary message.
import test from 'node:test'
import assert from 'node:assert/strict'
import { askToolOf, choiceNote, createAskMemo, parseDecision, prepareAsk, restoreAsked, withAsk } from '../lib/ask.mjs'
import { isCompactionRequest } from '../lib/handler.mjs'

const keep = setInterval(() => {}, 1000)
test.after(() => clearInterval(keep))

const card = '<decision question="Which store?">\n<option description="Fast &amp; in memory">Redis</option>\n<option description="On disk">SQLite</option>\n</decision>'
const str = { type: 'string' }
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const fn = (name, parameters) => ({ type: 'function', function: { name, description: name, parameters } })
const READ = fn('Read', obj({ file_path: str }))
const CLIENTS = {
  claude: fn('AskUserQuestion', obj({
    questions: { type: 'array', minItems: 1, maxItems: 4, items: obj({ question: str, header: str, options: { type: 'array', minItems: 2, maxItems: 4, items: obj({ label: str, description: str, preview: str }, ['label', 'description']) }, multiSelect: { type: 'boolean', default: false } }) },
    answers: { type: 'object' }, annotations: { type: 'object' }, metadata: { type: 'object' },
  }, ['questions'])),
  codex: fn('request_user_input', obj({
    questions: { type: 'array', items: obj({ id: str, header: str, question: str, options: { type: 'array', items: obj({ label: str, description: str }) } }) },
  })),
  ompForm: fn('ask', obj({ i: str, html: str })),
  ompPlain: fn('ask', obj({ html: str })),
  ompOld: fn('_ask', obj({
    questions: { type: 'array', items: obj({ id: str, question: str, options: { type: 'array', items: obj({ label: str, description: str }, ['label']) }, multi: { type: 'boolean' }, recommended: { type: 'number' } }, ['id', 'question', 'options']) },
  })),
  antigravity: fn('ask_question', obj({
    questions: { type: 'array', minItems: 1, items: obj({ question: str, options: { type: 'array', minItems: 2, items: str }, is_multi_select: { type: 'boolean' } }, ['question', 'options']) },
  })),
}
const body = (tools, messages = [{ role: 'user', content: 'go' }], more = {}) => ({ model: 'smart', stream: true, tools: [READ, ...tools], messages, ...more })
const json = (content, more = {}) => new Response(JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content, ...more }, finish_reason: more.tool_calls ? 'tool_calls' : 'stop' }] }), { headers: { 'content-type': 'application/json' } })
function sse(deltas, finish = 'stop', cut = 0) {
  const f = (delta, fin = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'smart', choices: [{ index: 0, delta, finish_reason: fin }] })}\n\n`
  const all = new TextEncoder().encode(`${f({ role: 'assistant', content: '' })}${deltas.map((d) => f(typeof d === 'string' ? { content: d } : d)).join('')}${finish ? f({}, finish) : ''}data: [DONE]\n\n`)
  const parts = []
  for (let i = 0; i < all.length; i += cut || all.length) parts.push(all.slice(i, i + (cut || all.length)))
  return new Response(new ReadableStream({ pull(c) { const p = parts.shift(); p ? c.enqueue(p) : c.close() } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}
async function readSse(res) {
  const frames = (await res.text()).split('\n\n').filter(Boolean).map((l) => l.slice(6))
  assert.equal(frames.at(-1), '[DONE]')
  const chunks = frames.slice(0, -1).map((l) => JSON.parse(l))
  const deltas = chunks.flatMap((c) => c.choices.map((x) => x.delta))
  return {
    texts: deltas.map((d) => d.content ?? '').filter(Boolean),
    text: deltas.map((d) => d.content ?? '').join(''),
    calls: deltas.flatMap((d) => d.tool_calls ?? []),
    finish: chunks.flatMap((c) => c.choices.map((x) => x.finish_reason)).filter(Boolean),
  }
}
const argsOf = (call) => JSON.parse(call.function.arguments)
const ask = async (tool, content, opt = {}) => {
  const memo = createAskMemo()
  const out = await readSse(await prepareAsk(body(tool ? [tool] : []), { memo }).convert(sse([content], 'stop', opt.cut)))
  return { ...out, memo }
}

test('each client gets its own question format', async () => {
  const of = async (tool) => {
    const r = await ask(tool, `Two ways.\n\n${card}`)
    assert.equal(r.text, 'Two ways.')
    assert.deepEqual(r.finish, ['tool_calls'])
    assert.equal(r.calls.length, 1)
    assert.equal(r.calls[0].function.name, tool.function.name)
    assert.match(r.calls[0].id, /^[A-Za-z0-9_-]{1,64}$/)
    return argsOf(r.calls[0])
  }
  const options = [{ label: 'Redis', description: 'Fast & in memory' }, { label: 'SQLite', description: 'On disk' }]
  assert.deepEqual(await of(CLIENTS.claude), { questions: [{ question: 'Which store?', header: 'Which store', options, multiSelect: false }] })
  assert.deepEqual(await of(CLIENTS.codex), { questions: [{ id: 'decision_1', header: 'Which store', question: 'Which store?', options }] })
  assert.deepEqual(await of(CLIENTS.ompOld), { questions: [{ id: 'decision_1', question: 'Which store?', options, multi: false }] })
  assert.deepEqual(await of(CLIENTS.antigravity), { questions: [{ question: 'Which store?', options: ['Redis — Fast & in memory', 'SQLite — On disk'], is_multi_select: false }] })
  assert.deepEqual(await of(CLIENTS.ompForm), { i: 'Asking for a decision', html: '<form><fieldset><legend>Which store?</legend><label><input type="radio" name="decision_1" value="Redis"> Redis — Fast &amp; in memory</label><label><input type="radio" name="decision_1" value="SQLite"> SQLite — On disk</label></fieldset></form>' })
})

test('a client that puts its tools in a namespace is asked by the listed name', () => {
  const t = structuredClone(CLIENTS.codex)
  t.function.name = 'codex_app__request_user_input'
  assert.equal(askToolOf([READ, t]).name, 'codex_app__request_user_input')
})

test('a tool that only sounds like a question tool is not used', () => {
  assert.equal(askToolOf([fn('ask', obj({ query: str }))]), null)
  assert.equal(askToolOf([fn('AskUserQuestion', obj({ questions: CLIENTS.claude.function.parameters.properties.questions, token: str }))]), null)
  assert.equal(askToolOf([fn('mcp__db__query', obj({ question: str, options: { type: 'array', items: str } }))]), null)
  assert.equal(askToolOf(undefined), null)
})

test('text before the block streams at once, whatever the chunk borders are', async () => {
  const all = `Two ways, a < b.\n\n${card}`
  for (const size of [1, 2, 7, 50]) {
    const parts = all.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g'))
    const r = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo: createAskMemo() }).convert(sse(parts, 'stop', 13)))
    assert.equal(r.text.trimEnd(), 'Two ways, a < b.', `size ${size}`)
    assert.equal(r.calls.length, 1)
  }
  const early = await ask(null, 'plain')
  assert.deepEqual(early.texts, ['plain'])
})

test('without a question tool the block is a readable numbered list', async () => {
  const r = await ask(null, `Two ways.\n\n${card}`)
  assert.equal(r.text, 'Two ways.\n\nWhich store?\n\n1. Redis — Fast & in memory\n2. SQLite — On disk')
  assert.deepEqual(r.finish, ['stop'])
  assert.equal(r.calls.length, 0)
})

test('text about the markup is left alone', async () => {
  for (const text of [
    'The plugin turns `<decision question="Q">` into a dialog.',
    `Example:\n\n\`\`\`xml\n${card}\n\`\`\`\nThat is all.`,
    'An unfinished <decision question="Q">\n<option>A</option>',
    '<decision question="Only one?">\n<option>A</option>\n</decision>',
    '<decision question="Q">\nwords\n<option>A</option><option>B</option>\n</decision>',
    'A <decisionTree> and a <',
    'if a <decision then b',
  ]) {
    const r = await ask(CLIENTS.claude, text)
    assert.equal(r.text, text)
    assert.equal(r.calls.length, 0)
    const cut = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo: createAskMemo() }).convert(sse(text.split(''))))
    assert.equal(cut.text, text)
  }
})

test('an answer with another tool call keeps that call and shows the choice as text', async () => {
  const tool = { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Read', arguments: '{}' } }] }
  const r = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo: createAskMemo() }).convert(sse([`${card}\n`, tool], 'tool_calls')))
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0].id, 'c1')
  assert.match(r.text, /^Which store\?\n\n1\. Redis/)
})

test('a stream that breaks off or fails loses no text', async () => {
  const r = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo: createAskMemo() }).convert(sse([`A. ${card} B`], null)))
  assert.match(r.text, /^A\. Which store\?[\s\S]*SQLite — On disk B$/)
  assert.equal(r.calls.length, 0)
  const failed = new Response('{"error":{"message":"x"}}', { status: 429 })
  assert.equal(await prepareAsk(body([CLIENTS.claude])).convert(failed), failed)
})

test('several blocks become several questions, and what exceeds the limits is still shown', async () => {
  const one = (n) => `<decision question="Q${n}?"><option>A</option><option>B</option></decision>`
  const r = await ask(CLIENTS.claude, [1, 2, 3, 4, 5].map(one).join('\n'))
  assert.deepEqual(argsOf(r.calls[0]).questions.map((q) => q.question), ['Q1?', 'Q2?', 'Q3?', 'Q4?'])
  assert.match(r.text, /Q5\?\n\n1\. A\n2\. B/)
  const wide = await ask(CLIENTS.claude, `<decision question="Which?">${['A', 'B', 'C', 'D', 'E', 'F'].map((l) => `<option>${l}</option>`).join('')}</decision>`)
  const q = argsOf(wide.calls[0]).questions[0]
  assert.equal(q.options.length, 4)
  assert.equal(q.question, 'Which? (+ E / F)')
})

test('the free answer is left to the dialog, and one question is asked once', async () => {
  const one = '<decision question="Q?"><option>A</option><option>B</option><option>Other (tell me)</option></decision>'
  const r = await ask(CLIENTS.claude, `${one}\n${one}`)
  const { questions } = argsOf(r.calls[0])
  assert.equal(questions.length, 1)
  assert.deepEqual(questions[0].options.map((o) => o.label), ['A', 'B'])
  const ts = await ask(CLIENTS.claude, '<decision question="Q?"><option>Other</option><option>B</option></decision>')
  assert.equal(argsOf(ts.calls[0]).questions[0].options.length, 2)
  const plain = await ask(CLIENTS.ompPlain, one)
  assert.deepEqual(Object.keys(argsOf(plain.calls[0])), ['html'])
})

test('a non-streamed answer is converted too, structured output never is', async () => {
  const p = prepareAsk(body([CLIENTS.codex], undefined, { stream: false }), { memo: createAskMemo() })
  const c = (await (await p.convert(json(`Two.\n${card}`))).json()).choices[0]
  assert.equal(c.finish_reason, 'tool_calls')
  assert.equal(c.message.content, 'Two.')
  assert.equal(c.message.tool_calls[0].function.name, 'request_user_input')
  const s = prepareAsk(body([CLIENTS.codex], undefined, { response_format: { type: 'json_object' } }))
  const same = json(card)
  assert.equal(await s.convert(same), same)
})

test('tool_choice none gets text, not a call', async () => {
  const r = await readSse(await prepareAsk(body([CLIENTS.claude], undefined, { tool_choice: 'none' }), { memo: createAskMemo() }).convert(sse([card])))
  assert.equal(r.calls.length, 0)
  assert.match(r.text, /1\. Redis/)
})

test('the thread gets its own text back and the answer as a message', async () => {
  const raw = `Two ways.\n\n${card}`
  for (const [name, tool] of Object.entries(CLIENTS)) {
    const { text, calls, memo } = await ask(tool, raw)
    const { index: _, ...call } = calls[0]
    const back = [{ role: 'user', content: 'go' }, { role: 'assistant', content: text, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'Redis' }]
    const r = restoreAsked(back, memo).messages
    assert.equal(r.length, 3, name)
    assert.deepEqual(r[1], { role: 'assistant', content: raw }, name)
    assert.equal(r[2].role, 'user')
    assert.match(r[2].content, /Which store\?[\s\S]*Redis$/)
    // A client may write its own id, or send text and call as two messages.
    const other = structuredClone(back)
    other[1].tool_calls[0].id = other[2].tool_call_id = 'fc_rewritten'
    assert.equal(restoreAsked(other, memo).messages[1].content, raw, name)
    const split = [back[0], { role: 'assistant', content: text }, { role: 'assistant', content: null, tool_calls: [call] }, back[2]]
    assert.deepEqual(restoreAsked(split, memo).messages.map((m) => m.role), ['user', 'assistant', 'user'], name)
    // After a restart the block is written again from the call.
    const fresh = restoreAsked(back, createAskMemo()).messages[1].content
    assert.match(fresh, /^Two ways\.\n\n<decision question="Which store\?">\n<option/, name)
    assert.equal(parseDecision(fresh.slice(fresh.indexOf('<decision'))).options.length, 2, name)
  }
})

test('a choice shown as text goes back to the thread as it was written', async () => {
  const { text, memo } = await ask(null, `Two ways.\n\n${card}`)
  const back = [{ role: 'user', content: 'go' }, { role: 'assistant', content: text }, { role: 'user', content: '1' }]
  assert.equal(restoreAsked(back, memo).messages[1].content, `Two ways.\n\n${card}`)
})

test('other calls and results are untouched', () => {
  const messages = [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'x', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'AskUserQuestion', arguments: '{"questions":[]}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'A' }]
  const r = restoreAsked(messages, createAskMemo())
  assert.equal(r.changed, false)
  assert.deepEqual(r.messages, messages)
})

test('a dialog the client refused is asked as text from then on', async () => {
  const memo = createAskMemo()
  const first = await readSse(await prepareAsk(body([CLIENTS.codex]), { memo }).convert(sse([card])))
  const { index: _, ...call } = first.calls[0]
  const messages = [{ role: 'user', content: 'go' }, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'request_user_input is unavailable in Default mode' }]
  const next = prepareAsk(body([CLIENTS.codex], messages), { memo })
  assert.match(next.body.messages[2].content, /could not show the question dialog/)
  const r = await readSse(await next.convert(sse([card])))
  assert.equal(r.calls.length, 0)
  assert.match(r.text, /1\. Redis/)
})

test('the model is told about the dialog only where there is one', () => {
  assert.match(choiceNote([READ, CLIENTS.claude]), /AskUserQuestion/)
  assert.equal(choiceNote([READ]), '')
})

test('the provider fetch hands on the restored conversation and its own headers', async () => {
  const seen = []
  const memo = createAskMemo()
  const f = withAsk(async (input, init) => { seen.push({ url: String(input.url ?? input), headers: new Headers(init?.headers ?? input.headers), body: JSON.parse(init?.body ?? await input.text()) }); return sse([card]) }, { memo })
  const url = 'https://x.example/v1/chat/completions'
  const send = (messages) => ({ method: 'POST', headers: { 'x-claude-code-session-id': 'S' }, body: JSON.stringify(body([CLIENTS.claude], messages)) })
  const { calls: [{ index: _, ...call }] } = await readSse(await f(url, send([{ role: 'user', content: 'go' }])))
  const messages = [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'Redis' }]
  await readSse(await f(url, send(messages)))
  await readSse(await f(new Request(url, send(messages))))
  for (const s of seen.slice(1)) {
    assert.equal(s.url, url)
    assert.equal(s.headers.get('x-claude-code-session-id'), 'S')
    assert.equal(s.body.messages[1].content, card)
    assert.equal(s.body.messages[2].role, 'user')
  }
  const other = new Response('models')
  assert.equal(await withAsk(async () => other)('https://x.example/v1/models'), other)
})

test('letters that change length in lower case lose no text and hide no block', async () => {
  const out = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo: createAskMemo() }).convert(sse(['İİİİİİ if a <', ' b then', ' c'])))
  assert.equal(out.text, 'İİİİİİ if a < b then c')
  assert.equal((await ask(CLIENTS.claude, `İİ seç:\n\n${card}`)).calls.length, 1)
})

test('a long answer is read once, not again for every piece', async () => {
  const run = async (n) => {
    const t = performance.now()
    const out = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo: createAskMemo() }).convert(sse(Array.from({ length: n }, (_, i) => (i % 20 ? 'word' : ' <b>`\n')))))
    assert.equal(out.text.length, Array.from({ length: n }, (_, i) => (i % 20 ? 4 : 6)).reduce((a, b) => a + b))
    return performance.now() - t
  }
  await run(2000)
  const small = await run(5000)
  const large = await run(40000)
  // Eight times the text: a rescan of everything would take about 64 times as long.
  assert.ok(large < Math.max(small, 20) * 30, `${small} ms, then ${large} ms`)
})

test('two choices under the same question text both reach the user', async () => {
  const other = '<decision question="Which store?">\n<option>pg 1</option>\n<option>pg 2</option>\n</decision>'
  const out = await ask(CLIENTS.claude, `Cache:\n\n${card}\n\nMain:\n\n${other}`)
  assert.equal(argsOf(out.calls[0]).questions.length, 1)
  assert.match(out.text, /pg 1[\s\S]*pg 2/)
  const twice = await ask(CLIENTS.claude, `${card}\n\n${card}`)
  assert.equal(twice.text, '')
})

test('an example of the markup in any kind of code is not a question', async () => {
  for (const [before, after] of [
    ['1. Use:\n\n    ```html\n    ', '\n    ```\n'], ['- ```html\n  ', '\n  ```\n'], ['> ```html\n', '\n> ```\n'], ['Write `` ', ' `` here'],
  ]) {
    const out = await ask(CLIENTS.claude, `${before}${card}${after}`)
    assert.equal(out.calls.length, 0, before)
    assert.equal(out.text, `${before}${card}${after}`)
  }
  assert.equal((await ask(CLIENTS.claude, `\`\`\`npm i\`\`\` first.\n\n${card}`)).calls.length, 1)
})

test('without a question tool a block does not hold back the text after it', async () => {
  const out = await readSse(await prepareAsk(body([]), { memo: createAskMemo() }).convert(sse([card, ' one', ' two'])))
  assert.deepEqual(out.texts.slice(-2), [' one', ' two'])
  assert.match(out.text, /1\. Redis/)
})

test('prose about a decision tree is shown as it arrives', async () => {
  const out = await ask(CLIENTS.claude, 'x')
  assert.equal(out.text, 'x')
  const prose = await readSse(await prepareAsk(body([CLIENTS.claude])).convert(sse(['The <decision', ' tree> is ', 'good'])))
  assert.deepEqual(prose.texts.slice(-1), ['good'])
  assert.equal(prose.text, 'The <decision tree> is good')
  // A bracket inside an unfinished attribute is no end of the tag.
  const split = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo: createAskMemo() }).convert(sse(['<decision question="a > ', 'b?"><option>1</option><option>2</option></decision>'])))
  assert.equal(argsOf(split.calls[0]).questions[0].question, 'a > b?')
})

const developer = (content) => [{ role: 'developer', content }, { role: 'user', content: 'go' }]
const DEFERRED = '<tools>\nDeferred tool namespaces:\n- goals: Tools in the goals namespace.\n- message_user: Ask the user questions.\n</tools>'

test('Codex: a dialog that only Plan mode allows is used in Plan mode only', () => {
  const tool = structuredClone(CLIENTS.codex)
  tool.function.description = 'Request user input. This tool is only available in Plan mode.'
  const of = (messages) => askToolOf([READ, tool], messages)?.name
  const plan = '<collaboration_mode># Plan Mode (Conversational)\n</collaboration_mode>'
  const normal = '<collaboration_mode># Collaboration Mode: Default\nInstructions for Plan mode no longer apply.</collaboration_mode>'
  assert.equal(of(developer('')), undefined)
  assert.equal(of(developer(normal)), undefined)
  assert.equal(of(developer(plan)), 'request_user_input')
  assert.equal(of([...developer(plan), ...developer(normal)]), undefined)
  tool.function.description = 'Request user input. This tool is only available in Default or Plan mode.'
  assert.equal(of(developer(normal)), 'request_user_input')
})

const PLAN = '<collaboration_mode># Plan Mode (Conversational)\n</collaboration_mode>'

test('Codex desktop: outside Plan mode the choice stays in the answer, next to its findings', async () => {
  // The desktop app names message_user in every mode and refuses the dialog in
  // Default mode, which it does not mention in the request.
  const normal = '<collaboration_mode># Collaboration Mode: Default\n</collaboration_mode>'
  for (const messages of [developer(DEFERRED), developer(`${DEFERRED}\n${normal}`), developer(`${PLAN}\n${DEFERRED}\n${normal}`)]) {
    assert.equal(askToolOf([READ], messages), null)
    assert.equal(choiceNote([READ], messages), '')
    const out = await readSse(await prepareAsk(body([], messages), { memo: createAskMemo() }).convert(sse([`Bug 1 is in A.swift.\n\n${card}`])))
    assert.equal(out.calls.length, 0)
    assert.match(out.text, /Bug 1 is in A\.swift\.[\s\S]*1\. Redis/)
  }
})

test('after a refused dialog the model repeats its findings in the language of the conversation', async () => {
  const memo = createAskMemo()
  const { calls: [c] } = await readSse(await prepareAsk(body([CLIENTS.codex]), { memo }).convert(sse([card])))
  const next = prepareAsk(body([CLIENTS.codex], back(c, '', 'request_user_input is unavailable in Default mode')), { memo })
  assert.match(next.body.messages.at(-1).content, /same language/)
  assert.match(next.body.messages.at(-1).content, /findings/)
})

test('Codex desktop in Plan mode: the question tool it names without listing it is called by its plain name', async () => {
  const messages = developer(`${DEFERRED}\n${PLAN}`)
  const p = prepareAsk(body([], messages), { memo: createAskMemo() })
  const out = await readSse(await p.convert(sse([card])))
  assert.equal(out.calls[0].function.name, 'request_user_input')
  assert.deepEqual(Object.keys(argsOf(out.calls[0]).questions[0]).sort(), ['header', 'id', 'options', 'question'])
  // The model does not have that tool, so it is told about the block only.
  assert.match(choiceNote([READ], messages), /<decision/)
  assert.doesNotMatch(choiceNote([READ], messages), /request_user_input/)
  // Words of the user, or a request without tools, say nothing about the client.
  assert.equal(askToolOf([READ], [{ role: 'user', content: DEFERRED }]), null)
  assert.equal(askToolOf([], messages), null)
})

test('Codex: a dialog for the main thread only, and one that nobody answered', async () => {
  for (const [content, expected] of [['request_user_input can only be used by the root thread', /could not show/], ['{"answers":{}}', /nothing was chosen/]]) {
    const memo = createAskMemo()
    const { calls: [c] } = await readSse(await prepareAsk(body([CLIENTS.codex]), { memo }).convert(sse([card])))
    const next = prepareAsk(body([CLIENTS.codex], [{ role: 'user', content: 'go' }, { role: 'assistant', content: null, tool_calls: [c] }, { role: 'tool', tool_call_id: c.id, content }]), { memo })
    assert.match(next.body.messages.at(-1).content, expected)
  }
})

const toolCall = (id, fn) => ({ id, type: 'function', function: fn })
const back = (c, content, result, id = c.id) => [{ role: 'assistant', content, tool_calls: [toolCall(id, c.function)] }, { role: 'tool', tool_call_id: id, content: result }]

test('an answer that quotes words of an error is an answer', async () => {
  const memo = createAskMemo()
  const { calls: [c] } = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo }).convert(sse([card])))
  for (const result of ['Your questions have been answered: "Redis is not available in eu-west-1. Which store?"="Postgres".', '{"answers":{"a":{"answers":["X can only be used by the root thread"]}}}']) {
    const p = prepareAsk(body([CLIENTS.claude], [{ role: 'user', content: 'go' }, ...back(c, '', result)]), { memo })
    assert.match(p.body.messages.at(-1).content, /^Shown in the question dialog/)
    assert.equal((await readSse(await p.convert(sse([card])))).calls.length, 1)
  }
})

test("the model's own call of the dialog keeps its result, even when it repeats a question", async () => {
  const memo = createAskMemo()
  const { calls: [c] } = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo }).convert(sse([card])))
  const stream = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...toolCall('model1', c.function) }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`
  await (await prepareAsk(body([CLIENTS.claude]), { memo }).convert(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))).text()
  const messages = [{ role: 'user', content: 'go' }, ...back(c, null, 'Yes', 'model1')]
  assert.deepEqual(prepareAsk(body([CLIENTS.claude], messages), { memo }).body.messages, messages)
})

test('with ids changed by the client, an answer gets its own text back and never another one', async () => {
  const memo = createAskMemo()
  const one = async (text) => await readSse(await prepareAsk(body([CLIENTS.claude]), { memo }).convert(sse([`${text}\n\n${card}`])))
  const a = await one('I fixed A.')
  const b = await one('I dropped table B.')
  const p = prepareAsk(body([CLIENTS.claude], [...back(a.calls[0], a.text, 'Redis', 'x1'), ...back(b.calls[0], b.text, 'Redis', 'x2')]), { memo })
  assert.deepEqual([0, 2].map((i) => p.body.messages[i].content), [`I fixed A.\n\n${card}`, `I dropped table B.\n\n${card}`])
  const other = prepareAsk(body([CLIENTS.claude], back(a.calls[0], 'Something else.', 'Redis', 'x3')), { memo })
  assert.match(other.body.messages[0].content, /^Something else\.\n\n<decision/)
})

test('an id that is used again belongs to the newer call', async () => {
  const memo = createAskMemo()
  const { calls: [c] } = await readSse(await prepareAsk(body([CLIENTS.claude]), { memo }).convert(sse([card])))
  const read = [{ role: 'assistant', content: null, tool_calls: [toolCall('call_0', { name: 'Read', arguments: '{}' })] }, { role: 'tool', tool_call_id: 'call_0', content: 'FILE' }]
  assert.deepEqual(prepareAsk(body([CLIENTS.claude], [...back(c, '', 'Redis', 'call_0'), ...read]), { memo }).body.messages.slice(2), read)
})

test('after the client refused the dialog the model is not sent to it again', async () => {
  const fn = { name: 'request_user_input', arguments: '{}' }
  const refused = back({ function: fn }, null, 'request_user_input is unavailable in Default mode', 'm1')
  assert.equal(choiceNote([CLIENTS.codex], refused), '')
  assert.equal((await readSse(await prepareAsk(body([CLIENTS.codex], refused), { memo: createAskMemo() }).convert(sse([card])))).calls.length, 0)
  const bad = back({ function: fn }, null, '<tool_use_error>InputValidationError: questions', 'm1')
  assert.notEqual(choiceNote([CLIENTS.codex], bad), '')
  const memo = createAskMemo()
  const { calls: [c] } = await readSse(await prepareAsk(body([CLIENTS.codex]), { memo }).convert(sse([card])))
  const next = prepareAsk(body([CLIENTS.codex], back(c, '', 'request_user_input is unavailable in Default mode')), { memo })
  assert.equal(choiceNote(next.body.tools, next.body.messages), '')
})

test('a choice inside a compaction summary stays in the summary', async () => {
  const text = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation so far'
  const b = body([CLIENTS.claude], [{ role: 'user', content: 'hi' }, { role: 'user', content: text }])
  assert.equal(isCompactionRequest(b), true)
  const out = await readSse(await prepareAsk(b, { memo: createAskMemo() }).convert(sse([`<summary>Pending:\n${card}\n2. Next</summary>`])))
  assert.equal(out.calls.length, 0)
  assert.match(out.text, /Pending:[\s\S]*1\. Redis[\s\S]*2\. Next/)
})

test('a dialog that takes one option says that several were allowed', async () => {
  const several = card.replace('<decision ', '<decision multiple="true" ')
  assert.match(argsOf((await ask(CLIENTS.codex, several)).calls[0]).questions[0].question, /more than one is allowed/)
  assert.doesNotMatch(argsOf((await ask(CLIENTS.claude, several)).calls[0]).questions[0].question, /more than one/)
})

test('an answer that has a choice next to another call is restored for the thread', async () => {
  const memo = createAskMemo()
  const read = toolCall('c1', { name: 'Read', arguments: '{}' })
  const out = await prepareAsk(body([CLIENTS.claude]), { memo }).convert(json(`Reading.\n\n${card}`, { tool_calls: [read] }))
  const shown = (await out.json()).choices[0].message
  assert.doesNotMatch(shown.content, /<decision/)
  const m = prepareAsk(body([CLIENTS.claude], [shown, { role: 'tool', tool_call_id: 'c1', content: 'FILE' }]), { memo }).body.messages[0]
  assert.equal(m.content, `Reading.\n\n${card}`)
  assert.deepEqual(m.tool_calls, [read])
})

test('an option that does not fit the dialog keeps its description', async () => {
  const five = `<decision question="Which plan?">${['A', 'B', 'C', 'D', 'E'].map((l) => `<option description="does ${l}">${l}</option>`).join('')}</decision>`
  const q = argsOf((await ask(CLIENTS.claude, five)).calls[0]).questions[0]
  assert.equal(q.options.length, 4)
  assert.match(q.question, /E — does E/)
})

test('a header is not cut in the middle of a character', async () => {
  const { header } = argsOf((await ask(CLIENTS.claude, card.replace('Which store?', '选择数据库方案和缓存方🚀案吧'))).calls[0]).questions[0]
  assert.equal(header, '选择数据库方案和缓存方')
})
