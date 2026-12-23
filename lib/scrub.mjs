// The event dump (AWS_QUICK_EVENT_DUMP) records the course of events so a live
// failure can be read back. Its frames carry what the client's Bash command
// and Read tool touched: tokens, keys, credentials. Looking for secrets in
// that text cannot be complete, so it is the other way round: only protocol
// fields known by name are written out, everything else by its size.
import { appendFileSync, chmodSync, statSync } from 'node:fs'

const DUMP_LIMIT = 2000
const MAX_KEYS = 40
const MAX_PARSE = 100_000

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
// which call it was. Only plain words, one level deep behind the wrappers a
// call can come in ({ params: { arguments: … } }).
const CALL = /^(?:arguments|input|params|request_?body)$/i
const hidden = (v) => (v == null || typeof v === 'boolean' ? `<${v == null ? 'null' : 'boolean'}>` : size(v))
function call(v, depth = 0) {
  let args = v
  if (typeof v === 'string' && v.length <= MAX_PARSE && /^\s*\{/.test(v)) {
    try { args = JSON.parse(v) } catch { /* cut off: by its length */ }
  }
  if (!isRecord(args)) return hidden(v)
  return Object.fromEntries(Object.keys(args).slice(0, MAX_KEYS).map((k, i) => [
    /^[A-Za-z][A-Za-z_-]{0,30}$/.test(k) ? k : `<key ${i + 1}>`,
    depth < 2 && CALL.test(k) && isRecord(args[k]) ? call(args[k], depth + 1) : hidden(args[k]),
  ]))
}

// An error can repeat the command or the value it is about, with nothing
// that marks it. So its sentence is written with the words errors are made
// of, and every other word is left out.
const ERROR_WORDS = new Set(`a about access account action active again agent all allowed already an and another any api approval approved are argument arguments as ask at attempt authentication authorization authorized available aws bad be because been before being blocked body busy but by call calls can cancelled canceled cannot capacity chat check client close closed code command complete completed concurrent configured connect connection connector contact content context conversation could couldn't create credentials currently daily database decision denied detail details device did didn't directory disabled disconnected does doesn't due empty enabled encountered end ended error errors exceed exceeded exceeds exist exists expected expired fail failed failure fetch few field file filter find for forbidden format found from gateway given had handshake has have help high id in incomplete input internal invalid is isn't issue it it's its json key large later length limit limited limits load long longer lost malformed many max maximum message messages minute minutes missing mode model monthly more must network no not now of offline on online only open operation or out outpost over parameter parameters parse password per permission permissions please policy process processing profile provided quota quick rate reach reached read reason received refresh refused reject rejected remote request requests required reset resource response retry run running save schema seconds secret send server service session sign signed size socket something started state status stop stopped stream such support supported temporarily terminated than that the there this thread throttled throttling time timed timeout to token tokens too tool tools try trying type unable unauthorized unavailable unexpected unknown unreachable unsupported until up upgrade upstream usage use used user valid validation value version wait was we we've websocket were went when while with within without write wrong you you've your`.split(' '))
function errorText(s) {
  let out = ''
  for (const [, space, open, word, close] of s.slice(0, 300).replace(/\u2019/g, "'").matchAll(/(\s*)(\(?)(\S*?)([.,:;!?)]*)(?=\s|$)/g)) {
    if (!word) { if (!open && !close) continue }
    const known = ERROR_WORDS.has(word.toLowerCase()) || /^\d{1,3}$/.test(word) || /^(?:[A-Z][a-z]+){1,5}(?:Exception|Error)$/.test(word)
    if (known) out += (space && ' ') + open + word + close
    else if (!out.endsWith('<hidden>')) out += `${space && ' '}<hidden>`
  }
  return out
}

function record(v, isError, compact, depth = 0) {
  return fields(v, (k, x) => {
    if (ENVELOPES.has(k) && isRecord(x) && depth < 2) return record(x, isError, compact, depth + 1)
    if (isError && ERROR_TEXT.has(k)) {
      if (typeof x === 'string') return errorText(x)
      if (isRecord(x) && depth < 3) return record(x, isError, compact, depth + 1)
    }
    if (isError && k === 'errors' && Array.isArray(x) && depth < 3) return x.slice(0, 5).map((e) => (typeof e === 'string' ? errorText(e) : isRecord(e) ? record(e, isError, compact, depth + 1) : size(e)))
    if (LISTS.test(k) && Array.isArray(x)) return x.slice(0, MAX_KEYS).map((s) => (typeof s === 'string' && plainName(s) ? s : size(s)))
    if (PROTOCOL.test(k) && !SECRET_NAME.test(k)) {
      if (typeof x === 'number') return x
      if (typeof x === 'string' && (x === '' || plainName(x))) return x
    }
    return CALL.test(k) && !compact ? call(x) : size(x)
  })
}

const write = (v, isError) => {
  const line = (compact) => JSON.stringify(isRecord(v) ? record(v, isError, compact) : size(v))
  try {
    const text = line(false)
    // Without the calls' parameter names the end of a long line is still there.
    return text.length <= DUMP_LIMIT ? text : line(true).slice(0, DUMP_LIMIT)
  } catch { return '"<unreadable>"' }
}

export const dumpValue = (v) => write(v, false)

const ERRORS = new Set(['error', 'guardrail_blocked', 'stream_truncated'])
const EVENTS = new Set([...ERRORS, 'permission_request', 'tool_result', 'tool_start', 'tool_arguments'])

export const dumpFrame = (threadId, evt) => {
  const type = evt?.type
  const payload = isRecord(evt?.payload) ? evt.payload : {}
  const chars = ['delta', 'text', 'content'].reduce((n, k) => n + (typeof payload[k] === 'string' ? payload[k].length : 0), 0)
  const isError = ERRORS.has(type)
  let event = payload
  if (isError) {
    // The socket's own errors carry their fields beside the type.
    const { code, status, message, reason, error } = evt
    event = Object.fromEntries(Object.entries({ code, status, message: typeof evt.payload === 'string' ? evt.payload : message, reason, error, ...payload }).filter(([, x]) => x !== undefined))
  }
  return write({
    at: Date.now(), thread: String(threadId ?? '').slice(0, 8), type, chars,
    tid: evt?.thread_id ?? payload.thread_id ?? '', keys: Object.keys(payload).slice(0, 8),
    ...(EVENTS.has(type) ? { event } : {}),
  }, isError)
}

const owned = new Set()
/** Add a line to the dump file, which only its owner may read. */
export function appendDump(file, line) {
  if (!owned.has(file)) {
    owned.add(file)
    try { if (statSync(file).isFile()) chmodSync(file, 0o600) } catch { /* not there yet */ }
  }
  appendFileSync(file, `${line}\n`, { mode: 0o600 })
}
