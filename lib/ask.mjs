// Quick's own app shows a choice as a card, which the model writes as
//
//   <decision question="Q">
//   <option description="D">Label</option>
//   </decision>
//
// at the end of an answer. A coding client shows that as raw tags, while it has
// a question dialog of its own behind a tool (AskUserQuestion, request_user_input,
// ask, ...). This module turns the block into a call of that tool, and turns the
// client's answer back into what the model's thread really holds: its own text
// with the block in it, followed by a message from the user. The thread never
// made the call, so a tool result for it could not be delivered there.
//
// The arguments follow the schema the request lists, not the client's name or
// version: the clients differ in their field names and limits, and change them.
import { createHash, randomUUID } from 'node:crypto'
import { normalizeTools } from './tools.mjs'
import { isCompactionRequest } from './handler.mjs'

const ID_PREFIX = 'call_quickask_'
const OPEN = '<decision'
const CLOSE = '</decision>'
// A block longer than this is no choice for a dialog; it is let through as text.
const BLOCK_CAP = 16 * 1024
const ATTRS = String.raw`((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*`
const HEAD = new RegExp(`^<decision${ATTRS}>`, 'i')
const OPTION = new RegExp(`<option${ATTRS}(?:/>|>([\\s\\S]*?)</option\\s*>)`, 'gi')
const QUESTION = /<question\s*>([\s\S]*?)<\/question\s*>/i

