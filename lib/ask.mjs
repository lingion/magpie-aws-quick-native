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
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { normalizeTools } from './tools.mjs'
import { isCompactionRequest } from './handler.mjs'

const ID_PREFIX = 'call_quickask_'
// A block longer than this is no choice for a dialog; it is let through as text.
const BLOCK_CAP = 16 * 1024
// How much text may stand between a tag that opens a block and its first option.
const LEAD_CAP = 2000
const LEAD_CAP_BARE = 600 // for a <decision> that says no question
// The model writes the markup by hand and slips: a wrapper around several
// blocks, an end tag left out or of the wrong kind, quotes inside a quoted value
// (live 2026-12-23, Codex: "<decisions>" around two blocks, the second one
// closed only by the wrapper). So the tags are read one by one, forgivingly.
const CARD_TAG = /<(\/?)(decisions?|options?|question)(?=[\s,/>])/iy
// Where a value that lost its quote runs into the next tag.
const NEXT_TAG = /^>\s*<\/?(?:decisions?|options?|question)[\s,/>]/i
// What follows a quote that ends a value: the tag's end, or more attributes.
const AFTER_VALUE = /^[\s,]*(?:\/?>|[\w:-]+\s*=|(?<=[\s,])(?:[\p{L}\w:-]+[\s,]*){1,3}\/?>)/u
const AFTER_VALUE_CUT = /^[\s,]*(?:\/|[\w:-]+\s*|(?<=[\s,])(?:[\p{L}\w:-]+[\s,]*){1,3}\/?)?$/u
const FLAG = /^(?:multiple|multi|multi-?select|allow-?multiple)$/i

