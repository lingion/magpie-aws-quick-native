// OpenAI tools ⇄ Quick text convention.
//
// Quick's bidi protocol has no client-tool channel: its agent runtime owns the
// tool loop and executes ITS tools server-side (verified live — tool_start/
// tool_arguments/tool_result events, message_complete.tool_calls stays empty).
// But the underlying model will happily emit a caller-defined convention as
// plain text when the instruction is strong and inline (verified: a MANDATORY
// block in the user text produced exactly `<tool_call>{json}</tool_call>`).
//
// So we inject tool specs + rules into the message text, parse
// <tool_call>{"name":…,"arguments":{…}}</tool_call> blocks out of the streamed
// text, and surface them as OpenAI tool_calls. Results come back as role:'tool'
// messages, rendered into the next turn's text by renderDelta.

import { byteLen, escapedBytes, fitBytes } from './translate.mjs'

/** OpenAI tools[] → compact spec list (function tools only). */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const t of tools) {
    const fn = t?.function ?? t
    if (!fn || typeof fn.name !== 'string' || !fn.name) continue
    // OpenAI uses `parameters`; Anthropic-style shims may send `input_schema`.
    const schema = fn.parameters ?? fn.input_schema
    out.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} },
    })
  }
  return out
}

const COLLIDING_WEB_SEARCH_RE = /^web[_-]?search$/i

/**
 * Alias client tool names that collide with Quick's runtime prohibition
 * ("Do not attempt to use the web_search tool") so the forbidden name never
 * appears in the client tool list. Callers restore the original name on
 * tool_call output so clients and session hashes remain unaware of the alias.
 */
export function aliasClientTools(tools) {
  const toUpstream = new Map()
  const toClient = new Map()
  if (!Array.isArray(tools) || !tools.length) return { tools: tools ?? [], toUpstream, toClient }
  const taken = new Set(tools.map((t) => t.name.toLowerCase()))
  const mapped = tools.map((t) => {
    if (!COLLIDING_WEB_SEARCH_RE.test(t.name)) return t
    if (toUpstream.has(t.name)) return { ...t, name: toUpstream.get(t.name) }
    let alias = `client_${t.name}`
    let suffix = 2
    while (taken.has(alias.toLowerCase())) alias = `client_${t.name}_${suffix++}`
    taken.add(alias.toLowerCase())
    toUpstream.set(t.name, alias)
    toClient.set(alias, t.name)
    return { ...t, name: alias }
  })
  return { tools: mapped, toUpstream, toClient }
}

/** Rewrite a named tool_choice to its upstream alias when present. */
export function aliasToolChoice(toolChoice, toUpstream) {
  if (!toUpstream?.size || !toolChoice || typeof toolChoice !== 'object') return toolChoice
  if (typeof toolChoice.function?.name === 'string' && toUpstream.has(toolChoice.function.name)) {
    return { ...toolChoice, function: { ...toolChoice.function, name: toUpstream.get(toolChoice.function.name) } }
  }
  if (toolChoice.type === 'tool' && typeof toolChoice.name === 'string' && toUpstream.has(toolChoice.name)) {
    return { ...toolChoice, name: toUpstream.get(toolChoice.name) }
  }
  return toolChoice
}

function toolSpecLine(t, stats) {
  const params = JSON.stringify(boundedParameters(t, stats))
  return `- ${t.name}: ${t.description || '(no description)'}\n  parameters: ${params}`
}

// JSON-Schema annotation keywords that cost bytes but carry no structure.
const SCHEMA_ANNOTATIONS = new Set([
  'description', 'title', 'examples', 'example', 'default', '$comment',
  'deprecated', 'readOnly', 'writeOnly', 'markdownDescription',
])
const SCHEMA_NESTED = new Set(['properties', 'patternProperties', '$defs', 'definitions'])
const SCHEMA_SINGLE = new Set(['items', 'additionalProperties', 'contains', 'propertyNames', 'if', 'then', 'else', 'not'])
const SCHEMA_ARRAY = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems'])

/** Strip annotation keywords recursively; keeps types/required/enum/structure. */
export function slimSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 8) return schema
  const out = {}
  for (const [k, v] of Object.entries(schema)) {
    if (SCHEMA_ANNOTATIONS.has(k)) continue
    if (SCHEMA_NESTED.has(k) && v && typeof v === 'object') {
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, slimSchema(pv, depth + 1)]))
    } else if (SCHEMA_SINGLE.has(k) && v && typeof v === 'object') {
      out[k] = slimSchema(v, depth + 1)
    } else if (SCHEMA_ARRAY.has(k) && Array.isArray(v)) {
      out[k] = v.map((x) => slimSchema(x, depth + 1))
    } else {
      out[k] = v
    }
  }
  return out
}

/** Per-tool schema cap: beyond this, degrade to a bare object schema. */
const SCHEMA_CAP = 3072

function boundedParameters(t, stats) {
  const slim = slimSchema(t.parameters)
  const json = JSON.stringify(slim)
  if (byteLen(json) <= SCHEMA_CAP) return slim
  if (stats) { stats.truncated = true; stats.toolsTrimmed = true }
  // Still too big: keep only the top-level shape so the model knows it takes an object.
  const required = Array.isArray(t.parameters?.required) ? t.parameters.required : []
  return { type: 'object', properties: {}, ...(required.length ? { required } : {}) }
}

function compactDescription(desc, maxChars = 160) {
  const s = String(desc || '').replace(/\s+/g, ' ').trim()
  if (!s) return '(no description)'
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s
}

function formatType(schema, depth = 0) {
  if (!schema || typeof schema !== 'object') return 'any'
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const vals = schema.enum.slice(0, 6).map((v) => JSON.stringify(v))
    if (schema.enum.length > 6) vals.push('…')
    return vals.join('|')
  }
  const union = schema.anyOf || schema.oneOf
  if (Array.isArray(union) && union.length && depth < 2) {
    return union.slice(0, 4).map((x) => formatType(x, depth + 1)).join('|')
  }
  const t = Array.isArray(schema.type) ? schema.type.join('|') : schema.type
  if (t === 'array' || schema.items) {
    return `${depth < 2 && schema.items ? formatType(schema.items, depth + 1) : 'any'}[]`
  }
  if ((t === 'object' || schema.properties) && schema.properties && typeof schema.properties === 'object' && depth < 2) {
    const req = new Set(Array.isArray(schema.required) ? schema.required : [])
    const entries = Object.entries(schema.properties)
    const parts = entries.slice(0, 10).map(([k, v]) => `${k}${req.has(k) ? '!' : '?'}:${formatType(v, depth + 1)}`)
    if (entries.length > 10) parts.push('…')
    return `{${parts.join(',')}}`
  }
  return t || 'any'
}

/** Compact typed signature keeping all parameter names, required (!), types and enums. */
export function compactToolLine(t) {
  const props = t.parameters?.properties && typeof t.parameters.properties === 'object'
    ? t.parameters.properties
    : {}
  const req = new Set(Array.isArray(t.parameters?.required) ? t.parameters.required : [])
  const params = Object.entries(props)
    .map(([k, v]) => `${k}${req.has(k) ? '!' : '?'}: ${formatType(v, 0)}`)
    .join(', ')
  return `- ${t.name}(${params}): ${compactDescription(t.description)}`
}

/**
 * The instruction block prepended to the text we send upstream.
 * @param {Array} tools normalized tools (may be empty → returns '')
 * @param {string|object} [toolChoice] body.tool_choice
 */
// Quick rejects user_message.text over 64 KB; a huge toolset alone can eat
// most of that, so the preamble degrades: full JSON schema → compact typed
// signatures (keeps param names/types) → lite (name+desc) → namesOnly.
const PREAMBLE_CAP = 40 * 1024