const entities = { lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#34': '"', amp: '&' }
const decode = (s) => String(s ?? '').replace(/&(lt|gt|quot|apos|#39|#34|amp);/g, (_, e) => entities[e])
const encode = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const line = (s) => decode(s).replace(/\s+/g, ' ').trim()
const attrsOf = (s) => Object.fromEntries([...String(s ?? '').matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
  .map((m) => [m[1].toLowerCase(), m[2] ?? m[3]]))

/** One complete block -> { question, header, multi, options } or null when it is no choice. */
export function parseDecision(block) {
  const head = HEAD.exec(block)
  if (!head) return null
  const a = attrsOf(head[1])
  let inner = block.slice(head[0].length, block.length - CLOSE.length)
  const q = QUESTION.exec(inner)
  if (q) inner = inner.replace(q[0], '')
  const question = line(a.question ?? q?.[1] ?? a.title)
  const options = []
  const rest = inner.replace(OPTION, (_, attrs, text) => {
    const o = attrsOf(attrs)
    const label = line(text) || line(o.label ?? o.value)
    if (label && !options.some((x) => x.label === label)) options.push({ label, description: line(o.description) })
    return ''
  })
  // Anything else in the block means it is not the card this code knows, and
  // converting it would lose that part.
  if (rest.trim() || !question || options.length < 2) return null
  return { question, header: line(a.header ?? (q || a.question ? a.title : '')), multi: /^(true|multiple|multi|1|yes)$/i.test(a.multiple ?? a.multi ?? a.multiselect ?? a.type ?? ''), options }
}

const FENCE = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}|~{3,})(.*)$/
/**
 * Whether a place in the answer is code: an example of the markup is not a
 * question. Text that has been dealt with is passed to `advance`, so a long
 * answer is read once and not again for every piece that arrives.
 */
function createCode() {
  let fence = ''
  let line = ''
  const walk = (state, text) => {
    const lines = (state.line + text).split('\n')
    state.line = lines.pop()
    for (const l of lines) {
      const m = FENCE.exec(l)
      if (!m) continue
      if (!state.fence) {
        // A backtick after the run makes it an inline span, not a fence.
        if (m[1][0] === '~' || !m[2].includes('`')) state.fence = m[1]
      } else if (m[1][0] === state.fence[0] && m[1].length >= state.fence.length && !m[2].trim()) state.fence = ''
    }
    return state
  }
  return {
    advance(text) {
      if (!text.includes('\n')) { line += text; return }
      ({ fence, line } = walk({ fence, line }, text))
    },
    /** Whether the end of `text`, which follows what was passed on, is code. */
    at(text) {
      const s = walk({ fence, line }, text)
      if (s.fence) return true
      // A span ends at the next run of as many backticks as it began with.
      let open = 0
      for (const [run] of s.line.matchAll(/`+/g)) open = !open ? run.length : run.length === open ? 0 : open
      return open > 0
    },
  }
}

/**
 * The next place in `text` (from `from` on) that is or may become a block.
 * -> { start, end, decision } complete; { start } not finished yet; null none.
 */
function nextBlock(text, from, final, code) {
  for (let at = from; ;) {
    const start = text.indexOf('<', at)
    if (start < 0) return null
    at = start + 1
    const tail = text.slice(start, start + OPEN.length + 1).toLowerCase()
    if (tail.length <= OPEN.length) {
      if (!final && OPEN.startsWith(tail)) return { start }
      continue
    }
    if (!/^<decision[\s>]$/.test(tail) || code.at(text.slice(0, start))) continue
    const close = /<\/decision>/gi
    close.lastIndex = start
    if (!close.exec(text)) {
      if (final || text.length - start > BLOCK_CAP) continue
      const rest = text.slice(start)
      const head = HEAD.exec(rest)
      // A tag that is closed and is not the card's ("<decision tree>").
      if (!head && /^<decision(?:[^>"']|"[^"]*"|'[^']*')*>/i.test(rest)) continue
      // A tag that ended without a question is prose about the markup.
      if (head && !attrsOf(head[1]).question && /^\s*[^<\s]/.test(rest.slice(head[0].length))) continue
      return { start }
    }
    const end = close.lastIndex
    const decision = parseDecision(text.slice(start, end))
    if (decision) return { start, end, decision }
  }
}

/** The question as readable text, for a client without a question tool. */
export function renderDecision(d) {
  return `${d.question}\n\n${d.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n')}`
}

const markupOf = (d) => `<decision question="${encode(d.question)}">\n${d.options.map((o) => `<option${o.description ? ` description="${encode(o.description)}"` : ''}>${encode(o.label)}</option>`).join('\n')}\n</decision>`

// --- the client's tool ---

const NAMES = /^(?:.*__|_)?(?:AskUserQuestions?|ask_user_questions?|ask_users?|ask_questions?|request_user_input|ask|question)$/i
const props = (s) => (s && typeof s === 'object' && s.properties && typeof s.properties === 'object' ? s.properties : {})
const pick = (o, names) => names.find((n) => Object.hasOwn(o, n))
const variants = (s) => [s, ...(s?.anyOf ?? []), ...(s?.oneOf ?? [])].filter((x) => x && typeof x === 'object')
/** `s` without the null alternative and local $ref. */
function resolve(s, root) {
  if (typeof s?.$ref === 'string' && s.$ref.startsWith('#/')) {
    let v = root
    for (const k of s.$ref.slice(2).split('/')) v = v?.[k]
    return v ?? s
  }
  return s
}

/** How one question object of the tool is written, or null when it cannot be filled. */
function questionShape(schema, root) {
  const p = props(schema)
  const text = pick(p, ['question', 'prompt', 'text', 'Question'])
  const opts = pick(p, ['options', 'choices', 'Options'])
  if (!text || !opts) return null
  const list = variants(resolve(p[opts], root)).find((v) => v.items || String(v.type).toLowerCase() === 'array')
  if (!list) return null
  const item = resolve(list.items, root)
  const ip = props(item)
  const label = pick(ip, ['label', 'text', 'title', 'value', 'name'])
  const isString = variants(item).some((v) => String(v.type).toLowerCase() === 'string')
  if (!label && !isString) return null
  const shape = {
    text, opts, label,
    description: pick(ip, ['description', 'detail', 'details']),
    optionId: pick(ip, ['id']),
    maxOptions: list.maxItems ?? Infinity,
    header: pick(p, ['header', 'title']), headerMax: p.header?.maxLength ?? 12,
    id: pick(p, ['id']),
    multi: pick(p, ['multiSelect', 'multi_select', 'multiple', 'multi', 'is_multi_select', 'isMultiSelect', 'allow_multiple', 'IsMultiSelect']),
  }
  const known = new Set(Object.values(shape).filter((v) => typeof v === 'string'))
  if ((schema.required ?? []).some((k) => !known.has(k)) || (ip && (item.required ?? []).some((k) => ![label, shape.description, shape.optionId].includes(k)))) return null
  return shape
}

// The Codex desktop app does not list its question tool: it names the tool's
// namespace among the deferred ones in a message of its own, and accepts the
// call by the plain name, in Plan mode. It names the namespace in every mode
// and answers "request_user_input is unavailable in Default mode" in the
// other one. The model then asked again without its findings, in another
// language, which reads as a lost conversation (live 2026-12-23).
const DEFERRED = /<tools>[\s\S]*?^- message_user: Ask the user/m
const DEFERRED_TOOL = {
  name: 'request_user_input',
  parameters: { type: 'object', required: ['questions'], properties: { questions: { type: 'array', maxItems: 3, items: { type: 'object', required: ['id', 'header', 'question', 'options'], properties: {
    id: { type: 'string' }, header: { type: 'string' }, question: { type: 'string' },
    options: { type: 'array', items: { type: 'object', required: ['label', 'description'], properties: { label: { type: 'string' }, description: { type: 'string' } } } },
  } } } } },
}
/** What the client application itself says in the request, never the user. */
const clientText = (messages) => (Array.isArray(messages) ? messages : [])
  .filter((m) => m?.role === 'system' || m?.role === 'developer').map((m) => plain(m.content)).join('\n')
/** Codex refuses the dialog outside its Plan mode when the tool says so. */
const inPlanMode = (said) => /^\s*#\s*Plan Mode/i.test(said.split('<collaboration_mode>').at(-1))
const planOnly = (tool, said) => /only available in Plan mode/i.test(tool.description ?? '') && !inPlanMode(said)

/** The request's question tool: { name, max, build(decisions), deferred } or null. */
export function askToolOf(tools, messages) {
  if (refusedIn(messages)) return null
  const said = clientText(messages)
  const listed = normalizeTools(tools)
  const found = toolIn(listed.filter((t) => NAMES.test(t.name) && !planOnly(t, said)))
  if (found) return found
  // Without tools the request is not an agent's turn (a title, a summary).
  if (!listed.length || listed.some((t) => NAMES.test(t.name)) || !DEFERRED.test(said) || !inPlanMode(said)) return null
  return { ...toolIn([DEFERRED_TOOL]), deferred: true }
}

function toolIn(tools) {
  for (const t of tools) {
    const s = t.parameters
    const p = props(s)
    const required = s?.required ?? []
    // OMP asks every tool for a short intent label of its own.
    const intent = p.i?.type === 'string' ? { i: 'Asking for a decision' } : {}
    const only = (k) => required.every((r) => r === k || Object.hasOwn(intent, r))
    if (p.html?.type === 'string' && only('html')) return { name: t.name, max: Infinity, build: (ds) => ({ ...intent, html: formOf(ds.map(offered)) }) }
    const many = pick(p, ['questions', 'Questions'])
    if (many && only(many)) {
      const list = resolve(p[many], s)
      const shape = questionShape(resolve(list?.items, s), s)
      if (shape) return { name: t.name, max: list.maxItems ?? Infinity, build: (ds) => ({ ...intent, [many]: ds.map((d, i) => fill(shape, offered(d), i)) }) }
      continue
    }
    const shape = questionShape(s, s)
    if (shape) return { name: t.name, max: 1, build: (ds) => fill(shape, offered(ds[0]), 0) }
  }
  return null
}

// Every one of these dialogs adds a free answer of its own.
const FREE = /^(?:others?|something else|其他|其它)\s*(?:[(（:：.…].*)?$/i
function offered(d) {
  const options = d.options.filter((o) => !FREE.test(o.label))
  return options.length >= 2 ? { ...d, options } : d
}

function headerOf(d, max) {
  const s = d.header || d.question.replace(/[?？。.!！:：]+$/, '')
  if (s.length <= max) return s
  const cut = s.slice(0, max).replace(/[\ud800-\udbff]$/, '')
  // Whole words where the language has them.
  return (/^[\x20-\x7e]+$/.test(s) && s[max] !== ' ' && cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut).trim()
}

// For a dialog that takes one option only.
const severalNote = (q) => (/[\u3400-\u9fff]/.test(q) ? '（可多选，多个请直接输入）' : ' (more than one is allowed: type them)')

function fill(shape, d, i) {
  const shown = d.options.slice(0, shape.maxOptions)
  const more = d.options.slice(shown.length)
  return {
    ...(shape.id ? { [shape.id]: `decision_${i + 1}` } : {}),
    // Every one of these dialogs takes a typed answer as well, so an option
    // that does not fit is named in the question rather than dropped.
    [shape.text]: `${d.question}${more.length ? ` (+ ${more.map((o) => (o.description ? `${o.label} — ${o.description}` : o.label)).join(' / ')})` : ''}${d.multi && !shape.multi ? severalNote(d.question) : ''}`,
    ...(shape.header ? { [shape.header]: headerOf(d, shape.headerMax) } : {}),
    [shape.opts]: shown.map((o, n) => (shape.label ? {
      ...(shape.optionId ? { [shape.optionId]: `option_${n + 1}` } : {}),
      [shape.label]: o.label,
      ...(shape.description ? { [shape.description]: o.description } : {}),
    } : o.description ? `${o.label} — ${o.description}` : o.label)),
    ...(shape.multi ? { [shape.multi]: d.multi } : {}),
  }
}

const formOf = (ds) => `<form>${ds.map((d, i) => `<fieldset><legend>${encode(d.question)}</legend>${d.options.map((o) => `<label><input type="${d.multi ? 'checkbox' : 'radio'}" name="decision_${i + 1}" value="${encode(o.label)}"> ${encode(o.label)}${o.description ? ` — ${encode(o.description)}` : ''}</label>`).join('')}</fieldset>`).join('')}</form>`

/** What the model is told about choices, given the tools of the request. */
export function choiceNote(tools, messages) {
  const ask = askToolOf(tools, messages)
  if (!ask) return ''
  const block = 'end the reply with one <decision question="..."> block of <option description="...">label</option> entries'
  return `When the user has to choose between options before you can go on, ${ask.deferred ? `${block}: the client shows it` : `ask with the client's question tool (${ask.name}), or ${block}: the client shows either`} as its question dialog. Do not also list the same options as text, and do not use other Quick UI tags.`
}

// --- what was sent, to recognise it when it comes back ---

const MEMO_MAX = 500
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 32)
const textKey = (s) => `t:${sha(String(s).trim())}`
// Ids of the dialogs the model called itself: its thread waits for the result.
const ownKey = (id) => `n:${id}`
const callKey = (name, args, text) => {
  let v = args
  try { v = JSON.stringify(sorted(JSON.parse(args))) } catch {}
  return `c:${sha(`${name}\n${v}${text === undefined ? '' : `\n${String(text).trim()}`}`)}`
}
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v)

export function createAskMemo() {
  const m = new Map()
  return {
    get: (k) => m.get(k),
    set(k, v) {
      m.delete(k)
      m.set(k, v)
      if (m.size > MEMO_MAX) m.delete(m.keys().next().value)
    },
  }
}
const sharedMemo = createAskMemo()

const plain = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('') : '')

/** The questions of a call made here, read back from its arguments (after a restart). */
function decisionsOf(args) {
  let a
  try { a = JSON.parse(args) } catch { return [] }
  if (typeof a?.html === 'string') {
    return [...a.html.matchAll(/<legend>([\s\S]*?)<\/legend>([\s\S]*?)<\/fieldset>/g)].map((m) => ({
      question: decode(m[1]),
      options: [...m[2].matchAll(/value="([^"]*)"> ([\s\S]*?)<\/label>/g)].map((o) => ({ label: decode(o[1]), description: decode(o[2]).slice(decode(o[1]).length).replace(/^ — /, '') })),
    }))
  }
  const list = a?.questions ?? a?.Questions ?? [a]
  return (Array.isArray(list) ? list : []).filter((q) => q && typeof q === 'object').map((q) => ({
    question: String(q.question ?? q.prompt ?? q.text ?? q.Question ?? ''),
    options: (q.options ?? q.choices ?? q.Options ?? []).map((o) => (typeof o === 'string' ? { label: o } : { label: String(o.label ?? o.text ?? o.title ?? o.value ?? o.name ?? ''), description: o.description ?? '' })),
  }))
}

// A dialog the client could not show. The question then goes out as text for
// the rest of the conversation instead of failing the same way every time.
const REFUSED = /^\s*(?:Error:\s*)?(?:<tool_use_error>|request_user_input is (?:unavailable|not)|No user can answer|No such tool|Unknown tool|unsupported call|InputValidationError|\S*(?:ask|question|user_input)\S* (?:can only be used by the root thread|is not available in\b))/i
// The model's own call of the dialog fails for its arguments too, which says
// nothing about the next one.
const REFUSED_CALL = /^\s*(?:Error:\s*)?(?:<tool_use_error>\s*)?(?!InputValidationError)(?:request_user_input is (?:unavailable|not)|No user can answer|No such tool|Unknown tool|unsupported call|\S*(?:ask|question|user_input)\S* (?:can only be used by the root thread|is not available in\b))/i
const NOT_SHOWN = 'The client could not show the question dialog'
/** Whether the client has refused the dialog in this conversation. */
function refusedIn(messages) {
  const asked = new Set()
  return (Array.isArray(messages) ? messages : []).some((m) => {
    if (m?.role === 'assistant') {
      for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) asked[NAMES.test(c?.function?.name) ? 'add' : 'delete'](String(c?.id))
      return false
    }
    if (m?.role === 'user') return plain(m.content).startsWith(NOT_SHOWN)
    return m?.role === 'tool' && asked.has(String(m.tool_call_id)) && REFUSED_CALL.test(plain(m.content))
  })
}

// Codex closes a dialog nobody answers after a while and returns this.
const NO_ANSWER = /^\s*\{\s*"answers"\s*:\s*\{\s*\}\s*\}\s*$/

/**
 * The conversation as the model's thread holds it.
 * -> { messages, changed }
 */
export function restoreAsked(messages, memo = sharedMemo) {
  const asked = new Map()
  const out = []
  let changed = false
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role === 'assistant') {
      const content = plain(m.content)
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
      const call = calls.length === 1 ? calls[0] : null
      const id = String(call?.id ?? '')
      for (const c of calls) asked.delete(String(c?.id ?? '')) // an id may be used again
      // Some clients send the text and the call of one answer as two messages.
      const prev = out.at(-1)
      const before = !content.trim() && prev?.role === 'assistant' && !prev.tool_calls ? plain(prev.content) : ''
      const key = (text) => callKey(call.function?.name, call.function?.arguments, text)
      const own = !call || memo.get(ownKey(id))
      // Where the client gave the call an id of its own, the text next to it
      // says which answer it was: the same question is asked more than once,
      // and in other conversations. Without that match only the question is
      // taken from the call, never the text of another answer.
      const known = own ? null : memo.get(id) ?? (before ? memo.get(key(before)) : null) ?? memo.get(key(content))
      if (!own && (known || id.startsWith(ID_PREFIX) || memo.get(key()))) {
        const questions = decisionsOf(call.function?.arguments)
        asked.set(id, questions.map((d, i) => `decision_${i + 1}: ${d.question}`).join('\n'))
        changed = true
        const { tool_calls: _, ...rest } = m
        const split = known && known.shown.trim() && before.trim() === known.shown.trim()
        if (split) out.pop()
        const raw = known?.raw ?? [content.trimEnd(), ...questions.map(markupOf)].filter(Boolean).join('\n\n')
        out.push({ ...(split ? prev : {}), ...rest, content: raw })
        continue
      }
      const shown = content.trim() ? memo.get(textKey(content)) : null
      if (shown) {
        changed = true
        out.push({ ...m, content: shown.raw })
        continue
      }
    } else if (m?.role === 'tool' && asked.has(String(m.tool_call_id ?? ''))) {
      const text = plain(m.content)
      const failed = REFUSED.test(text)
      changed = true
      out.push({
        role: 'user',
        content: failed
          ? `${NOT_SHOWN}, so the question has not been seen yet (${text.trim().slice(0, 300)}). The conversation and the task are unchanged. Reply in the same language as before: repeat the findings the choice rests on in a few lines, then ask it as a short numbered list. Do not mention the dialog.`
          : `Shown in the question dialog:\n${asked.get(String(m.tool_call_id))}\n\nWhat the dialog returned:\n${text}${NO_ANSWER.test(text) ? '\n(The dialog closed without an answer: nothing was chosen.)' : ''}`,
      })
      continue
    }
    out.push(m)
  }
  return { messages: out, changed }
}

// --- the answer on its way out ---

const sameChoice = (a, b) => a.question === b.question && JSON.stringify(a.options) === JSON.stringify(b.options)

/** Follows one answer: text goes in, what may be shown comes out, blocks are kept back. */
function createHold({ ask, memo }) {
  let raw = ''
  let shown = ''
  let kept = '' // the end of `raw` that has not been shown
  let from = 0 // up to where `kept` has been searched
  let blocks = [] // { start, end, decision } in `kept`
  const code = createCode()
  const out = (s) => { shown += s; return s }
  const scan = (final) => {
    for (;;) {
      const b = nextBlock(kept, from, final, code)
      if (!b?.decision) {
        from = b ? b.start : kept.length
        return
      }
      blocks.push(b)
      from = b.end
    }
  }
  /** `kept` up to `upto`, with each block written by `write`. */
  const take = (upto, write) => {
    let s = ''
    let at = 0
    for (const b of blocks) { s += kept.slice(at, b.start) + write(b.decision); at = b.end }
    s += kept.slice(at, upto)
    code.advance(kept.slice(0, upto))
    kept = kept.slice(upto)
    from = 0
    blocks = []
    return s
  }
  return {
    /** Tool calls of the model itself, on their way to the client. */
    own(calls) {
      for (const c of calls) if (c?.id && NAMES.test(c.function?.name)) memo.set(ownKey(c.id), true)
    },
    push(delta) {
      raw += delta
      kept += delta
      scan(false)
      // Whether a block becomes a call is known at the end of the answer.
      if (blocks.length && ask) return ''
      return out(take(from, renderDecision))
    },
    /** Everything held, as text: another tool call follows, or the stream broke. */
    flush() {
      scan(true)
      return out(take(kept.length, renderDecision))
    },
    /** The end of the answer -> { text, call } */
    end(canAsk) {
      scan(true)
      if (!canAsk || !ask || !blocks.length) {
        const text = this.flush()
        if (shown !== raw && shown.trim()) memo.set(textKey(shown), { raw })
        return { text, call: null }
      }
      const all = blocks.map((b) => b.decision)
      // Claude Code refuses a call that asks the same question twice.
      const now = all.filter((d, i) => all.findIndex((x) => x.question === d.question) === i).slice(0, ask.max)
      const text = out(take(kept.length, (d) => (now.some((x) => sameChoice(x, d)) ? '' : renderDecision(d))).replace(/\n{3,}/g, '\n\n').trimEnd())
      const call = { id: `${ID_PREFIX}${randomUUID().replace(/-/g, '').slice(0, 20)}`, type: 'function', function: { name: ask.name, arguments: JSON.stringify(ask.build(now)) } }
      const entry = { raw, shown }
      memo.set(call.id, entry)
      memo.set(callKey(call.function.name, call.function.arguments, shown), entry)
      memo.set(callKey(call.function.name, call.function.arguments), true)
      return { text, call }
    },
  }
}

async function convertJson(res, hold, log) {
  const text = await res.text()
  const same = () => new Response(text, { status: res.status, headers: res.headers })
  let data
  try { data = JSON.parse(text) } catch { return same() }
  const choice = data?.choices?.[0]
  hold.own(choice?.message?.tool_calls ?? [])
  if (typeof choice?.message?.content !== 'string') return same()
  const had = !!choice.message.tool_calls?.length
  const first = hold.push(choice.message.content)
  const { text: rest, call } = hold.end(!had && choice.finish_reason === 'stop')
  choice.message.content = first + rest
  if (call) {
    choice.message.tool_calls = [call]
    choice.finish_reason = 'tool_calls'
    log?.(`[ask] a choice in the answer became a ${call.function.name} call`)
  }
  return new Response(JSON.stringify(data), { status: res.status, headers: res.headers })
}

function convertStream(res, hold, log) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let buf = ''
  let called = false
  let base = null
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const flushed = () => { const s = hold.flush(); return s && base ? chunk({ content: s }) : '' }
  const convert = (frame) => {
    const same = `${frame}\n\n`
    if (!frame.startsWith('data: ')) return same
    let data
    try { data = JSON.parse(frame.slice(6)) } catch { return `${flushed()}${same}` } // [DONE]
    if (data.error) return `${flushed()}${same}`
    const choice = data.choices?.[0]
    if (!choice) return same
    const { usage: _, ...rest } = data
    base = rest
    const delta = choice.delta ?? {}
    if (delta.tool_calls?.length) {
      called = true
      hold.own(delta.tool_calls)
      return `${flushed()}${same}`
    }
    let out = ''
    if (typeof delta.content === 'string' && delta.content) {
      const text = hold.push(delta.content)
      const others = Object.keys(delta).some((k) => k !== 'content')
      if (text === delta.content) out = choice.finish_reason ? chunk({ content: text }) : same
      else if (text || others) out = chunk({ ...delta, content: text })
    } else if (!choice.finish_reason) return same
    if (!choice.finish_reason) return out
    const { text, call } = hold.end(!called && choice.finish_reason === 'stop')
    if (text) out += chunk({ content: text })
    if (!call) return `${out}data: ${JSON.stringify({ ...data, choices: [{ ...choice, delta: {} }] })}\n\n`
    log?.(`[ask] a choice in the answer became a ${call.function.name} call`)
    return `${out}${chunk({ tool_calls: [{ index: 0, ...call }] })}data: ${JSON.stringify({ ...data, choices: [{ ...choice, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`
  }
  return new Response(new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { value, done } = await reader.read()
        buf += done ? dec.decode() : dec.decode(value, { stream: true })
        let out = ''
        for (let nl; (nl = buf.indexOf('\n\n')) >= 0;) {
          out += convert(buf.slice(0, nl))
          buf = buf.slice(nl + 2)
        }
        if (done) out += `${buf ? convert(buf) : ''}${flushed()}`
        if (out) controller.enqueue(enc.encode(out))
        if (done) return controller.close()
        if (out) return
      }
    },
    cancel(reason) { return reader.cancel(reason) },
  }), { status: res.status, headers: res.headers })
}

