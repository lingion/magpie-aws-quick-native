// The event dump (AWS_QUICK_EVENT_DUMP) writes whole tool frames so a live
// failure can be read back. Those frames carry what the client's Bash command
// and Read tool touched: tokens, keys, credentials. Values are walked before
// they are turned into text, because call arguments travel as JSON inside
// JSON, where a rule for `"password":"..."` finds nothing. When in doubt a
// value is hidden: the dump is for reading the course of events.
const GONE = '<redacted>'
const DUMP_LIMIT = 2000
const MAX_DEPTH = 40

// Always a secret, whatever stands next to it.
const SHAPES = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g, /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g, /\bnpm_[A-Za-z0-9]{20,}/g, /\bxox[a-z]-[A-Za-z0-9-]{10,}/g, /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)*/g,
]
// Secrets known by their place in a command or an address.
const PLACES = [
  [/(:\/\/[^\s/:@"']{0,200}:)[^\s/"']{1,300}@/g, `$1${GONE}@`],
  [/(:\/\/)[^\s/:@"']{16,300}@/g, `$1${GONE}@`],
  [/(\s(?:-u|-U|--user|--proxy-user)[\s=]{0,4}(\\*["'])[^\s:"'\\]{0,200}:)[\s\S]*?(?=\2|$)/g, `$1${GONE}`],
  [/(\s(?:-u|-U|--user|--proxy-user)[\s=]{0,4}[^\s:"'\\]{1,200}:)[^\s"']+/g, `$1${GONE}`],
  [/(\b(?:mysql\w*|mariadb\w*|sshpass)\b[^\n|;&]{0,300}?\s-p\s?)(?:(\\*["'])[\s\S]*?(?:\2|$)|[^\s"'\\]+)/g, `$1${GONE}`],
]

const SECRET_NAME = /token|secret|passw(?:or)?d|passphrase|passcode|credential|cookie|authorization|(?:api|access|account|private|signing|encryption|shared|master|client|session|storage)key|connectionstring/
// A field about a secret that does not hold one.
const ABOUT = /tokeni[sz]|(?:count|limit|usage|type|budget|length|expir(?:es|ed|y)(?:at|in)?|ttl|filename|path)$/

/** 'yes', 'maybe' (a count or a directory carries the same name), or ''. */
function secretName(name) {
  const id = String(name)
  if (!id || id.length > 200) return ''
  const flat = id.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
  if (ABOUT.test(flat)) return ''
  if (/tokens$/.test(flat)) return 'maybe'
  if (SECRET_NAME.test(flat)) return 'yes'
  const words = id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
  if (words.includes('auth') || words.includes('otp')) return 'yes'
  return words.includes('pwd') || words.includes('pass') ? 'maybe' : ''
}
/** What a 'maybe' field holds when it is a count or a working directory. */
const HARMLESS = /^\s*(?:\d[\d,.]*(?![\w])|[/~])/

const shapes = (s) => {
  let out = s
  for (const re of SHAPES) out = out.replace(re, GONE)
  return out
}

const at = (re, s, i) => { re.lastIndex = i; return re.exec(s) }
const SEP = /(?:\\*["'`])?\]?[ \t]*(?::=|=>|[:=!]={0,2})/y
const PAIR = /\\*["'][\s,]{0,8}\\*["']?(?:value|val)\\*["']?\s{0,8}[:=]/iy
const BLANK = /(?:[ \t]|\\+[nrt](?=\s*\\*["']))*/y
const OPEN = /(\\*)("""|'''|["'`])/y
const LINE = /[^\n]*/y
const BLOCK = /[ \t]*[|>]?[-+\d]*[ \t]*\r?(?:\n[ \t]+[^\n]*)+/y
const WORD = /(?:\\[\s\S]|[^\s\\])+/y

/** End of the value starting at `i`; `tight` when nothing stands before it. */
function valueEnd(s, i, tight) {
  const q = at(OPEN, s, i)
  if (q) {
    // The closing quote is escaped no deeper than the opening one.
    const [all, slashes, quote] = q
    for (let j = s.indexOf(quote, i + all.length); j >= 0; j = s.indexOf(quote, j + 1)) {
      let n = 0
      while (n <= slashes.length && s[j - 1 - n] === '\\') n++
      if (n > slashes.length) continue
      j += quote.length
      // Shell words go on behind a quote: "abc"def.
      while (j < s.length && /[\w$.+/@%-]/.test(s[j])) j++
      return j
    }
    return s.length
  }
  if (s[i] === '{' || s[i] === '[') {
    let depth = 0
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{' || s[j] === '[') depth++
      else if ((s[j] === '}' || s[j] === ']') && !--depth) return j + 1
    }
    return s.length
  }
  const block = at(BLOCK, s, i)
  if (block) return i + block[0].length
  if (tight && !s.startsWith('$(', i)) {
    // Up to the blank, over quoted parts that contain one.
    let j = i
    while (j < s.length && !/\s/.test(s[j])) {
      if (s[j] === '\\') j += 2
      else if (s[j] === '"' || s[j] === "'") {
        const close = s.indexOf(s[j], j + 1)
        if (close < 0) return s.length
        j = close + 1
      } else j++
    }
    return Math.min(j, s.length)
  }
  return i + at(LINE, s, i)[0].length
}

/** Hide what a secret's name points at, in text of any format. */
function named(s) {
  const NAME = /[A-Za-z0-9_-]+/g
  let out = ''
  let done = 0
  for (let m; (m = NAME.exec(s));) {
    const sure = secretName(m[0])
    if (!sure) continue
    const end = m.index + m[0].length
    let from = -1
    let to = -1
    const pair = at(PAIR, s, end)
    const sep = pair ?? at(SEP, s, end)
    if (sep) {
      const i = end + sep[0].length
      from = i + at(BLANK, s, i)[0].length
      to = valueEnd(s, from, from === i && /[^:]$/.test(sep[0]) && !/\s/.test(sep[0]))
    } else if (/\s/.test(s[end] ?? '')) {
      // Named by position: --token x, set API_TOKEN x, a .netrc line.
      const before = s.slice(Math.max(0, m.index - 300), m.index)
      if (m[0][0] === '-' || /\bset(?:env)?\s+$/i.test(before)
        || (/^passw(?:or)?d$/i.test(m[0]) && /(?:^|\n)[ \t]*$|\blogin\s+\S+\s+$/.test(before))) {
        from = end + /^\s*/.exec(s.slice(end, end + 200))[0].length
        if (s.startsWith('--', from)) continue
        to = at(OPEN, s, from) ? valueEnd(s, from, true) : from + (at(WORD, s, from)?.[0].length ?? 0)
      }
    } else if (s[end] === '>' && s[m.index - 1] === '<') {
      from = end + 1
      to = s.indexOf('</', from)
      if (to < 0) to = s.length
    }
    if (from < 0 || to <= from) continue
    if (sure === 'maybe' && HARMLESS.test(s.slice(from, Math.min(to, from + 40)))) continue
    out += s.slice(done, from) + GONE
    done = to
    NAME.lastIndex = Math.max(to, end)
  }
  return out + s.slice(done)
}

/** Text of any format with its secrets hidden. */
export const scrub = (s) => {
  let out = shapes(String(s))
  for (const [re, to] of PLACES) out = out.replace(re, to)
  return named(out)
}

function cleanString(s, depth, above) {
  if (/^\s*[{["]/.test(s)) {
    let inner
    try { inner = JSON.parse(s) } catch { /* not JSON, or cut off: read as text */ }
    if (inner !== undefined && inner !== null) return JSON.stringify(clean(inner, depth + 1, above))
  }
  return scrub(s)
}

/** Everything under a secret's name, with only its structure left. */
function hide(v, sure, depth) {
  if (v == null || typeof v === 'boolean' || v === '') return v
  if (sure === 'maybe' && typeof v !== 'object' && HARMLESS.test(String(v))) return v
  if (typeof v !== 'object' || depth > MAX_DEPTH) return GONE
  if (Array.isArray(v)) return v.map((x) => hide(x, sure, depth + 1))
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k), hide(x, sure, depth + 1)]))
}

function cleanList(list, depth, above) {
  const db = list.some((x) => typeof x === 'string' && /(?:^|\/)(?:mysql\w*|mariadb\w*|sshpass)$/.test(x))
  return list.map((v, i) => {
    const prev = list[i - 1]
    if (typeof prev === 'string') {
      const sure = /^[\w-]+$/.test(prev) ? secretName(prev) : ''
      if (sure) return hide(v, sure, depth + 1)
      if (typeof v === 'string' && /^(?:-u|-U|--user|--proxy-user)$/.test(prev) && v.includes(':')) return `${scrub(v.slice(0, v.indexOf(':')))}:${GONE}`
      if (db && prev === '-p') return GONE
    }
    if (db && typeof v === 'string' && /^-p./.test(v)) return `-p${GONE}`
    return clean(v, depth + 1, above)
  })
}

function clean(v, depth, above) {
  if (typeof v === 'string') return depth > MAX_DEPTH ? '<too deep>' : cleanString(v, depth, above)
  if (typeof v === 'bigint') return String(v)
  if (v == null || typeof v !== 'object') return v
  if (above.has(v)) return '<circular>'
  if (depth > MAX_DEPTH) return '<too deep>'
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `<${v.byteLength} bytes>`
  const path = new Set(above).add(v)
  if (typeof v.toJSON === 'function') return clean(v.toJSON(), depth + 1, path)
  if (Array.isArray(v)) return cleanList(v, depth, path)
  const label = v.name ?? v.key ?? v.header ?? v.field
  const labelled = typeof label === 'string' ? secretName(label) : ''
  return Object.fromEntries(Object.entries(v).map(([k, x]) => {
    const sure = secretName(k) || (labelled && /^(?:val|value|values|content|default)$/i.test(k) ? labelled : '')
    return [scrub(k), sure ? hide(x, sure, depth + 1) : clean(x, depth + 1, path)]
  }))
}

export const dumpValue = (v) => {
  let text
  try {
    const safe = clean(v, 0, new Set())
    text = typeof safe === 'string' ? safe : JSON.stringify(safe)
  } catch { text = '<unreadable>' }
  return (text ?? '').slice(0, DUMP_LIMIT)
}

// A piece of a stream says nothing about where a secret starts, so it is
// recorded by its length only.
const PIECE = /delta|partial/i
const EVENTS = new Set(['permission_request', 'error', 'tool_result', 'tool_start', 'tool_arguments'])

export const dumpFrame = (threadId, evt) => {
  const payload = evt?.payload ?? {}
  const streamed = PIECE.test(evt?.type ?? '')
  const isPiece = (k, v) => typeof v === 'string' && (PIECE.test(k) || (streamed && /^(?:text|content)$/.test(k)))
  const pieces = Object.entries(payload).filter(([k, v]) => isPiece(k, v))
  const text = typeof payload.text === 'string' && !isPiece('text', payload.text) ? dumpValue(payload.text).slice(0, 200) : ''
  return dumpValue({
    at: Date.now(), thread: String(threadId ?? '').slice(0, 8), type: evt?.type,
    ...(pieces.length ? { chars: pieces.reduce((n, [, v]) => n + v.length, 0) } : { text }),
    tid: evt?.thread_id ?? payload.thread_id ?? '', keys: Object.keys(payload).slice(0, 8),
    ...(EVENTS.has(evt?.type) ? { event: Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, isPiece(k, v) ? `<${v.length} chars>` : v])) } : {}),
  })
}