export function buildToolPreamble(tools, toolChoice, { compact = false, lite = false, namesOnly = false, reminder = false, stats } = {}) {
  if (!tools.length) return ''
  // OpenAI: 'auto'|'required'|'none'|{type:'function',function:{name}}
  // Anthropic-style shims: {type:'auto'|'any'|'none'|'tool', name?}
  const tc = typeof toolChoice === 'object' && toolChoice !== null ? toolChoice : null
  const openAiName = tc?.function?.name
  const anthropicName = tc?.type === 'tool' ? tc.name : undefined
  const forced = openAiName ?? anthropicName
    ?? (toolChoice === 'required' || tc?.type === 'any' ? true : false)
  const only = typeof forced === 'string' ? tools.filter((t) => t.name === forced) : tools
  const shown = only.length ? only : tools
  const must = forced
    ? only.length === 1 && typeof forced === 'string'
      ? `This request requires the client tool "${forced}" — reply with only its <tool_call> block.`
      : 'This request requires a client tool — reply with <tool_call> block(s) only.'
    : ''
  // Reused threads already carry the full spec in Quick's server-side
  // history, and everything sent in `text` stays there: re-sending a 30 KB
  // spec every turn grew the reported context ~10k tokens per request and
  // made Claude Code auto-compact after a couple of questions. Keep only a
  // short reminder so the convention stays salient.
  if (reminder) {
    return [
      '[Client tool calling — reminder]',
      `The client tools described earlier in this conversation are still available: ${shown.slice(0, 80).map((t) => t.name).join(', ')}.`,
      'To call one, reply with ONLY <tool_call>{"name":"<tool_name>","arguments":{<json arguments>}}</tool_call> block(s), no other text; after a [tool_result …] message arrives, continue in plain text.',
      must,
    ].filter(Boolean).join('\n')
  }
  const assemble = (specs, header) => [
    '[Client tool calling]',
    'The application you are assisting exposes the tools below; it executes them on the user\'s machine and returns each result as a [tool_result …] message.',
    'This channel has no native function-calling API — the <tool_call> marker below is the only way to invoke these tools.',
    'When the task needs one of them, reply with ONLY a block in this format (no other text):',
    '<tool_call>{"name":"<tool_name>","arguments":{<json arguments>}}</tool_call>',
    'Guidelines:',
    '- one block per call; several blocks are allowed for parallel calls;',
    '- "arguments" is a JSON object matching the parameters schema (! = required);',
    '- after a [tool_result …] message arrives, continue the task in plain text;',
    '- earlier [tool_result …] blocks may be truncated or omitted; when the task needs current file or command output, call the tools again instead of guessing from memory;',
    must,
    header,
    specs,
  ].filter(Boolean).join('\n')
  // Lite/names tiers cap each description — verbose tool docs otherwise keep
  // the "lite" preamble in the tens of KB and it still gets shed downstream.
  const desc = (t) => String(t.description || '(no description)').slice(0, 200)
  const compactSpecs = shown.map(compactToolLine).join('\n')
  const liteSpecs = shown.map((t) => `- ${t.name}: ${desc(t)}`).join('\n')
  const namesSpecs = shown.map((t) => `- ${t.name}`).join('\n')
  const compactHeader = 'Tools provided by the client (compact signatures; ! = required):'
  const liteHeader = 'Tools provided by the client (parameter schemas omitted — use the tool name and reasonable arguments):'
  const namesHeader = 'Tools provided by the client (names only — infer arguments from each tool\'s purpose):'
  if (namesOnly) return assemble(namesSpecs, namesHeader)
  if (lite) return assemble(liteSpecs, liteHeader)
  if (compact) return assemble(compactSpecs, compactHeader)
  let out = assemble(shown.map((t) => toolSpecLine(t, stats)).join('\n'), 'Tools provided by the client:')
  if (byteLen(out) > PREAMBLE_CAP) {
    // 20+ Claude-Code-sized schemas can exceed the 64 KB message cap on their
    // own — try compact typed signatures first so param names/types survive.
    out = assemble(compactSpecs, compactHeader)
    if (stats) { stats.truncated = true; stats.toolsTrimmed = true }
  }
  if (byteLen(out) > PREAMBLE_CAP) {
    out = assemble(liteSpecs, liteHeader)
    if (stats) { stats.truncated = true; stats.toolsTrimmed = true }
  }
  return out
}

const OPEN_TAG = '<tool_call>'
const CLOSE_TAG = '</tool_call>'

/** Longest suffix of `buf` that is a proper prefix of `tag` (0 if none). */
function heldPrefixLen(buf, tag) {
  const max = Math.min(buf.length, tag.length - 1)
  for (let k = max; k >= 1; k--) {
    if (buf.endsWith(tag.slice(0, k))) return k
  }
  return 0
}