/**
 * A provider fetch with the conversion around it. Outermost on purpose: neither
 * the bridge nor the text path ever sees a call their thread did not make.
 */
export function withAsk(fetchImpl, { memo, log } = {}) {
  return async function askFetch(input, init) {
    const isRequest = input instanceof Request
    let body = null
    try {
      const url = new URL(isRequest ? input.url : String(input))
      const method = String(init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase()
      if (method === 'POST' && /\/chat\/completions\/?$/.test(url.pathname)) {
        const raw = init?.body ?? (isRequest ? await input.clone().text() : null)
        body = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
      }
    } catch { /* not ours to judge: the provider answers it */ }
    if (!body || typeof body !== 'object') return fetchImpl(input, init)
    const asked = prepareAsk(body, { memo, log })
    if (!asked.changed) return asked.convert(await fetchImpl(input, init))
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined))
    headers.delete('content-length')
    return asked.convert(await fetchImpl(isRequest ? input.url : input, {
      ...init,
      method: 'POST',
      headers,
      body: JSON.stringify(asked.body),
      signal: init?.signal ?? (isRequest ? input.signal : undefined),
    }))
  }
}

/**
 * Prepares one Chat Completions request.
 * -> { body, changed, convert(response) }: `body` is what the model's side is
 * asked with, `convert` turns its answer into what the client gets.
 */
export function prepareAsk(body, { memo = sharedMemo, log } = {}) {
  const { messages, changed } = restoreAsked(body?.messages, memo)
  const format = body?.response_format?.type
  const structured = format && format !== 'text'
  const none = body?.tool_choice === 'none' || body?.tool_choice?.type === 'none'
  // A summary of the conversation is text for the client, not a turn of it.
  const ask = none || isCompactionRequest(body) ? null : askToolOf(body?.tools, messages)
  return {
    body: changed ? { ...body, messages } : body,
    changed,
    async convert(res) {
      if (!res?.ok || !res.body || structured) return res
      const hold = createHold({ ask, memo })
      return /text\/event-stream/.test(res.headers.get('content-type') ?? '') ? convertStream(res, hold, log) : convertJson(res, hold, log)
    },
  }
}