const entities = { lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#34': '"', amp: '&' }
const decode = (s) => String(s ?? '').replace(/&(lt|gt|quot|apos|#39|#34|amp);/g, (_, e) => entities[e])
const encode = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const line = (s) => decode(s).replace(/\s+/g, ' ').trim()
/** The end of the quoted value that starts at `from`: { value, next } | 'more' | null when its quote is missing. */
function quoted(text, from, quote) {
  const closes = quote === "'" ? "'’" : '"”'
  let inner = false // within a tag quoted in the value (<div class="x">)
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (c === '<' && /[a-z]/i.test(text[i + 1] ?? '')) inner = true
    else if (c === '>') {
      if (NEXT_TAG.test(text.slice(i, i + 200))) return null
      inner = false
    } else if (closes.includes(c) && !inner) {
      const rest = text.slice(i + 1, i + 200)
      if (AFTER_VALUE.test(rest)) return { value: text.slice(from, i), next: i + 1 }
      if (i + 1 + rest.length === text.length && AFTER_VALUE_CUT.test(rest)) return 'more'
    }
  }
  return 'more'
}
/** The card's tag at `at` -> { at, end, close, name, attrs, empty } | 'more' (its end is still to come) | null. */
function tagAt(text, at, final = true) {
  CARD_TAG.lastIndex = at
  const m = CARD_TAG.exec(text)
  if (!m) return null
  const attrs = {}
  const tag = (end, empty = false) => ({ at, end, close: !!m[1], name: m[2].toLowerCase(), attrs, empty })
  const set = (k, v) => { attrs[k.toLowerCase()] ??= v }
  for (let i = CARD_TAG.lastIndex; ;) {
    while (/[\s,]/.test(text[i] ?? '')) i++
    if (i >= text.length) return final ? null : 'more'
    if (text[i] === '>') return tag(i + 1)
    if (text.startsWith('/>', i)) return tag(i + 2, true)
    const name = /^[^\s=>/"'“”<,]+/.exec(text.slice(i, i + 100))?.[0]
    if (!name) {
      if (text[i] === '<') return null
      i++
      continue
    }
    i += name.length
    const eq = /^\s*=\s*/.exec(text.slice(i, i + 20))
    if (!eq) {
      if (i >= text.length) return final ? null : 'more'
      set(FLAG.test(name) ? 'multiple' : name, 'true')
      continue
    }
    i += eq[0].length
    const quote = /["'“]/.test(text[i] ?? '') ? text[i++] : ''
    const v = quote ? quoted(text, i, quote) : null
    if (v === 'more' && !final) return 'more'
    if (v && v !== 'more') { set(name, v.value); i = v.next; continue }
    // No quotes, or the closing one is missing: up to the next attribute or the ">".
    const close = text.indexOf('>', i)
    if (close < 0) return final ? null : 'more'
    const plain = text.slice(i, close).replace(/\s*\/$/, '')
    const stop = quote ? -1 : plain.search(/[\s,]+(?:[\w:-]+\s*=|(?:multiple|multi|recommended|default|required)\s*$)/i)
    set(name, (stop < 0 ? plain : plain.slice(0, stop)).replace(/["'”’]\s*$/, ''))
    i = stop < 0 ? close : i + stop
  }
}
const isCard = (t) => t.name.startsWith('decision')

const WORDS = /[\p{L}\p{N}]/u
const DOTS = /^\s*(?:\.{3}|…+)\s*$/
const LEFTOVER = /<\/?(?:decisions?|options?|question)[\s>]/i

/**
 * The block, or the wrapper's tag, at the start of `rest`.
 * `inline`: other text stands before it on its line, so it may be prose about
 * the markup and has to look like a card.
 * -> { length, decision } | { length, text } a tag to leave out (`text` is what
 * it said) | 'open' (more of the answer decides) | null (not a block)
 */
function readBlock(rest, final, inline) {
  const head = /^<question[\s>]/i.test(rest) ? { end: 0, name: 'question', attrs: {} } : tagAt(rest, 0, final)
  if (head === 'more') return rest.length > BLOCK_CAP ? null : 'open'
  // A tag that is closed and is not the card's ("<decision tree>").
  if (!head) return final || rest.length > BLOCK_CAP || /^<decisions?(?:[^>"']|"[^"]*"|'[^']*')*>/i.test(rest) ? null : 'open'
  if (head.close) return null
  const a = head.attrs
  if (head.empty && a.question !== undefined) {
    // <decision question="Which port?"/>
    const next = /\S/.exec(rest.slice(head.end))
    if (!next && !final) return 'open'
    if (next?.[0] !== '<' && !inline) return { length: head.end, decision: { question: line(a.question), header: '', multi: false, options: [], note: '' } }
  }
  const ownLine = /^[ \t]*\r?\n/.test(rest.slice(head.end))
  if (inline) {
    const next = /\S/.exec(rest.slice(head.end))
    if (!next) return final ? null : 'open'
    if (!ownLine && next[0] !== '<') return null
  }
  const lead = head.name === 'decision' && a.question === undefined ? LEAD_CAP_BARE : LEAD_CAP
  const options = []
  const notes = [] // { at, own }: text behind an option, and where it stands
  const before = [] // text ahead of the first option
  let asked // from a <question> tag
  let option = null // the one being read: { from, attrs }
  let question = null // where the text of a <question> starts
  let last = 0 // the end of what surely belongs to the block
  let pos = head.end
  let end = -1
  let closed = false
  let prosy = false // whether an option stands in the middle of a sentence

  // Whether the line goes on to an </option>; undefined when it is not all here.
  const closesOnLine = (at) => {
    const nl = rest.indexOf('\n', at)
    const s = rest.slice(at, nl < 0 ? undefined : nl)
    return /<\/option/i.test(s) || (nl < 0 && !final ? undefined : false)
  }
  const startsLine = (at) => !rest.slice(rest.lastIndexOf('\n', at - 1) + 1, at).trim()
  const text = (base, to, sameLine) => {
    const s = rest.slice(base, to)
    let own = s
    let at = base
    const o = options.at(-1)
    if (o && sameLine) {
      // Words behind an option on its line are about that option.
      const nl = s.indexOf('\n')
      const tail = line(nl < 0 ? s : s.slice(0, nl)).replace(/^[\s—–:：-]+/, '')
      at = nl < 0 ? to : base + nl
      if (WORDS.test(tail)) {
        o.description = [o.description, tail].filter(Boolean).join(' ')
        last = at
      }
      own = nl < 0 ? '' : s.slice(nl)
    }
    // A list's bullet or number before an option.
    own = own.replace(/(^|\n)[ \t]*(?:[-*+]|\d+[.)])[ \t]*$/, '$1')
    if (WORDS.test(own) || own.split('\n').some((l) => DOTS.test(l))) {
      own = own.replace(/\n\s*\n/g, '\n').trim()
      o ? notes.push({ at, own }) : before.push(own)
    }
  }
  const add = (text, closed) => {
    // Without an end tag, an option ends with its paragraph at the latest.
    const gap = closed ? -1 : text.search(/\S[^\S\n]*\n\s*\n/)
    const body = gap < 0 ? text : text.slice(0, gap + 1)
    const o = option.attrs
    const child = (names) => line(new RegExp(`<(${names})>([\\s\\S]*?)</\\1>`, 'i').exec(body)?.[2])
    const name = closed && child('label|name|title')
    let label = name || line(body)
    let more = name ? child('description') : ''
    if (!closed) {
      const m = /^\s*([^\n]*)([\s\S]*)$/.exec(body)
      label = line(m[1])
      more = line(m[2])
    }
    label ||= line(o.label ?? o.title ?? o.name ?? o.text ?? o.value)
    const bare = !label
    label ||= line(o.description)
    const description = [bare ? '' : line(o.description), more].filter(Boolean).join(' ')
    const same = options.find((x) => x.label === label)
    if (same && description && same.description !== description) label = `${label} (${description})`
    if (label && !options.some((x) => x.label === label)) options.push({ label, description })
    const from = option.from
    option = null
    return from + body.length
  }

  let from = head.end
  for (;;) {
    const at = rest.indexOf('<', from)
    if (at < 0 || at > BLOCK_CAP) break
    from = at + 1
    const t = tagAt(rest, at, final)
    if (t === 'more') { if (rest.length <= BLOCK_CAP) return 'open'; break }
    if (!t) continue
    if (!options.length && !option && at - head.end > lead) break
    // The answer went on after a block without an end tag, and shows code.
    const since = rest.slice(option ? option.from : pos, at)
    if ((!option || /\n\s*\n/.test(since)) && createCode().at(since)) {
      if (option) last = add(since, false)
      if (options.length) { end = last; break }
      continue
    }
    // A sentence in a later paragraph that names a tag: the block ended before it.
    if ((options.length || option) && /\n\s*\n/.test(since) && WORDS.test(rest.slice(rest.lastIndexOf('\n', at) + 1, at).replace(/^\s*\d+[.)]/, ''))) {
      const behind = /^[ \t]*(\S?)/.exec(rest.slice(t.end))[1]
      if (isCard(t) && t.close && !behind && !final && !rest.slice(t.end).includes('\n')) return 'open'
      // The end tag of an option of several paragraphs has the next tag behind it.
      let ends = false
      if (option && t.close && t.name === 'option') {
        const next = rest.slice(t.end).trimStart()
        ends = /^<\/?(?:options?|decisions?|question)[\s>]/i.test(next)
        if (!ends && !final && /^(?:<[/a-z]{0,11})?$/i.test(next)) return 'open'
      }
      const named = ends ? false : isCard(t) ? t.close && behind && behind !== '<' : t.name === 'option' && !Object.keys(t.attrs).length
      if (named && !(option && t.close && !isCard(t) && !options.length)) {
        if (option) last = add(since, false)
        end = last
        break
      }
    }
    if (option) {
      const body = rest.slice(option.from, at)
      if (t.name === 'option' && t.close) {
        add(body, true)
        pos = from = last = t.end
        continue
      }
      if (t.close && !isCard(t) && !startsLine(at)) {
        // The wrong end tag, unless the right one is still on the line.
        const literal = closesOnLine(t.end)
        if (literal === undefined) return 'open'
        if (literal) continue
        add(body, true)
        pos = from = last = t.end
        continue
      }
      if (t.name === 'question' || t.name === 'options') {
        if (!startsLine(at)) continue
      } else if (!startsLine(at)) {
        // A tag named in a label ("Use <option> elements").
        const literal = closesOnLine(t.end)
        if (literal === undefined) return 'open'
        if (literal && !(isCard(t) && /<option[\s>]/i.test(rest.slice(t.end, rest.indexOf('\n', t.end) < 0 ? undefined : rest.indexOf('\n', t.end))))) continue
      }
      pos = last = add(body, false)
      if (rest.slice(pos, at).trim()) text(pos, at, false)
      pos = at
      // "<option>A</decision>" with more options behind it: the wrong end tag.
      if (t.close && isCard(t) && !startsLine(at)) {
        const next = rest.slice(t.end).trimStart()
        if (!final && '<option'.startsWith(next.slice(0, 7).toLowerCase()) && next.length < 8) return 'open'
        if (/^<option[\s>]/i.test(next)) {
          pos = from = last = t.end
          continue
        }
      }
    } else if (question !== null) {
      asked = line(rest.slice(question, at))
      question = null
      pos = at
      if (t.name === 'question') { pos = from = t.end; continue }
    } else if (isCard(t) && !t.close && !startsLine(at) && rest.slice(pos, at).trim() && t.attrs.question === undefined) {
      continue // named in a sentence
    } else {
      text(pos, at, pos === last)
      pos = at
    }
    if (isCard(t) && t.close) { end = t.end; closed = true; break }
    if (isCard(t)) {
      // The next block. This one is over, or was only the wrapper around it.
      if (options.length) { end = last; break }
      if (head.name === 'question') return null
      // "<decision> tags may stay open." is a sentence.
      if (head.name === 'decision' && a.question === undefined && !ownLine && WORDS.test(rest.slice(head.end, at))) return null
      const said = [line(a.question ?? a.title), line(a.description)].filter(Boolean).join('\n\n')
      const gap = /^\s*/.exec(rest.slice(head.end))[0].length
      return { length: head.end + gap, text: said }
    }
    if (t.name === 'question' && !t.close && options.length && (asked !== undefined || a.question !== undefined)) { end = last; break }
    if (t.name === 'option' && !t.close && !options.length && WORDS.test(rest.slice(Math.max(head.end, rest.lastIndexOf('\n', at)), at).replace(/^[\s\S]*>/, '').replace(/\d+[.)]/, ''))) prosy = true
    if (t.name === 'option' && t.empty && !t.close) {
      option = { from: t.end, attrs: t.attrs }
      add('', true)
      last = t.end
    } else if (t.name === 'option' && !t.close) option = { from: t.end, attrs: t.attrs }
    else if (t.name === 'question' && !t.close) {
      const q = t.attrs
      const said = line(q.text ?? q.question ?? q.label)
      if (said) asked = said
      else question = t.end
    } else if (options.length) last = t.end
    pos = from = t.end
  }
  if (end < 0) {
    if (rest.length <= BLOCK_CAP && !final && (options.length || option || rest.length - head.end <= lead)) return 'open'
    if (!options.length && !option && rest.length - head.end > lead) {
      // Too far from a block to wait for it. A wrapper alone on its line still says nothing.
      return head.name === 'decisions' && ownLine && !inline ? { length: head.end, text: line(a.question ?? a.title) } : null
    }
    if (rest.length > BLOCK_CAP && !final) return null
    if (option) {
      last = add(/^\s*[^\n]*/.exec(rest.slice(option.from))[0], false)
    } else if (options.length) {
      // What stands behind the last option on its line belongs to it.
      const nl = rest.indexOf('\n', pos)
      const stop = nl < 0 ? rest.length : nl
      if (pos === last) { text(pos, stop, true); last = stop }
    } else if (a.question !== undefined && !rest.slice(head.end).trim()) last = rest.length
    else return null
    end = last
  }
  if (end > BLOCK_CAP) return null
  if (asked === undefined && a.question === undefined && before.length) asked = line(before.shift() + (before.length ? ` ${before.splice(0).join(' ')}` : ''))
  // Text behind the block's end is not part of it.
  const loose = [...before, ...notes.filter((n) => n.at < end).map((n) => n.own)]
  const own = a.question !== undefined || asked !== undefined
  let q = line(a.question ?? asked ?? a.title)
  if (!q && options.length >= 2) q = options.some((o) => /[\u3400-\u9fff]/.test(o.label)) ? '请选择' : 'Which one?'
  const note = loose.join('\n')
  // A broken tag of the card left over means it was not read right.
  if (!q || LEFTOVER.test(note) || (a.question === undefined && LEFTOVER.test(asked ?? ''))) return null
  // An example ("...") or a sentence about the markup.
  if (DOTS.test(q) || options.some((o) => DOTS.test(o.label) || DOTS.test(o.description)) || loose.some((n) => n.split('\n').some((l) => DOTS.test(l)))) return null
  if (prosy && (options.length < 2 || !closed)) return null
  if (inline && (options.length < 2 || (loose.length && !ownLine))) return null
  if (!options.length && a.question === undefined) return null
  return {
    length: end,
    decision: { question: q, header: line(a.header ?? (own ? a.title : '')), multi: /^(true|multiple|multi|1|yes)$/i.test(a.multiple ?? a.multi ?? a.multiselect ?? a['multi-select'] ?? a.type ?? ''), options, note },
  }
}

/** One complete block -> { question, header, multi, options, note } or null when it is no choice. */
export const parseDecision = (block) => readBlock(block, true, false)?.decision ?? null

const FENCE = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}|~{3,})(.*)$/
/**
 * Whether a place in the answer is code: an example of the markup is not a
 * question. Text that has been dealt with is passed to `advance`, so a long
 * answer is read once and not again for every piece that arrives.
 */
// A tab or four blanks: code, when it does not continue a paragraph.
const INDENTED = /^(?: {4}| {0,3}\t)/
function createCode() {
  let fence = ''
  let line = ''
  // Whether the line before this one was blank (or there is none), and whether
  // an indented code block is open. Blank lines do not end such a block.
  let blank = true
  let indented = false
  const walk = (state, text) => {
    const lines = (state.line + text).split('\n')
    state.line = lines.pop()
    for (const l of lines) {
      const m = FENCE.exec(l)
      if (!l.trim()) state.blank = true
      else {
        state.indented = !state.fence && INDENTED.test(l) && (state.blank || state.indented)
        state.blank = false
      }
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
      ({ fence, line, blank, indented } = walk({ fence, line, blank, indented }, text))
    },
    /** Whether only blanks stand before the end of `text` on its line. */
    lineStart: (text) => !(text.includes('\n') ? text.slice(text.lastIndexOf('\n') + 1) : line + text).trim(),
    /** Whether the end of `text`, which follows what was passed on, is code. */
    at(text) {
      const s = walk({ fence, line, blank, indented }, text)
      if (s.fence) return true
      if (INDENTED.test(s.line) && (s.blank || s.indented)) return true
      // A span ends at the next run of as many backticks as it began with.
      let open = 0
      for (const [run] of s.line.matchAll(/`+/g)) open = !open ? run.length : run.length === open ? 0 : open
      return open > 0
    },
  }
}

const CARD_TAGS = ['decisions', 'options', 'question']
/** Whether `s`, the end of an answer, is a tag of the card that was cut off. */
function isCutTag(s) {
  const m = /^<(\/?)([a-z]*)(\s[^>]*)?$/i.exec(s)
  if (!m) return false
  if (!m[1] && !m[2]) return !m[3] // a lone "<"
  const name = m[2].toLowerCase()
  return m[3] ? /^(?:decisions?|options?|question)$/.test(name) : CARD_TAGS.some((n) => n.startsWith(name))
}

/**
 * The next place in `text` (from `from` on) that is or may become markup.
 * `near(i)`: whether only blanks stand between the last block and `i`.
 * -> { start, end, decision } a block; { start, end, text? } a tag to leave out;
 * { start } not finished yet; null none.
 */
function nextBlock(text, from, final, code, seen, near) {
  for (let at = from; ;) {
    const start = text.indexOf('<', at)
    if (start < 0) return null
    at = start + 1
    const rest = text.slice(start)
    if (rest.length < 12 && !rest.includes('>')) {
      const cut = isCutTag(rest) || rest === '<'
      if (cut && !final && (seen || rest === '<' || /^<(?:d|$)/i.test(rest))) return { start }
    }
    if (seen && final && isCutTag(rest) && (near(start) || code.lineStart(text.slice(0, start)))) return { start, end: text.length }
    if (seen && rest[1] === '/') {
      const t = tagAt(text, start, final)
      if (!t || t === 'more') {
        if (!final && isCutTag(rest)) return { start }
        continue
      }
      if (!final && near(start, true) && !text.slice(t.end).replace(/^[ \t]+/, '')) return { start }
      const words = /^[ \t]*[^\s<]/.test(text.slice(t.end))
      if (near(start) && !(words && near(start, true))) return { start, end: t.end }
      if (!isCard(t) || !code.lineStart(text.slice(0, start))) continue
      // Alone on its line it closes a wrapper; in a sentence it is a word.
      const next = /[^ \t\r]/.exec(text.slice(t.end))
      if (!next && !final) return { start }
      if (next && next[0] !== '\n') continue
      if (!code.at(text.slice(0, start))) return { start, end: t.end }
      continue
    }
    // An empty pair, or an opening tag where the end tag belongs.
    const empty = /^<decisions?\s*>\s*(?:<\/decisions?\s*>|$)/i.exec(rest)
    if (seen && empty && near(start) && (final || empty[0].endsWith('>') && empty[0].includes('</'))) return { start, end: start + empty[0].length }
    if (!(/^<decisions?[\s>,/]/i.test(rest) || (seen && (near(start) || code.lineStart(text.slice(0, start))) && /^<question[\s>]/i.test(rest))) || code.at(text.slice(0, start))) continue
    const inline = !code.lineStart(text.slice(0, start)) && !near(start)
    let b = null
    if (final) {
      // The answer may end within a tag.
      const lt = rest.lastIndexOf('<')
      const whole = lt > 0 && isCutTag(rest.slice(lt)) ? rest.slice(0, lt) : rest
      b = readBlock(whole, true, inline)
      if (b?.decision && whole !== rest && !whole.slice(b.length).trim()) b.length = rest.length
    } else b = readBlock(rest, false, inline)
    if (b === 'open') return { start, open: true }
    if (b) return { start, end: start + b.length, decision: b.decision, text: b.text }
  }
}

/** The question as readable text, for a client without a question tool. */
export function renderDecision(d) {
  const list = d.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n')
  return [d.question, d.note, list].filter(Boolean).join('\n\n')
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

// On disk the record outlives the host process. The plugin host restarts often,
// and a client that sends no session id is found again by its history alone:
// when the record of a dialog was lost, the next request no longer matched what
// the thread had said, and the conversation was handed to a new thread (live
// 2026-12-25, Antigravity: four restarts between a dialog and its answer, four
// threads lost; the one dialog with no restart in between kept its thread).
const MEMO_BYTES = 2 * 1024 * 1024
const MEMO_TTL_MS = 14 * 24 * 60 * 60 * 1000
const validValue = (v) => v === true || (v && typeof v === 'object' && typeof v.raw === 'string' && (v.shown === undefined || typeof v.shown === 'string'))

/**
 * What each dialog stood for. With `file` it is also kept there: read when the
 * memo is made, written after every change, and read again when another host
 * process has written it. The file holds the text of the answers that ended in
 * a choice, so it is private to the user. No file error ever reaches a caller:
 * the record then lives in memory only, as it does without `file`.
 */
export function createAskMemo({ file, maxBytes = MEMO_BYTES, ttlMs = MEMO_TTL_MS, now = Date.now, log } = {}) {
  const m = new Map() // key -> { v, at }, oldest first
  const set = (k, v, at) => { m.delete(k); m.set(k, { v, at }) }
  const cap = () => { while (m.size > MEMO_MAX) m.delete(m.keys().next().value) }
  if (!file) {
    return {
      get: (k) => m.get(k)?.v,
      set(k, v) { set(k, v, now()); cap() },
    }
  }

  let seen = '' // the file as last read or written here
  let looked = false // the file was checked in this burst of calls
  let queued = false
  let told = false
  let unread = false // the file is there and could not be opened just now
  let held = false // a write was put off because of that
  const fail = (what, e) => {
    if (told) return
    told = true
    try { log?.(`[ask] the dialog record could not be ${what} (${e?.code || e?.message || e}); it is kept in memory until the host restarts`) } catch {}
  }
  const stamp = () => {
    try { const s = statSync(file); return `${s.ino}:${s.size}:${s.mtimeMs}` } catch { return '' }
  }
  /** Takes in what the file holds and this memo does not. -> whether it changed. */
  const merge = () => {
    unread = false
    const at = stamp()
    if (at === seen) return false
    if (!at) { seen = at; return false }
    let rows
    try {
      const db = JSON.parse(readFileSync(file, 'utf8'))
      rows = Array.isArray(db?.entries) ? db.entries : []
    } catch (e) {
      // A missing one was removed between the two calls.
      if (e?.code === 'ENOENT') return false
      fail('read', e)
      // Half a file is a crash or a disk error and will not get better: start
      // over. A file that only could not be opened still holds what another
      // host wrote, so it is read again next time and not written over now.
      if (e instanceof SyntaxError) seen = at
      else unread = true
      return false
    }
    seen = at
    const t = now()
    let added = false
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const [k, v, when] = row
      if (typeof k !== 'string' || !validValue(v) || !Number.isFinite(when)) continue
      if (t - when > ttlMs) continue
      const mine = m.get(k)
      if (mine && mine.at >= when) continue
      m.set(k, { v, at: when })
      added = true
    }
    if (!added) return false
    const all = [...m].sort((a, b) => a[1].at - b[1].at)
    m.clear()
    for (const [k, e] of all) m.set(k, e)
    cap()
    return true
  }
  const save = () => {
    queued = false
    try {
      merge()
      if (unread) { held = true; return }
      held = false
      const t = now()
      for (const [k, e] of m) if (t - e.at > ttlMs) m.delete(k)
      const rows = [...m].map(([k, e]) => JSON.stringify([k, e.v, e.at]))
      const HEAD = '{"v":1,"entries":['
      let size = HEAD.length + 2 + rows.reduce((n, r) => n + Buffer.byteLength(r) + 1, 0)
      let from = 0
      // The oldest go first; the newest dialog is the one about to be answered.
      // They leave the file only: the host that showed them still answers them.
      while (from < rows.length - 1 && size > maxBytes) size -= Buffer.byteLength(rows[from++]) + 1
      const dir = path.dirname(file)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      try {
        writeFileSync(tmp, `${HEAD}${rows.slice(from).join(',')}]}`, { mode: 0o600 })
        renameSync(tmp, file)
      } catch (e) {
        try { unlinkSync(tmp) } catch {}
        throw e
      }
      seen = stamp()
      told = false
    } catch (e) {
      fail('saved', e)
    }
  }
  try { merge() } catch (e) { fail('read', e) }
  return {
    get(k) {
      const hit = m.get(k)
      if (hit) return hit.v
      // Another host process may have shown the dialog. One look per burst of
      // calls is enough: a request is restored in one go, and asks many times.
      if (looked) return undefined
      looked = true
      queueMicrotask(() => { looked = false })
      try { merge() } catch (e) { fail('read', e) }
      // What was put off while the file could not be read is written now.
      if (held && !unread && !queued) { queued = true; queueMicrotask(save) }
      return m.get(k)?.v
    },
    set(k, v) {
      set(k, v, now())
      cap()
      // One answer records itself under several keys: one write for all of them,
      // and before anything else runs, so a restart right after still finds it.
      if (queued) return
      queued = true
      queueMicrotask(save)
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

// One question as its dialog showed it: the question, then what could be
// picked. A client's answer names the picked label and nothing else ("all
// three"), and the thread that reads it may no longer hold the turn in which
// the choice was written (see the idle check in native.mjs), so the message is
// complete by itself.
function shownOf(d, i) {
  const options = (d.options ?? []).map((o) => {
    const label = String(o?.label ?? '').trim()
    const description = String(o?.description ?? '').trim()
    return label && description && description !== label ? `  - ${label} — ${description}` : label || description ? `  - ${label || description}` : ''
  }).filter(Boolean)
  return [`decision_${i + 1}: ${d.question}`, ...options].join('\n')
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
        asked.set(id, questions.map(shownOf).join('\n'))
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
  let blocks = [] // { start, end, decision? } in `kept`; without a decision it is a tag to leave out
  let open = false // whether a block has begun at `from` and goes on
  let seen = false // whether the answer has had a block or a wrapper
  let after = false // whether only blanks came between the last block and `kept`
  let blanks = '' // those blanks
  let read = 0 // the length of `kept` when it was last searched
  const code = createCode()
  const out = (s) => { shown += s; return s }
  /** Whether only blanks came between the last block and `i`; `apart`: with an empty line. */
  const near = (i, apart) => {
    const b = blocks.at(-1)
    const gap = (b ? '' : blanks) + kept.slice(b?.end ?? 0, i)
    return (b ? true : after) && !gap.trim() && (!apart || /\n\s*\n/.test(gap))
  }
  const scan = (final) => {
    read = kept.length
    for (;;) {
      const b = nextBlock(kept, from, final, code, seen, near)
      if (!b?.end) {
        from = b ? b.start : kept.length
        open = !!b?.open
        return
      }
      blocks.push(b)
      seen = true
      from = b.end
    }
  }
  /** `kept` up to `upto`, with each block written by `write`; `tight`: a block that leaves nothing leaves no gap either. */
  const take = (upto, write, tight = false) => {
    let s = ''
    let at = 0
    const add = (to) => {
      let next = kept.slice(at, to)
      if (tight && at > 0) {
        const lead = /^\n*/.exec(next)[0].length
        next = next.slice(Math.min(lead, Math.max(0, lead + /\n*$/.exec(shown + s)[0].length - 2)))
      }
      s += next
    }
    for (const b of blocks) {
      add(b.start)
      const w = b.decision ? write(b.decision) : b.text ? `${b.text}\n\n` : ''
      // Right after a list, the question would read as part of its last entry.
      const before = shown + s
      s += w && before.trim() ? `${'\n'.repeat(Math.max(0, 2 - /\n*$/.exec(before)[0].length))}${w}` : w
      at = b.end
    }
    add(upto)
    after = (blocks.length > 0 || after) && !kept.slice(at, upto).trim()
    blanks = after ? (blocks.length ? '' : blanks) + kept.slice(at, upto) : ''
    code.advance(kept.slice(0, upto))
    kept = kept.slice(upto)
    read = Math.max(0, read - upto)
    from = 0
    open &&= kept.length > 0
    blocks = []
    return s
  }
  return {
    /** Tool calls of the model itself, on their way to the client. */
    own(calls) {
      for (const c of calls) if (c?.id && NAMES.test(c.function?.name)) memo.set(ownKey(c.id), true)
    },
    push(delta) {
      // A block is not read again for every piece, only when it may have ended
      // or has grown by a part of its size.
      const size = kept.length + delta.length
      const idle = open && !/<\/decisions?\s*>/i.test(kept.slice(-20) + delta) && size - read < Math.max(48, (size - from) / 12) && !/>\s*$/.test(kept.slice(-40))
      raw += delta
      kept += delta
      if (!idle) scan(false)
      // Whether a block becomes a call is known at the end of the answer.
      if (ask && blocks.some((b) => b.decision)) return ''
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
      // A dialog needs two options to choose from.
      const all = blocks.map((b) => b.decision).filter((d) => d?.options.length >= 2)
      if (!canAsk || !ask || !all.length) {
        const text = this.flush()
        if (shown !== raw && shown.trim()) memo.set(textKey(shown), { raw })
        return { text, call: null }
      }
      // Claude Code refuses a call that asks the same question twice.
      const now = all.filter((d, i) => all.findIndex((x) => x.question === d.question) === i).slice(0, ask.max)
      const text = out(take(kept.length, (d) => (now.some((x) => sameChoice(x, d)) ? d.note : renderDecision(d)), true).trimEnd())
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