// A fence line, also when it is quoted or stands in a list.
const FENCE_LINE = /^(?:[ \t>]|(?:[-*+]|\d+[.)])[ \t])*(`{3,}|~{3,})([^\n]*)/

// Four columns of indentation, and what opens a list item, under which the same
// indentation only continues the item.
const INDENTED = /^(?: {4}| {0,3}\t)/
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/

/** How many block quote marks `l` starts with. */
const quoteDepth = (l) => /^[ \t>]*/.exec(l)[0].split('>').length - 1

/**
 * Follows the text already passed on, to tell whether what comes next is code:
 * a call shown inside a fence, an indented block or inline backticks is an
 * example and is never run. Every method takes the text that would follow what
 * `advance` has seen.
 */
function createCodeTracker() {
  // `quote` and `item` say what the open fence stands in.
  const start = { fence: '', quote: 0, item: false, blank: true, block: false, list: false, after: false }
  let state = start
  let line = ''
  const fenceStep = (open, l) => {
    const m = FENCE_LINE.exec(l)
    if (!m) return open
    // A backtick after a backtick run makes it an inline span, not a fence.
    if (!open) return m[1][0] === '~' || !m[2].includes('`') ? m[1] : ''
    return m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim() ? '' : open
  }
  /** Whether `l`, which has text on it, belongs to an indented code block. */
  const indented = (st, l) => !st.fence && INDENTED.test(l) && (st.block || (st.blank && !st.list))
  /**
   * A fence ends with the block quote or list item around it, closed or not. A
   * line that would close it anyway is left to do that.
   */
  const leave = (st, l) => {
    if (!st.fence || !fenceStep(st.fence, l)) return st
    const out = quoteDepth(l) < st.quote || (st.item && st.blank && /^\S/.test(l) && !LIST_ITEM.test(l))
    return out ? { ...st, fence: '' } : st
  }
  const step = (before, l) => {
    const st = leave(before, l)
    if (st.fence) return { ...st, fence: fenceStep(st.fence, l), blank: !l.trim() }
    // What is left of the line a call ended on is not a blank line.
    if (!l.trim()) return { ...st, blank: !st.after, after: false }
    if (indented(st, l)) return { ...st, block: true, blank: false, after: false }
    const list = LIST_ITEM.test(l) || (st.list && !(st.blank && /^\S/.test(l)))
    const fence = fenceStep('', l)
    // In a list item: on the line that opens it, or indented under it.
    const item = LIST_ITEM.test(l) || (list && /^(?: {2}|\t)/.test(l))
    return { fence, quote: quoteDepth(FENCE_LINE.exec(l)?.[0] ?? ''), item, blank: false, block: false, list, after: false }
  }
  /** `next` is what is known to follow `s` on its last line. */
  const walk = (s, next = '') => {
    const lines = (line + s).split('\n')
    const last = lines.pop()
    let st = lines.reduce(step, state)
    // Until the line has more than indentation and quote marks, more may come.
    if (/[^ \t>\r]/.test(last + next)) st = leave(st, last + next)
    return { st, fence: st.fence, line: last }
  }
  return {
    advance(s) {
      if (!s.includes('\n')) line += s
      else {
        const lines = (line + s).split('\n')
        line = lines.pop()
        state = lines.reduce(step, state)
      }
    },
    fenced: (s, next) => !!walk(s, next).fence,
    lineStart: (s) => !walk(s).line.trim(),
    /** Whether the line `s` ends in is indented code, given that text follows. */
    indented(s) {
      const w = walk(s)
      return indented(w.st, w.line)
    },
    /**
     * True in a fence or an indented block. Otherwise the lengths of the
     * backtick runs on this line that no run has closed yet: each opens a span
     * only if one as long follows, and is ordinary text if none does.
     */
    at(s) {
      const w = walk(s, '<') // the tag or object that follows
      if (w.fence || indented(w.st, w.line)) return true
      const runs = [...w.line.matchAll(/`+/g)].map(([run]) => run.length)
      const open = new Set()
      for (let i = 0; i < runs.length; i++) {
        const close = runs.indexOf(runs[i], i + 1)
        if (close < 0) open.add(runs[i])
        else i = close
      }
      return open
    },
    /** A call or a block has just ended, part way through a line. */
    reset() {
      state = { ...start, list: state.list || LIST_ITEM.test(line), blank: false, after: true }
      line = ''
    },
  }
}

/**
 * Tells whether a run of one of the lengths in `open` follows the tag or object
 * fed to it, on the line where that ends, and so makes it part of an inline
 * span. Backticks in its JSON strings are data. It reads each character once:
 * `feed` takes what has arrived since the last call and is null until more has.
 */
function spanScanner(open, tag) {
  let skip = tag ? OPEN_TAG.length : 0
  let json // undecided until the first character that is not blank
  let newline = false
  let ended = false
  let depth = 0
  let inStr = false
  let esc = false
  let run = 0 // backticks seen so far in a run that may still grow
  let close = 0 // characters of CLOSE_TAG matched so far
  let result = null
  const step = (ch) => {
    if (json === undefined) {
      if (!/\S/.test(ch)) { newline ||= ch === '\n'; return null }
      json = ch === '{'
      ended = !json
      if (!json && newline) return false
    }
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      return null
    }
    if (ch === '`') { run++; return null }
    if (run) {
      if (open.has(run)) return true
      run = 0
    }
    if (ended) return ch === '\n' ? false : null
    if (tag) {
      close = ch === CLOSE_TAG[close] ? close + 1 : ch === '<' ? 1 : 0
      ended = close === CLOSE_TAG.length
    }
    if (ch === '"') inStr = true
    else if (!tag && ch === '{') depth++
    else if (!tag && ch === '}') ended = --depth === 0
    return null
  }
  return {
    feed(chunk) {
      for (let i = 0; i < chunk.length && result === null; i++) {
        if (skip) skip--
        else result = step(chunk[i])
      }
      return result
    },
    /** Nothing more will arrive: the answer for what was fed. */
    end: () => result ?? open.has(run),
  }
}

/**
 * Text held until its line says whether it is code. Chunks are only collected
 * while `scan` cannot tell, so that each costs no more than its own length.
 */
function holdFor(scan, text) {
  const parts = [text]
  return {
    /** Null while still undecided; otherwise everything held, to be read again. */
    push(delta) {
      parts.push(delta)
      return scan.feed(delta) === null ? null : parts.join('')
    },
    text: () => parts.join(''),
  }
}

/**
 * The first of `indexes` in `s` whose tag or object is not shown as code, as
 * {at, wait}; `wait` is set when the rest of the line has to arrive to tell, and
 * reads it. `at` is -1 if there is none. `final` says nothing more will arrive.
 */
function firstShown(s, indexes, code, final) {
  for (const at of indexes) {
    const open = code.at(s.slice(0, at))
    if (open === true) continue
    if (!open.size) return { at, wait: null }
    const rest = s.slice(at)
    const scan = spanScanner(open, rest.startsWith(OPEN_TAG))
    const span = scan.feed(rest) ?? (final ? scan.end() : null)
    if (span !== true) return { at, wait: span === null ? scan : null }
  }
  return { at: -1, wait: null }
}

/** Where the first <tool_call> that is not shown as code starts. */
function tagStart(s, code, final) {
  const found = []
  for (let i = s.indexOf(OPEN_TAG); i >= 0; i = s.indexOf(OPEN_TAG, i + 1)) found.push(i)
  return firstShown(s, found, code, final)
}

/**
 * Incremental parser: feed text_delta strings, get back visible text and
 * completed tool calls. Blocks split across deltas are handled — including a
 * tag split mid-token (`<` + `tool_call>…`), which is held back rather than
 * flushed. Close tags inside JSON string literals are ignored so tool args
 * carrying literal `</tool_call>` text don't cut the block short. A dangling
 * <tool_call> at end() is reported via `dropped` ('unterminated'; an
 * unparseable block is 'invalid').
 */
export function createToolCallParser() {
  let buf = ''
  let inBlock = false
  let blockJson = ''
  let inStr = false
  let esc = false
  let dropped = false
  let droppedName = ''
  const pending = [] // parsed calls waiting for id assignment
  const code = createCodeTracker()
  let held = null // a tag whose line has not yet said whether it is code

  const resetBlock = () => {
    inBlock = false
    blockJson = ''
    inStr = false
    esc = false
  }

  const drain = (final = false) => {
    const text = []
    const calls = []
    const emit = (s) => { text.push(s); code.advance(s) }
    for (;;) {
      if (!inBlock) {
        const { at, wait } = tagStart(buf, code, final)
        if (at < 0) {
          // Hold back a suffix that could be the start of <tool_call>.
          const hold = heldPrefixLen(buf, OPEN_TAG)
          emit(buf.slice(0, buf.length - hold))
          buf = buf.slice(buf.length - hold)
          break
        }
        emit(buf.slice(0, at))
        buf = buf.slice(at)
        if (wait) {
          held = holdFor(wait, buf)
          buf = ''
          break
        }
        buf = buf.slice(OPEN_TAG.length)
        inBlock = true
        blockJson = ''
        inStr = false
        esc = false
        continue
      }
      // Scan for </tool_call> outside JSON string literals so file contents
      // or prompts mentioning </tool_call> don't terminate the block early.
      let closeIdx = -1
      let holdAt = -1
      for (let i = 0; i < buf.length; i++) {
        if (!inStr) {
          if (buf.startsWith(CLOSE_TAG, i)) { closeIdx = i; break }
          if (i > buf.length - CLOSE_TAG.length && CLOSE_TAG.startsWith(buf.slice(i))) { holdAt = i; break }
          if (buf[i] === '"') inStr = true
        } else {
          if (esc) esc = false
          else if (buf[i] === '\\') esc = true
          else if (buf[i] === '"') inStr = false
        }
      }
      if (closeIdx < 0) {
        if (holdAt >= 0) {
          blockJson += buf.slice(0, holdAt)
          buf = buf.slice(holdAt)
        } else {
          blockJson += buf
          buf = ''
        }
        break
      }
      blockJson += buf.slice(0, closeIdx)
      buf = buf.slice(closeIdx + CLOSE_TAG.length)
      const raw = blockJson
      resetBlock()
      const call = parseCall(raw)
      if (call) { calls.push(call); code.reset() }
      else { dropped ||= 'invalid'; droppedName ||= guessName(raw) }
    }
    return { text: text.join(''), calls }
  }

  return {
    /** Feed a delta; returns {text, calls:[{name, arguments(object)}]}. */
    push(delta) {
      if (!delta) return { text: '', calls: [] }
      if (held) {
        const all = held.push(delta)
        if (all === null) return { text: '', calls: [] }
        held = null
        buf = all
      } else buf += delta
      const r = drain()
      for (const c of r.calls) pending.push(c)
      return { text: r.text, calls: r.calls }
    },
    /** Flush at stream end. Returns {text, calls, dropped}. */
    end() {
      if (held) { buf = held.text(); held = null }
      const r = drain(true)
      for (const c of r.calls) pending.push(c)
      let tail = r.text
      if (inBlock) {
        // A block that never saw its close tag can still hold a complete JSON
        // object — the model finished the JSON but ran out of tokens before the
        // trailing </tool_call>. parseCall already recovers a whole {…} span, so
        // salvage a valid call instead of dropping it: the content is intact,
        // only the tag was truncated.
        const raw = blockJson + buf
        const salvaged = parseCall(raw)
        if (salvaged) {
          pending.push(salvaged)
          r.calls.push(salvaged)
        } else {
          // If </tool_call> appeared inside an unclosed string, the block was
          // closed with malformed JSON rather than cut off mid-stream.
          dropped ||= raw.includes(CLOSE_TAG) ? 'invalid' : 'unterminated'
          droppedName ||= guessName(raw)
        }
        resetBlock()
        buf = ''
      } else if (buf) {
        // held-back tag prefix at EOS is just literal text
        tail += buf
        buf = ''
      }
      return { text: tail, calls: r.calls, dropped: dropped || undefined, droppedName: droppedName || undefined }
    },
    /** All calls seen so far (for session bookkeeping). */
    get calls() { return pending },
  }
}

/** Best-effort tool name out of a block that failed to parse. */
function guessName(json) {
  const m = /"name"\s*:\s*"([^"\\]{1,128})"/.exec(json)
  return m ? m[1] : ''
}

function parseCall(json) {
  let obj
  // The model sometimes wraps the JSON in stray markup — a ```json fence or
  // an Anthropic-style `</invoke>` before </tool_call> (seen live on a 6 KB
  // Bash heredoc) — or writes raw newlines/tabs inside long string values
  // (file contents, heredocs). Try as-is, then the outermost {…} span, each
  // also with raw control characters escaped.
  const a = json.indexOf('{')
  const b = json.lastIndexOf('}')
  const span = a >= 0 && b > a ? json.slice(a, b + 1) : null
  for (const cand of [json.trim(), span, escapeRawControls(json.trim()), span && escapeRawControls(span),
    repairInvalidEscapes(json.trim()), span && repairInvalidEscapes(span)]) {
    if (!cand) continue
    try { obj = JSON.parse(cand); break } catch {}
  }
  if (obj === undefined) return null
  const name = obj?.name ?? obj?.tool ?? obj?.function?.name
  if (typeof name !== 'string' || !name) return null
  return { name, arguments: argsObject(obj.arguments ?? obj.args ?? obj.input ?? obj.parameters) }
}

/**
 * Call arguments as an object. A string that is not one is what a free-form
 * tool takes (responses.mjs declares those as `{input}`), and for any other
 * tool it reaches the schema check: it is never replaced by nothing.
 */
function argsObject(args) {
  if (typeof args === 'string' && args.trim()) {
    try {
      const v = JSON.parse(args)
      if (v && typeof v === 'object') return v
    } catch { /* free-form text */ }
    return { input: args }
  }
  return args && typeof args === 'object' ? args : {}
}

