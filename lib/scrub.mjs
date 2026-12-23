// The event dump (AWS_QUICK_EVENT_DUMP) records the course of events so a live
// failure can be read back. Its frames carry what the client's Bash command
// and Read tool touched: tokens, keys, credentials. Looking for secrets in
// that text cannot be complete, so it is the other way round: only protocol
// fields known by name are written out, everything else by its size.
const DUMP_LIMIT = 2000
const MAX_KEYS = 40
const MAX_PARSE = 1_000_000

// Always a secret, whatever stands next to it.
const SHAPES = /-----BEGIN|\bsk-[\w-]{16,}|\b[sr]k_(?:live|test)_\w{10,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{16,}|\bnpm_\w{20,}|\bxox[a-z]-[\w-]{10,}|\bAIza[\w-]{30,}|\beyJ[\w-]{10,}/

// Fields of the protocol itself, never of a call's arguments or its result.
const PROTOCOL = /^(?:at|type|thread|tid|chars|name|tool_?name|status|status_?code|role|code|kind|error_?type|mode|model|scope|id|\w{1,40}(?:_id|Id))$/
const SECRET_NAME = /token|secret|passw|credential|cookie|key/i
const LISTS = /^(?:keys|available_?scopes)$/i
// The protocol's own envelopes: their fields are read by the same rules.
const ENVELOPES = new Set(['event', 'reply'])
const ERROR_TEXT = new Set(['message', 'error', 'reason', 'detail', 'text'])

const plainName = (s) => /^[\w.:/-]{1,80}$/.test(s) && !SHAPES.test(s)
const keyName = (k) => (k.length <= 40 && plainName(k) ? k : '<key>')

/** What a value is, with nothing of what it says. */
function size(v) {
  if (v == null || typeof v === 'boolean') return v ?? null
  if (typeof v === 'string') return `<${v.length} chars>`
  if (typeof v !== 'object') return `<${typeof v}>`
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `<${v.byteLength} bytes>`
  return Array.isArray(v) ? `<${v.length} items>` : `<${Object.keys(v).length} fields>`
}

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer)
const fields = (v, read) => Object.fromEntries(Object.keys(v).slice(0, MAX_KEYS).map((k) => [keyName(k), read(k, v[k])]))

// The parameters of a call: their names come from the tool's schema and tell
// which call it was. Only plain words, one level deep.
const CALL = /^(?:arguments|input|params|request_?body)$/i
function call(v) {
  let args = v
  if (typeof v === 'string' && v.length <= MAX_PARSE && /^\s*\{/.test(v)) {
    try { args = JSON.parse(v) } catch { /* cut off: by its length */ }
  }
  if (!isRecord(args)) return size(v)
  const names = Object.keys(args)
  if (!names.every((k) => /^[A-Za-z][A-Za-z_-]{0,30}$/.test(k))) return size(args)
  return fields(args, (_, x) => size(x))
}

/** The service's own error sentence, without anything it quotes. */
function errorText(s) {
  return s.slice(0, 300)
    .replace(/(["'`])[^"'`]*(?:["'`]|$)/g, '<quoted>')
    .replace(/\b(\w*(?:token|secret|passw|credential|cookie|key|auth)\w*\s*:)[\s\S]*/gi, '$1 <hidden>')
    .replace(/=\S*/g, '=<hidden>')
    .replace(/\S+/g, (w) => (w.length > 24 || /:\/\/|@/.test(w) || (/\d/.test(w) && /[A-Za-z]/.test(w)) ? '<hidden>' : w))
}

function record(v, isError, depth = 0) {
  return fields(v, (k, x) => {
    if (ENVELOPES.has(k) && isRecord(x) && depth < 2) return record(x, isError, depth + 1)
    if (isError && ERROR_TEXT.has(k)) {
      if (typeof x === 'string') return errorText(x)
      if (isRecord(x) && depth < 3) return record(x, isError, depth + 1)
    }
    if (LISTS.test(k) && Array.isArray(x)) return x.slice(0, MAX_KEYS).map((s) => (typeof s === 'string' && plainName(s) ? s : size(s)))
    if (PROTOCOL.test(k) && !SECRET_NAME.test(k)) {
      if (typeof x === 'number') return x
      if (typeof x === 'string' && (x === '' || plainName(x))) return x
    }
    return CALL.test(k) ? call(x) : size(x)
  })
}

const write = (v, isError) => {
  let text
  try { text = JSON.stringify(isRecord(v) ? record(v, isError) : size(v)) } catch { text = '"<unreadable>"' }
  return text.slice(0, DUMP_LIMIT)
}

export const dumpValue = (v) => write(v, false)

const EVENTS = new Set(['permission_request', 'error', 'tool_result', 'tool_start', 'tool_arguments'])

export const dumpFrame = (threadId, evt) => {
  const type = evt?.type
  const payload = isRecord(evt?.payload) ? evt.payload : {}
  const chars = ['delta', 'text', 'content'].reduce((n, k) => n + (typeof payload[k] === 'string' ? payload[k].length : 0), 0)
  return write({
    at: Date.now(), thread: String(threadId ?? '').slice(0, 8), type, chars,
    tid: evt?.thread_id ?? payload.thread_id ?? '', keys: Object.keys(payload).slice(0, 8),
    ...(EVENTS.has(type) ? { event: payload } : {}),
  }, type === 'error')
}