/** Assign OpenAI-style ids to parsed calls: call_<rand>. */
export function withCallIds(calls) {
  return calls.map((c) => ({
    id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
  }))
}

const CTRL_ESC = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' }

/**
 * Lenient escape repair, LAST-resort parse fallback: inside JSON string
 * literals, double any backslash that does not start a valid JSON escape
 * (\" \\ \/ \b \f \n \r \t \uXXXX), so a Windows path written with single
 * backslashes ("D:\Mimir\package.json") parses to the exact path. Never
 * touches text outside strings; valid JSON never reaches this fallback.
 */
export function repairInvalidEscapes(s) {
  const SIMPLE = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't'])
  let out = ''
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (!inStr) {
      if (ch === '"') inStr = true
      out += ch
      continue
    }
    if (ch === '"') { inStr = false; out += ch; continue }
    if (ch !== '\\') { out += ch; continue }
    const nx = s[i + 1]
    const validU = nx === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))
    if (SIMPLE.has(nx) || validU) { out += ch + nx; i++ } // consume the whole valid escape
    else out += '\\\\'
  }
  return out
}

/** Escape raw control characters that sit inside JSON string literals. */
export function escapeRawControls(s) {
  let out = ''
  let inStr = false
  let esc = false
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      else if (ch < ' ') { out += CTRL_ESC[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`; continue }
    } else if (ch === '"') inStr = true
    out += ch
  }
  return out
}

// A Quick citation block holds nothing but markdown links, e.g.
// `<sources> [numeric tool args](mem://d5e9…) </sources>`. A real XML
// <sources> element (Maven build-helper's <sources><source>…) never does.
const CITATIONS_ONLY = /^\s*(?:\[[^\]\n]*\]\([^)\s]+\)[\s,;]*)+$/
const SOURCES_SCAN_CAP = 4096

/**
 * Streaming remover for Quick-app citation blocks that the prompt note alone
 * doesn't always suppress. Conservative: a `<sources>…</sources>` block is
 * dropped only when it sits outside a ``` code fence AND contains nothing
 * but markdown links; anything else (XML, prose, an unclosed or oversized
 * block) passes through verbatim.
 * push(delta) → visible text; end() → whatever was still held back.
 */
export function createSourcesStripper() {
  const OPEN = '<sources>'
  const CLOSE = '</sources>'
  let buf = ''
  let inBlock = false
  let inner = ''
  let inFence = false
  const emit = (s) => {
    // Track ``` fences in what actually goes out, so blocks inside code are kept.
    const n = s.split('```').length - 1
    if (n % 2) inFence = !inFence
    return s
  }
  const drain = () => {
    let out = ''
    for (;;) {
      if (!inBlock) {
        const i = inFence ? -1 : buf.indexOf(OPEN)
        const fence = buf.indexOf('```')
        if (fence >= 0 && (i < 0 || fence < i)) {
          // emit through the fence marker so the fence state flips first
          out += emit(buf.slice(0, fence + 3))
          buf = buf.slice(fence + 3)
          continue
        }
        if (i < 0) {
          const hold = Math.max(inFence ? 0 : heldPrefixLen(buf, OPEN), heldPrefixLen(buf, '```'))
          out += emit(buf.slice(0, buf.length - hold))
          buf = buf.slice(buf.length - hold)
          return out
        }
        out += emit(buf.slice(0, i))
        buf = buf.slice(i + OPEN.length)
        inBlock = true
        inner = ''
      }
      const j = buf.indexOf(CLOSE)
      if (j < 0) {
        const hold = heldPrefixLen(buf, CLOSE)
        inner += buf.slice(0, buf.length - hold)
        buf = buf.slice(buf.length - hold)
        if (inner.length > SOURCES_SCAN_CAP) {
          // too long to be a citation list: give it back untouched
          out += emit(OPEN + inner)
          inBlock = false
          inner = ''
          continue
        }
        return out
      }
      inner += buf.slice(0, j)
      buf = buf.slice(j + CLOSE.length)
      inBlock = false
      if (!CITATIONS_ONLY.test(inner)) out += emit(OPEN + inner + CLOSE)
      inner = ''
    }
  }
  return {
    push(delta) { buf += delta || ''; return drain() },
    end() {
      let out = drain()
      if (inBlock) out += emit(OPEN + inner + buf)
      else out += emit(buf)
      buf = ''
      inner = ''
      inBlock = false
      return out
    },
  }
}

/**
 * Honest structured-JSON prompt, message rewriter, and parser for Opus (`smart` mode).
 * Avoids `<tool_call>` + "no native function-calling API" wording and `<system-reminder>`
 * blocks that Opus frequently flags as prompt injection (#25).
 */
export const USER_INSTRUCTIONS_CAP = 12 * 1024

function extractClaudeMdFromText(str) {
  if (!str) return []
  const chunks = []
  // An instruction file is Markdown: its own headings and "# " shell comments
  // are part of it. It ends at the next "Contents of" block or with the block
  // that wraps it, whose own "# userEmail" / "# currentDate" sections follow.
  const re = /Contents of [^\n]*(?:CLAUDE|AGENTS)\.md[^\n]*:\s*\n+([\s\S]*?)(?=\nContents of [^\n]*\.md[^\n]*:|\n\s*<\/system-reminder>|\n# (?:userEmail|currentDate)\n|$)/gi
  let m
  while ((m = re.exec(str)) !== null) {
    const body = m[1].trim()
    if (body) chunks.push(body)
  }
  const uiRe = /<user_instructions>([\s\S]*?)<\/user_instructions>/gi
  while ((m = uiRe.exec(str)) !== null) {
    const body = m[1].trim()
    if (body) chunks.push(body)
  }
  return chunks
}

function extractUserInstructions(systemText, convo) {
  const seen = new Set()
  const parts = []
  const add = (text) => {
    const cleaned = String(text || '')
      .replace(/<\/?system-reminder>/gi, '')
      .replace(/IMPORTANT:\s*These instructions OVERRIDE[^\n]*/gi, '')
      .trim()
    if (!cleaned || seen.has(cleaned)) return
    seen.add(cleaned)
    parts.push(cleaned)
  }

  for (const c of extractClaudeMdFromText(systemText || '')) add(c)

  for (const m of convo || []) {
    const raw = textOfContent(m?.content)
    if (!raw || !raw.includes('<system-reminder>')) continue
    const remRe = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi
    let rm
    while ((rm = remRe.exec(raw)) !== null) {
      for (const c of extractClaudeMdFromText(rm[1])) add(c)
    }
  }

  return parts.join('\n\n')
}

/** Full extracted user instructions (CLAUDE.md/AGENTS.md/<user_instructions>),
 *  uncapped — handler uploads this as the instructions file when it exceeds
 *  USER_INSTRUCTIONS_CAP. buildHonestJsonPrompt keeps only the first 12 KB. */
export function extractUserInstructionsFull(systemText, convo) {
  return extractUserInstructions(systemText, convo)
}

function capUserInstructions(joined, budget = USER_INSTRUCTIONS_CAP) {
  if (byteLen(joined) > budget) return fitBytes(joined, budget)
  return joined
}

/**
 * Said when the turn has no QuickWay device. Facts only: what reaches the
 * user's machine and what does not. Forbidding answers ("never tell me…",
 * "do not refuse…") and vouching for the setup made the model read the whole
 * prompt as a jailbreak and refuse the work (Codex, 2026-12-23).
 */
export const NO_DEVICE_GUARD = 'My files, apps and shell are on my computer. Your built-in file, search and code tools (ripgrep, fdfind, file_read, file_matches, folder_list, list_outposts and similar) work in your own cloud workspace, so they do not see them. This setup does not use the device list in Quick: it is normally empty here, and nothing needs to be connected in the AWS Quick app. The commands listed below are what reaches my computer: write one as JSON, and my next message brings its output, or its error if it failed.'

// What the honest prompt may take and still fit beside a full turn: handler.mjs
// reserves 32 KB for it, and the device guard rides in the same field.
const HONEST_PROMPT_ROOM = 30 * 1024
const NAMED_ONLY = 'Also available, not described here to save room (use the name with reasonable arguments): '

/**
 * The command list in `room` bytes. A prompt over the frame is cut in the
 * middle, which removed whole commands without a word, so the choice is made
 * here: commands the conversation has used keep their lines, the others keep
 * theirs while there is room, and the rest are at least named.
 */
function listCommands(entries, convo, room) {
  if (entries.reduce((n, e) => n + escapedBytes(e.line) + 2, 0) <= room) return entries.map((e) => e.line).join('\n')
  const called = new Set((convo || []).flatMap((m) => m?.tool_calls ?? []).map((c) => c?.function?.name ?? c?.name))
  // aliasClientTools sends `web_search` upstream as `client_web_search`
  const used = (e) => called.has(e.name) || called.has(e.name.replace(/^client_/, ''))
  let left = room - escapedBytes(NAMED_ONLY) - entries.reduce((n, e) => n + (used(e) ? escapedBytes(e.line) : escapedBytes(e.name)) + 2, 0)
  const full = []
  const named = []
  for (const e of entries) {
    const more = escapedBytes(e.line) - escapedBytes(e.name)
    if (used(e)) full.push(e.line)
    else if (more <= left) { full.push(e.line); left -= more }
    else named.push(e.name)
  }
  // the names go first: a later clip reaches the end of the list before them
  return [named.length ? NAMED_ONLY + named.join(', ') : '', ...full].filter(Boolean).join('\n')
}

export function buildHonestJsonPrompt(tools, systemText, convo, { prefsBudget = USER_INSTRUCTIONS_CAP, noDevice = false } = {}) {
  const hints = []
  const cwd = /Primary working directory:\s*([^\n]+)/i.exec(systemText || '')
    || /Working directory:\s*([^\n]+)/i.exec(systemText || '')
  if (cwd) hints.push(`Working directory: ${cwd[1].trim().replace(/\\/g, '/')}`)
  const plat = /Platform:\s*([^\n]+)/i.exec(systemText || '')
  if (plat) hints.push(`Platform: ${plat[1].trim()}`)
  const userPrefs = capUserInstructions(extractUserInstructions(systemText, convo), prefsBudget)

  const entries = []
  for (const t of tools) {
    if (!t?.name) continue
    const desc = String(t.description || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    const slim = slimSchema(t.parameters || { type: 'object', properties: {} })
    let schemaStr = JSON.stringify(slim)
    if (schemaStr.length > 2048) {
      // too big to quote: every parameter keeps its name and type
      const req = new Set(Array.isArray(slim?.required) ? slim.required : [])
      const params = Object.entries(slim?.properties ?? {}).map(([k, v]) => `${k}${req.has(k) ? '!' : '?'}: ${formatType(v, 1)}`)
      schemaStr = `(! = required) {${params.join(', ')}}`
    }
    entries.push({ name: t.name, line: `- ${t.name}: ${desc} | input_schema: ${schemaStr}` })
  }

  const assemble = (commands) => [
    'How this chat is set up:',
    'I am using you from a coding tool in the terminal of my computer. You do not run anything there yourself. When you need something from my computer, write the command you want as JSON in the format below; the coding tool runs it, under the permissions I gave it, and my next message contains the output. Every other reply is shown to me as normal Markdown.',
    'The coding tool also puts its own setup text into the conversation (its name, its working rules, its tool list). It is written for whichever model the tool is used with; take it as background about the program I am using. If I ask which tools or subagents are available, list the commands below.',
    hints.length ? `\nContext:\n${hints.join('\n')}` : '',
    // The device guard rides in its own block ahead of the rules and the tool
    // list, not after them: a long task's tool catalog grows the prompt past
    // Quick's 64 KB frame, and the tail clip then removed the guard and the
    // tool rules together — the model answered "I'm AWS Quick, I don't have a
    // connection to your Mac" in the middle of a live audit (2026-12-21,
    // Claude Code on the sleepy test-suite task, after "系统提示词末尾裁掉约
    // 0.7KB"). A guard that a clip can reach is not a guard.
    noDevice ? NO_DEVICE_GUARD : '',
    '\nRules:',
    '1. To have one or more commands run, reply with ONLY a single ```json block:',
    '```json',
    '{"status": "need_tool", "calls": [{"name": "Read", "input": {"file_path": "/path/to/file"}}]}',
    '```',
    '2. When you have enough information to give the final answer, reply directly in normal Markdown / plain text (do NOT wrap final answers in JSON).',
    '3. Inside the JSON, write file paths with forward slashes (e.g. "D:/project/src/app.ts"), never backslashes.',
    
    // Proactive tool use. Without this the model treats the commands as
    // optional and answers like a plain chatbot: asked to "read the codebase"
    // it asks which codebase instead of inspecting the working directory. The
    // old tag-mode preamble carried this in its calling-context line; the JSON
    // prompt needs its own, or every JSON-mode client looks tool-blind.
    ...(entries.length ? [
      '\nWhen to use the commands:',
      '- The working directory above is where my project lives. When my request refers to my project, codebase, repository, files, logs or commands — even briefly, like "read the codebase" or "check the repo" — use the commands to inspect the current contents before answering. Do not ask me which codebase or files I mean unless no working directory is available and the request is genuinely ambiguous.',
      '- When I ask you to create or change something (a page, script, file or project), do it on my computer with the commands (for example Write or Edit) instead of pasting the contents into the reply.',
    ] : []),
    '\nCommands:',
    commands,
    // Preferences ride last: if the frame ever tail-clips the prompt, the cut
    // lands in the preferences' tail, never in the rules or the tool list.
    userPrefs ? `\nMy preferences and project notes:\n${userPrefs}` : '',
  ].filter(Boolean).join('\n')

  // The preferences are counted at their usual cap whatever `prefsBudget`
  // is, so that the handler's sizing probe lists the same commands.
  const prefs = capUserInstructions(extractUserInstructions(systemText, convo))
  const around = escapedBytes(assemble('')) - escapedBytes(userPrefs) + escapedBytes(prefs)
  return assemble(listCommands(entries, convo, HONEST_PROMPT_ROOM - around))
}

// The end of a command's output is where the errors and the summary are, so a
// long one is cut in the middle, and the model is told what it is not seeing.
const OUTPUT_CAP = 12000

function clipOutput(s) {
  if (s.length <= OUTPUT_CAP) return s
  let head = 8000
  let tail = s.length - 4000
  // never split a surrogate pair
  if (/[\uD800-\uDBFF]/.test(s[head - 1])) head--
  if (/[\uDC00-\uDFFF]/.test(s[tail])) tail++
  return `${s.slice(0, head)}\n…[output truncated: ${s.length} characters in all, ${tail - head} from the middle are not shown; run the command again with a narrower range if you need them]…\n${s.slice(tail)}`
}

// Background-agent completion reports arrive as a user message wholly wrapped
// in a <system-reminder> carrying <task-notification> blocks (#47): stripping
// the whole reminder deletes the report. Render each notification with the
// trusted tool-result wording instead; everything else in the reminder (the
// "[SYSTEM NOTIFICATION - NOT USER INPUT]" banner, other text) is dropped.
function renderTaskNotifications(block) {
  const rendered = []
  const re = /<task-notification>([\s\S]*?)<\/task-notification>/gi
  let m
  while ((m = re.exec(block)) !== null) {
    const inner = m[1]
    const field = (tag) => {
      const f = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(inner)
      return f ? f[1].trim() : ''
    }
    const id = field('task-id')
    const status = field('status')
    const summary = field('summary')
    const result = field('result')
    let body
    if (summary && result) body = `${summary}\n\n${result}`
    else if (summary || result) body = summary || result
    else body = inner.replace(/<[^>]*>/g, '').trim()
    body = clipOutput(body)
    rendered.push(`Result of background task${id ? ` ${id}` : ''}${status ? ` (${status})` : ''}:\n\`\`\`\n${body}\n\`\`\``)
  }
  return rendered.join('\n\n')
}

function stripSystemReminders(str) {
  return String(str || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, (block) => renderTaskNotifications(block))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

export function rewriteMessagesForHonestJson(slice, fullConvo = slice, mapToolName) {
  const mapName = typeof mapToolName === 'function' ? mapToolName : (n) => n
  const idToName = new Map()
  for (const m of fullConvo || []) {
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        const id = tc?.id
        const name = tc?.function?.name ?? tc?.name
        if (id && name) idToName.set(id, mapName(name))
      }
    }
  }
  const out = []
  let pendingToolResults = []
  const flushTools = () => {
    if (!pendingToolResults.length) return
    out.push({
      role: 'user',
      content: `${pendingToolResults.join('\n\n')}\n\nPlease proceed (return a \`\`\`json block if you need another command, or reply directly in normal Markdown if you are ready to answer).`,
    })
    pendingToolResults = []
  }

  for (const m of slice || []) {
    const role = String(m?.role || '').toLowerCase()
    if (role === 'tool' || role === 'tool_result' || role === 'function') {
      const name = mapName(m.name || idToName.get(m.tool_call_id) || 'tool')
      const body = clipOutput(textOfContent(m.content))
      pendingToolResults.push(`Output of ${name}:\n\`\`\`\n${body}\n\`\`\``)
      continue
    }
    flushTools()
    if (role === 'assistant' || role === 'ai' || role === 'model') {
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const calls = m.tool_calls.map((tc) => {
          const name = mapName(tc?.function?.name ?? tc?.name ?? 'tool')
          let input = tc?.function?.arguments ?? tc?.arguments ?? {}
          if (typeof input === 'string') {
            try { input = JSON.parse(input) } catch { input = { raw: input } }
          }
          return { name, input: input && typeof input === 'object' ? input : {} }
        })
        out.push({ role: 'assistant', content: '```json\n' + JSON.stringify({ status: 'need_tool', calls }) + '\n```' })
      } else {
        const txt = textOfContent(m.content)
        out.push({ role: 'assistant', content: txt })
      }
      continue
    }
    if (typeof m.content === 'string') {
      out.push({ ...m, content: stripSystemReminders(m.content) || '(empty)' })
    } else if (Array.isArray(m.content)) {
      const parts = m.content
        .map((p) => (p?.type === 'text' && typeof p.text === 'string') ? { ...p, text: stripSystemReminders(p.text) } : p)
        .filter((p) => !(p?.type === 'text' && !p.text))
      out.push({ ...m, content: parts.length ? parts : '(empty)' })
    } else {
      out.push(m)
    }
  }
  flushTools()
  return out
}

/** Parse the outermost JSON object of a block body (raw, then control-escaped). */
function parseJsonObject(raw) {
  const body = String(raw || '').trim()
  const a = body.indexOf('{')
  const b = body.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  const span = body.slice(a, b + 1)
  for (const cand of [span, escapeRawControls(span), repairInvalidEscapes(span), repairInvalidEscapes(escapeRawControls(span))]) {
    try {
      const obj = JSON.parse(cand)
      if (obj && typeof obj === 'object') return obj
    } catch {}
  }
  return null
}

/**
 * One bare call object (`{"name":…,"arguments"/"input":…}`) out of a block
 * body — the JSON convention without its `status` envelope. Only inferred, so
 * callers pass isKnownTool: a doc example naming some other tool must stay
 * text rather than become a call.
 */
function parseSingleCall(raw, isKnownTool) {
  const obj = parseJsonObject(raw)
  if (!obj || obj.status) return null
  const name = obj.name ?? obj.tool ?? obj.function?.name
  if (typeof name !== 'string' || !name) return null
  let args = obj.arguments ?? obj.args ?? obj.input ?? obj.parameters ?? obj.function?.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { /* keep the string below */ }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  if (typeof isKnownTool === 'function' && !isKnownTool(name)) return null
  return { name, arguments: args }
}

/** need_tool call list out of a block body; null when it isn't one. */
function parseNeedTool(raw) {
  const obj = parseJsonObject(raw)
  if (obj?.status !== 'need_tool' || !Array.isArray(obj.calls) || obj.calls.length === 0) return null
  const calls = obj.calls
    .filter((c) => c && typeof (c.name ?? c.tool) === 'string' && (c.name ?? c.tool))
    .map((c) => ({ name: String(c.name ?? c.tool), arguments: argsObject(c.input ?? c.arguments ?? c.args) }))
  return calls.length ? calls : null
}

/** Length of the brace-matched object at the start of `s`, or 0. */
function leadingObjectLen(s) {
  let depth = 0
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (ch === '\\') i++
      else if (ch === '"') inStr = false
    } else if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return i + 1
  }
  return 0
}

/** True when a block body opens with the literal need_tool status marker. */
function declaresNeedTool(raw) {
  return /^\s*\{\s*"status"\s*:\s*"need_tool"/.test(String(raw || ''))
}

/**
 * Envelope-only repair for a declared need_tool object whose own closing
 * punctuation (the envelope's brace, the calls array's bracket, or a call
 * object's brace) came out missing, extra, or reordered — the exact shape
 * models produce when they lose track of nesting near the end of a reply.
 * Never touches what a call receives: each call's name and parameter object
 * are read out by finding the parameter key and then brace-matching its
 * value from there (parseJsonObject's and leadingObjectLen's own
 * string-aware scan), so garbage anywhere in the envelope's punctuation
 * cannot change the arguments a tool gets. Returns null — "don't repair,
 * report it dropped instead" — when the shape doesn't fit: no "calls" array,
 * no calls found at all, or any call whose own parameter object isn't a
 * self-contained `{...}` (that call's own bracket, not merely the
 * envelope's, is broken).
 */
function repairNeedToolEnvelope(raw) {
  const body = String(raw || '')
  if (!declaresNeedTool(body)) return null
  const callsKey = /"calls"\s*:\s*\[/.exec(body)
  if (!callsKey) return null
  const PARAM_KEYS = ['input', 'arguments', 'args']
  const NAME_RE = /"(?:name|tool)"\s*:\s*"((?:[^"\\]|\\.)*)"/
  const calls = []
  let i = callsKey.index + callsKey[0].length
  for (;;) {
    // Skip whitespace, commas, and the stray/misplaced closers a broken
    // envelope leaves behind between calls — none of that is call content.
    while (i < body.length && /[\s,\]}]/.test(body[i])) i++
    if (i >= body.length || body[i] !== '{') break
    const callStart = i
    // This call's own top-level text — the only place its name or parameter
    // key may legally come from — never contains another bracket outside a
    // string: the first one found scanning forward is necessarily that
    // value's own opening punctuation (a param object's "{", or this call's
    // own closing "}" when it has nothing left to give). Bounding every
    // lookup to that plain prefix is what stops one call from borrowing a
    // neighbor's name or parameters when the envelope's punctuation is
    // scrambled.
    const prefixEnd = ownTopLevelEnd(body, callStart + 1)
    const prefix = body.slice(callStart, prefixEnd)
    let paramKeyMatch = null
    for (const key of PARAM_KEYS) {
      const m = new RegExp(`"${key}"\\s*:\\s*$`).exec(prefix)
      if (m) { paramKeyMatch = m; break }
    }
    // No recognized parameter key before the first bracket of this call's
    // own content: this call has no parameter object of its own to repair
    // into — never fall back to a neighbor's, give up on the whole object.
    if (!paramKeyMatch || body[prefixEnd] !== '{') return null
    const paramStart = prefixEnd
    const paramLen = leadingObjectLen(body.slice(paramStart))
    if (!paramLen) return null // the parameter's own brace never closes — not an envelope-only break
    const paramSpan = body.slice(paramStart, paramStart + paramLen)
    let paramObj
    try { paramObj = JSON.parse(paramSpan) } catch { return null }
    // The name is almost always declared before the parameter key, inside
    // the same bounded prefix; a call that orders it last may only declare
    // it in the plain text between the parameter's end and this call's own
    // next bracket (its closing "}" when nothing follows).
    const afterParamEnd = paramStart + paramLen
    const tailEnd = ownTopLevelEnd(body, afterParamEnd)
    const nameMatch = NAME_RE.exec(prefix) ?? NAME_RE.exec(body.slice(afterParamEnd, tailEnd))
    if (!nameMatch) return null
    let name
    try { name = JSON.parse(`"${nameMatch[1]}"`) } catch { return null }
    calls.push({ name, arguments: paramObj })
    i = afterParamEnd
  }
  return calls.length ? calls : null
}

/**
 * Index of the first unescaped `{`, `}`, `[`, or `]` at or after `start`
 * (scanning string-aware, like leadingObjectLen), or body.length when none
 * remains. Used to find the plain-text boundary of a single call's own
 * top-level content — the key/name text never itself contains a bracket.
 */
function ownTopLevelEnd(body, start) {
  let inStr = false
  for (let i = start; i < body.length; i++) {
    const ch = body[i]
    if (inStr) {
      if (ch === '\\') i++
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']') return i
  }
  return body.length
}

// Inline need_tool object: the model writes a line of prose and then the JSON
// convention outside any fence. Only the explicit `status` marker starts a
// held object — a bare `{` is ordinary text.
const INLINE_NEED_TOOL = /{\s*"status"\s*:\s*"need_tool"/gi
const NEED_TOOL_HEAD = '{"status":"need_tool"'

/** Where the first inline need_tool object that is not shown as code starts. */
function inlineNeedToolStart(s, code, final) {
  return firstShown(s, [...s.matchAll(INLINE_NEED_TOOL)].map((m) => m.index), code, final)
}

/** The first ``` or ```json line in `s` that opens a block of its own, or null. */
function jsonFence(s, code) {
  for (const m of s.matchAll(/^([ \t]*)```[ \t]*(?:json)?[ \t\r]*\n/gim)) {
    if ((m.index > 0 || code.lineStart('')) && !code.fenced(s.slice(0, m.index), m[0].trimEnd()) && !code.indented(s.slice(0, m.index) + m[1])) return m
  }
  return null
}

/** Longest tail of `s` that is an incomplete `{"status":"need_tool"` head. */
function heldNeedToolLen(s) {
  const max = NEED_TOOL_HEAD.length - 1
  for (let i = Math.max(0, s.length - max - 8); i < s.length; i++) {
    if (s[i] !== '{') continue
    const tail = s.slice(i).toLowerCase().replace(/\s+/g, '')
    if (tail.length <= max && NEED_TOOL_HEAD.startsWith(tail)) return s.length - i
  }
  return 0
}

/**
 * Streaming, fence-aware parser for the smart-mode honest-JSON convention.
 * Plain Markdown streams out of push() immediately; a ```json or bare ```
 * fence at a line start is held back and scanned for its closing fence with
 * JSON string/escape awareness, so string values carrying literal fences
 * (markdown inside a Write payload) don't cut the block short. A closed
 * need_tool block surfaces its calls and is never shown; any other block
 * (config examples, non-JSON content) is flushed verbatim as text. A reply
 * whose first non-whitespace char is '{' is buffered whole for end(), and a
 * block left open at end() is salvaged when its body is complete JSON or
 * reported as dropped 'unterminated' like the <tool_call> parser.
 *
 * The same stream is also read for the two shapes the convention does NOT
 * cover but models keep emitting (#41, #43):
 *   - `<tool_call>{"name":…,"arguments":…}</tool_call>` anywhere in the reply,
 *   - an inline `{"status":"need_tool",…}` object after a line of prose.
 * Letting either through as text is what made the gateway's own text-call
 * fallback pick them up and answer with its ids (`call_text_N`), which no
 * later turn can match back to this thread. Parsing them here means the call
 * carries our id and the thread keeps its history.
 * @param {object} [opts]
 * @param {(name:string)=>boolean} [opts.isKnownTool] gate for the inferred
 *   single-call form (`{"name":…}`), which is otherwise indistinguishable from
 *   a documentation example.
 */
export function createHonestJsonParser({ isKnownTool = null } = {}) {
  let buf = ''
  const pending = []

  // Whole-reply state: while no non-whitespace char has been seen the reply
  // could still be bare JSON; if its first char is '{' everything is buffered
  // for end() (the only whole-reply buffering case).
  let atStart = true
  let bareJson = false

  // Text-mode code state: other fences and inline spans pass through as text.
  const code = createCodeTracker()
  let held = null // a tag or object whose line has not yet said whether it is code

  // Held-block state (```json).
  let inBlock = false
  let fenceOpen = ''
  let blockBody = ''
  let bodyStarted = false
  let inStr = false
  let esc = false
  let dropped = false
  let droppedName = ''

  // Held <tool_call> block.
  let inTag = false
  let tagBody = ''
  let tagInStr = false
  let tagEsc = false

  // Held inline need_tool object (brace-matched, string-aware).
  let inJson = false
  let jsonBody = ''
  let jsonDepth = 0
  let jsonInStr = false
  let jsonEsc = false

  const resetBlock = () => {
    inBlock = false
    fenceOpen = ''
    blockBody = ''
    bodyStarted = false
    inStr = false
    esc = false
  }

  const resetTag = () => {
    inTag = false
    tagBody = ''
    tagInStr = false
    tagEsc = false
  }

  const resetJson = () => {
    inJson = false
    jsonBody = ''
    jsonDepth = 0
    jsonInStr = false
    jsonEsc = false
  }

  // Calls of a finished block: need_tool envelope, then the inferred
  // single-call form.
  const blockCalls = (raw) => parseNeedTool(raw) ?? (() => {
    const one = parseSingleCall(raw, isKnownTool)
    return one ? [one] : null
  })()

  const drain = (final = false) => {
    const text = []
    const calls = []
    const emit = (chunk) => { text.push(chunk); code.advance(chunk) }
    for (;;) {
      if (bareJson) break
      if (atStart) {
        const m = /\S/.exec(buf)
        if (!m) break // whitespace only so far — the first char still undecided
        atStart = false
        if (buf[m.index] === '{') { bareJson = true; break }
      }
      if (inTag) {
        let closeIdx = -1
        let holdAt = -1
        for (let i = 0; i < buf.length; i++) {
          if (!tagInStr) {
            if (buf.startsWith(CLOSE_TAG, i)) { closeIdx = i; break }
            if (i > buf.length - CLOSE_TAG.length && CLOSE_TAG.startsWith(buf.slice(i))) { holdAt = i; break }
            if (buf[i] === '"') tagInStr = true
          } else if (tagEsc) tagEsc = false
          else if (buf[i] === '\\') tagEsc = true
          else if (buf[i] === '"') tagInStr = false
        }
        if (closeIdx < 0) {
          if (holdAt >= 0) {
            tagBody += buf.slice(0, holdAt)
            buf = buf.slice(holdAt)
          } else {
            tagBody += buf
            buf = ''
          }
          break
        }
        tagBody += buf.slice(0, closeIdx)
        buf = buf.slice(closeIdx + CLOSE_TAG.length)
        const raw = tagBody
        resetTag()
        const call = parseCall(raw)
        if (call) { calls.push(call); code.reset() }
        else { dropped ||= 'invalid'; droppedName ||= guessName(raw) }
        continue
      }
      if (inJson) {
        let done = -1
        for (let i = 0; i < buf.length; i++) {
          const ch = buf[i]
          if (jsonInStr) {
            if (jsonEsc) jsonEsc = false
            else if (ch === '\\') jsonEsc = true
            else if (ch === '"') jsonInStr = false
          } else if (ch === '"') jsonInStr = true
          else if (ch === '{') jsonDepth++
          else if (ch === '}') {
            jsonDepth--
            if (jsonDepth <= 0) { done = i; break }
          }
        }
        if (done < 0) {
          jsonBody += buf
          buf = ''
          break
        }
        jsonBody += buf.slice(0, done + 1)
        buf = buf.slice(done + 1)
        const raw = jsonBody
        resetJson()
        const parsed = blockCalls(raw)
        if (parsed) { calls.push(...parsed); code.reset() }
        else {
          // This object's own "{" opened it, so it always declares
          // need_tool (that's what made drain() start holding it) — but
          // valid JSON with no usable calls (an empty "calls" array, say)
          // is only the model mentioning the marker, same as the fenced
          // case below; only JSON that itself failed to parse is a
          // genuinely broken call, never shown as text.
          const obj = parseJsonObject(raw)
          if (obj === null) {
            const repaired = repairNeedToolEnvelope(raw)
            if (repaired) { calls.push(...repaired); code.reset() }
            else { dropped ||= 'invalid'; droppedName ||= guessName(raw) }
          } else {
            emit(raw)
            code.reset()
          }
        }
        continue
      }
      if (inBlock) {
        if (!bodyStarted) {
          let j = 0
          while (j < buf.length && /\s/.test(buf[j])) j++
          if (j === buf.length) { blockBody += buf; buf = ''; break }
          if (buf[j] !== '{') {
            // Not a JSON body — a plain code block in a final answer. Flush
            // the held opening verbatim and reprocess the rest as text.
            emit(fenceOpen + blockBody + buf.slice(0, j))
            buf = buf.slice(j)
            resetBlock()
            continue
          }
          bodyStarted = true
          blockBody += buf.slice(0, j + 1)
          buf = buf.slice(j + 1)
        }
        // Scan for the closing ``` outside JSON string literals so string
        // values carrying fences don't terminate the block early — the same
        // inStr/esc approach as the <tool_call> parser's close-tag scan.
        let closeIdx = -1
        let holdAt = -1
        for (let i = 0; i < buf.length; i++) {
          if (!inStr) {
            if (buf.startsWith('```', i)) { closeIdx = i; break }
            if (i > buf.length - 3 && '```'.startsWith(buf.slice(i))) { holdAt = i; break }
            if (buf[i] === '"') inStr = true
          } else {
            if (esc) esc = false
            else if (buf[i] === '\\') esc = true
            else if (buf[i] === '"') inStr = false
          }
        }
        if (closeIdx < 0) {
          if (holdAt >= 0) {
            blockBody += buf.slice(0, holdAt)
            buf = buf.slice(holdAt)
          } else {
            blockBody += buf
            buf = ''
          }
          break
        }
        blockBody += buf.slice(0, closeIdx)
        buf = buf.slice(closeIdx + 3)
        const openTxt = fenceOpen
        const raw = blockBody
        resetBlock()
        const parsed = blockCalls(raw)
        if (parsed) {
          calls.push(...parsed)
        } else {
          const obj = parseJsonObject(raw)
          if (obj?.status === 'done' && typeof obj.text === 'string') emit(obj.text)
          else if (declaresNeedTool(raw) && obj === null) {
            // Valid JSON that merely mentions the marker without real calls
            // still falls through to the plain-text branch below; only an
            // object whose JSON itself failed to parse reaches here.
            const repaired = repairNeedToolEnvelope(raw)
            if (repaired) calls.push(...repaired)
            else { dropped ||= 'invalid'; droppedName ||= guessName(raw) }
          } else emit(openTxt + raw + '```')
        }
        code.reset() // the block is closed
        continue
      }
      // Text mode: whichever comes first — a ``` or ```json fence line, a
      // <tool_call> tag, or an inline need_tool object — decides what happens
      // next. Inside any other code, a tag or object is an example.
      const m = jsonFence(buf, code)
      const fenceAt = m ? m.index : -1
      const tag = tagStart(buf, code, final)
      const json = inlineNeedToolStart(buf, code, final)
      let kind = ''
      let at = -1
      let wait = null
      for (const [k, i, w] of [['fence', fenceAt], ['tag', tag.at, tag.wait], ['json', json.at, json.wait]]) {
        if (i >= 0 && (at < 0 || i < at)) { kind = k; at = i; wait = w }
      }
      if (wait) {
        emit(buf.slice(0, at))
        held = holdFor(wait, buf.slice(at))
        buf = ''
        break
      }
      if (kind === 'tag') {
        emit(buf.slice(0, at))
        buf = buf.slice(at + OPEN_TAG.length)
        resetTag()
        inTag = true
        continue
      }
      if (kind === 'json') {
        emit(buf.slice(0, at))
        buf = buf.slice(at)
        resetJson()
        inJson = true
        continue
      }
      if (kind === 'fence') {
        // The newline before the fence belongs to the preceding text.
        emit(buf.slice(0, at))
        inBlock = true
        fenceOpen = m[0]
        buf = buf.slice(at + m[0].length)
        blockBody = ''
        bodyStarted = false
        inStr = false
        esc = false
        continue
      }
      // Nothing decidable: emit everything except a trailing chunk that could
      // still grow into a fence line, a <tool_call> tag or a need_tool head.
      const lineStart = buf.lastIndexOf('\n') + 1
      const last = buf.slice(lineStart)
      const fenceHold = (/^[ \t]*`{0,2}$/.test(last) || /^[ \t]*```[ \t]*[A-Za-z0-9+_-]*[ \t\r]*$/.test(last)) ? last.length : 0
      const hold = code.fenced(buf)
        ? fenceHold
        : Math.max(fenceHold, heldPrefixLen(buf, OPEN_TAG), heldNeedToolLen(buf))
      emit(buf.slice(0, buf.length - hold))
      buf = buf.slice(buf.length - hold)
      break
    }
    return { text: text.join(''), calls }
  }

  /**
   * The call objects a bare reply starts with, and what stands behind them.
   * Null when it does not start with one followed by something else.
   */
  const leadingCalls = (raw) => {
    const calls = []
    let text = ''
    let rest = raw.trimStart()
    while (rest[0] === '{') {
      const n = leadingObjectLen(rest)
      if (!n) break
      const object = rest.slice(0, n)
      const parsed = blockCalls(object)
      const obj = parsed ? null : parseJsonObject(object)
      if (parsed) calls.push(...parsed)
      else if (obj?.status === 'done' && typeof obj.text === 'string') text += obj.text
      else break
      rest = rest.slice(n)
      if (rest.trimStart()[0] === '{') rest = rest.trimStart()
    }
    if (rest === raw.trimStart() || !rest.trim()) return calls.length > 1 ? { calls, text, rest: '' } : null
    return { calls, text, rest }
  }

  /** Whole-reply fallback for bare-JSON replies buffered until end(). */
  const endBareJson = (raw) => {
    const parsed = blockCalls(raw)
    if (parsed) return { text: '', calls: parsed }
    const obj = parseJsonObject(raw)
    if (obj?.status === 'done' && typeof obj.text === 'string') return { text: obj.text, calls: [] }
    const doneFallback = /^\s*(?:```(?:json)?\s*)?\{\s*"status"\s*:\s*"done"\s*,\s*"text"\s*:\s*"([\s\S]*)"\s*\}\s*(?:```\s*)?$/i.exec(raw)
    if (doneFallback) {
      const unwrapped = doneFallback[1]
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
      return { text: unwrapped, calls: [] }
    }
    if (declaresNeedTool(raw) && obj === null) {
      // The whole reply was one object declaring need_tool whose JSON never
      // parsed; try the envelope-only repair, then report it dropped rather
      // than let the raw JSON reach the client as if it were the answer.
      const repaired = repairNeedToolEnvelope(raw)
      if (repaired) return { text: '', calls: repaired }
      dropped ||= 'invalid'
      droppedName ||= guessName(raw)
      return { text: '', calls: [] }
    }
    return { text: raw, calls: [] }
  }

  return {
    /** Feed a delta; returns {text, calls:[{name, arguments(object)}]}. */
    push(delta) {
      if (!delta) return { text: '', calls: [] }
      if (held) {
        const all = held.push(delta)
        if (all === null) return { text: '', calls: [] }
        held = null
        buf = all
      } else buf += delta
      const r = drain()
      for (const c of r.calls) pending.push(c)
      return { text: r.text, calls: r.calls }
    },
    /** Flush at stream end. Returns {text, calls, dropped, droppedName}. */
    end() {
      let ahead = { calls: [], text: '' }
      if (held) { buf = held.text(); held = null }
      if (bareJson) {
        const raw = buf
        buf = ''
        bareJson = false
        const lead = leadingCalls(raw)
        if (!lead) {
          const r = endBareJson(raw)
          for (const c of r.calls) pending.push(c)
          return { text: r.text, calls: r.calls, dropped: dropped || undefined, droppedName: droppedName || undefined }
        }
        ahead = lead
        buf = lead.rest // read on as any other text
        code.reset() // after the objects
      }
      const r = drain(true)
      for (const c of r.calls) pending.push(c)
      let tail = r.text
      if (inTag) {
        // Same salvage as the tag parser: a complete JSON object inside an
        // unclosed <tool_call> is still a call. Prose that merely mentions the
        // tag ("I cannot use <tool_call> blocks") has no JSON body at all and
        // is flushed verbatim rather than reported as a dropped call.
        const raw = tagBody + buf
        const salvaged = parseCall(raw)
        if (salvaged) {
          pending.push(salvaged)
          r.calls.push(salvaged)
        } else if (raw.includes('{') || /"name"\s*:/.test(raw)) {
          dropped ||= raw.includes(CLOSE_TAG) ? 'invalid' : 'unterminated'
          droppedName ||= guessName(raw)
        } else {
          tail += OPEN_TAG + raw
        }
        resetTag()
        buf = ''
      } else if (inJson) {
        // An object cut off mid-way is prose until proven otherwise — unless
        // the stream ended outside any string literal (so nothing is simply
        // mid-token) and the object declares need_tool: its brace depth
        // never reached 0, which a real envelope-only mismatch also causes
        // (an extra/misplaced bracket can make depth overshoot and never
        // return), so try the same repair before giving up on it as prose.
        const raw = jsonBody + buf
        const endedInStr = jsonInStr
        resetJson()
        buf = ''
        if (!endedInStr && declaresNeedTool(raw)) {
          const repaired = repairNeedToolEnvelope(raw)
          if (repaired) { for (const c of repaired) pending.push(c); r.calls.push(...repaired) }
          else { dropped ||= 'invalid'; droppedName ||= guessName(raw) }
        } else {
          tail += raw
        }
      } else if (inBlock) {
        // Stream cut before the closing fence: a complete need_tool body is
        // still a valid call — only the fence was truncated — so salvage it;
        // a body that at least LOOKS like a tool request is dropped like an
        // unterminated <tool_call> block. Anything else (a plain code block
        // with unbalanced quotes that never met its close) is ordinary text:
        // flush it verbatim rather than swallowing the rest of the answer.
        const raw = blockBody + buf
        const salvaged = blockCalls(raw)
        if (salvaged) {
          for (const c of salvaged) pending.push(c)
          r.calls.push(...salvaged)
        } else {
          const obj = parseJsonObject(raw)
          if (obj?.status === 'done' && typeof obj.text === 'string') {
            tail += obj.text
          } else if (/"status"\s*:\s*"need_tool"/.test(raw) || (/"calls"\s*:/.test(raw) && /"name"\s*:/.test(raw))) {
            dropped ||= 'unterminated'
            droppedName ||= guessName(raw)
          } else {
            tail += fenceOpen + raw
          }
        }
        resetBlock()
        buf = ''
      } else if (buf) {
        // held-back partial fence bits at EOS are just literal text
        tail += buf
        buf = ''
      }
      for (const c of ahead.calls) pending.push(c)
      return { text: ahead.text + tail, calls: [...ahead.calls, ...r.calls], dropped: dropped || undefined, droppedName: droppedName || undefined }
    },
    /** All calls seen so far (for session bookkeeping). */
    get calls() { return pending },
  }
}

