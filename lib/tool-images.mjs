// Pictures a client read but did not send along.
//
// Antigravity in the OpenAI format sends only the text of a tool result. For
// a picture that is one line, "Showing binary file of type image/png", and
// the model went on to turn the file into Base64 text to see it
// (yetone/magpie#9487). The call names the file and the gateway runs on the
// same machine, so the picture is read from there.
//
// The conversation itself is never changed: threads are found again by its
// content. The callers get copies, for the pictures only.
import { constants } from 'node:fs'
import { lstat, open, readlink } from 'node:fs/promises'
import { isAbsolute, join, parse, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonRole, imagesOf, textOf, MAX_UPLOAD_IMAGE_BYTES } from './translate.mjs'

const READ_MS = 3000
const NOTES_BYTES = 1200
// The result gives whole seconds.
const CLOCK_SLACK_MS = 2000
const READER = /(?:^|[^a-z])(?:read_file|view_file)$/i
const PATH_KEYS = ['path', 'absolutepath', 'filepath', 'file_path', 'absolute_path', 'targetfile']
// The whole result, so that a text file quoting the line is not one.
const LINE = /^\s*(?:Created At: [^\n]*\n\s*)?(?:Completed At: ([^\n]*)\n\s*)?Showing binary file of type image\/[\w.+-]+\s*$/

/** The call a tool result answers, as the client's history has it. With the
 *  result itself, the nearest call before it: some clients use an id again. */
export function callOf(convo, id, result) {
  const at = result ? convo.indexOf(result) : -1
  for (let i = (at < 0 ? convo.length : at) - 1; i >= 0; i--) {
    const c = (convo[i]?.tool_calls ?? []).find((x) => x?.id === id)
    if (c) return { name: String(c.function?.name ?? ''), args: String(c.function?.arguments ?? '') }
  }
  return { name: '', args: '' }
}

function outputOf(content) {
  const text = textOf(content)
  if (!text.includes('Showing binary file of type image/')) return ''
  try {
    const v = JSON.parse(text)
    if (typeof v?.output === 'string') return v.output
  } catch {}
  return text
}

function localPath(args) {
  let v
  try { v = JSON.parse(args) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const key = Object.keys(v).find((k) => PATH_KEYS.includes(k.toLowerCase()) && typeof v[k] === 'string')
  let p = key ? v[key] : ''
  // A file URL is resolved on the way to a path, which would hide its "..".
  let written = p
  try { written = decodeURIComponent(p) } catch {}
  const dotted = /^file:/i.test(p) && written.split(/[\\/]/).includes('..')
  if (/^file:/i.test(p)) { try { p = fileURLToPath(p) } catch { return null } }
  // A network path would make this machine sign in to another one.
  return isAbsolute(p) && !/^[\\/]{2}/.test(p) && !p.includes('\0') ? { path: p, dotted } : null
}

/**
 * When the result says the file was read, or NaN. Only a full date and time
 * with its offset counts. `Date.parse` alone reads more than it understands:
 * "2026-12-24 23:57:55 +0800 CST", as Go prints a time, came out fourteen
 * hours late, the zone name taken for a US one.
 */
function readTime(text) {
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?\s*(Z|[+-]\d\d:?\d\d)(?:\s.*)?$/i.exec(String(text ?? '').trim())
  if (!m) return NaN
  const offset = /^z$/i.test(m[4]) ? 'Z' : m[4].replace(/^(...):?(..)$/, '$1:$2')
  return Date.parse(`${m[1]}T${m[2]}${(m[3] ?? '').slice(0, 4)}${offset}`)
}

/**
 * What a time looked like, for the log: its form without its content. Every
 * digit and letter of any script is replaced, and whatever is then not plain
 * printable ASCII (a mark, a symbol, a control character that would act on the
 * terminal reading the log) becomes "?".
 */
const shapeOf = (text) => (String(text ?? '').trim()
  ? JSON.stringify(String(text).trim().slice(0, 40)
    .replace(/\p{N}/gu, '9').replace(/\p{L}/gu, (c) => (/\p{Lu}/u.test(c) ? 'A' : 'a')).replace(/[^ -~]/g, '?'))
  : 'none given')

/**
 * The picture a tool result only names: {path, dotted, at}, or null. `at` is
 * the time of the read, and Infinity where the result gives none that can be
 * used (none, one in another form, one still to come): nothing is then known
 * to have changed since. Such a picture is read all the same. Refusing it
 * asked the model to read again, the next result had no time either, and no
 * picture was ever seen (Antigravity, 0.2.7 before its release).
 */
function namedPicture(m, convo) {
  if (canonRole(m?.role) !== 'tool' || imagesOf(m.content).length) return null
  const line = LINE.exec(outputOf(m.content))
  if (!line) return null
  const call = callOf(convo, m.tool_call_id, m)
  const named = READER.test(call.name) ? localPath(call.args) : null
  if (!named) return null
  const at = readTime(line[1])
  return Number.isFinite(at) && at <= Date.now() + CLOCK_SLACK_MS ? { ...named, at } : { ...named, at: Infinity, untimed: shapeOf(line[1]) }
}

function imageType(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'image/gif'
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return ''
}

const why = (reason) => Object.assign(new Error(reason), { reason })

/**
 * The real path of the named file. The path comes from the conversation, so it
 * takes no "..". Symbolic links are followed, but none that changed after the
 * read at `at`: one retargeted since then leads to another file, whose own
 * times can look old.
 */
async function realFile({ path, dotted, at }) {
  if (dotted || path.split(/[\\/]/).includes('..')) throw why('its path goes through ".."')
  const split = (p) => p.split(sep === '/' ? '/' : /[\\/]/).filter(Boolean)
  let { root: real } = parse(path)
  const parts = split(path.slice(real.length))
  let links = 0
  while (parts.length) {
    const next = join(real, parts.shift())
    const s = await lstat(next)
    if (!s.isSymbolicLink()) { real = next; continue }
    if (Math.max(s.mtimeMs, s.ctimeMs) > at + CLOCK_SLACK_MS) throw why('a symbolic link on its path may have changed since it was read; read it again to see it as it is now')
    if (++links > 40) throw why('its path has too many symbolic links')
    // The target is walked in the same way: it may hold links of its own.
    const to = await readlink(next)
    if (isAbsolute(to)) real = parse(to).root
    parts.unshift(...split(isAbsolute(to) ? to.slice(real.length) : to))
  }
  return real
}

async function readPicture({ path, dotted, at }) {
  const real = await realFile({ path, dotted, at })
  // Not blocking: opening a pipe would otherwise wait for a writer.
  const f = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const s = await f.stat()
    if (!s.isFile()) throw why('it is not a file')
    // Both times: a file moved here from elsewhere keeps its old mtime.
    if (Math.max(s.mtimeMs, s.ctimeMs) > at + CLOCK_SLACK_MS) throw why('the file may have changed since it was read; read it again to see it as it is now')
    if (s.size > MAX_UPLOAD_IMAGE_BYTES) throw why(`it has ${(s.size / 1024 / 1024).toFixed(1)} MB and the limit is ${MAX_UPLOAD_IMAGE_BYTES / 1024 / 1024} MB; make a smaller copy and read that`)
    const data = Buffer.alloc(s.size)
    let n = 0
    while (n < data.length) {
      const { bytesRead } = await f.read(data, n, data.length - n, n)
      if (!bytesRead) break
      n += bytesRead
    }
    const bytes = data.subarray(0, n)
    const type = imageType(bytes)
    if (!type) throw why('its content is not a PNG, JPEG, GIF or WebP picture')
    return `data:${type};base64,${bytes.toString('base64')}`
  } finally { await f.close().catch(() => {}) }
}

function bounded(work) {
  let timer
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(why('reading it took too long')), READ_MS) })
  return Promise.race([work, limit]).finally(() => clearTimeout(timer))
}

/** Notes in one text. It takes room from the conversation, so it stays short; the newest are the ones named. */
export function joinNotes(notes) {
  const all = notes.filter(Boolean)
  const kept = []
  let size = 0
  for (const n of [...all].reverse()) {
    size += Buffer.byteLength(n) + 1
    if (size > NOTES_BYTES) break
    kept.unshift(n)
  }
  const more = all.length - kept.length
  return [more ? `[${more} more pictures are not attached; read one again if you need it]` : '', ...kept].filter(Boolean).join('\n')
}

const reasonOf = (e) => e?.reason
  ?? (e?.code === 'ENOENT' ? 'the file is no longer there'
    : e?.code === 'EACCES' || e?.code === 'EPERM' ? 'the gateway is not allowed to read it'
      : 'it could not be read')

/**
 * `messages` with the pictures their tool results only name, `convo` being
 * the conversation that holds the calls. Only the newest `max` are read. Why
 * one is missing is said in `note`, and in `notes` by message.
 */
export async function fillToolImages(messages, convo, { max = 8, log } = {}) {
  // Off where the callers are not on this machine: the path is theirs.
  const off = process.env.AWS_QUICK_LOCAL_IMAGES === '0'
  const named = messages.map((m) => (off ? null : namedPicture(m, convo)))
  let skip = named.filter(Boolean).length - max
  const notes = []
  const whys = new Map() // reason → how many
  const out = await Promise.all(messages.map(async (m, i) => {
    if (!named[i]) return m
    const { path } = named[i]
    const missing = (reason, short = reason.split(';')[0]) => { whys.set(short, (whys.get(short) ?? 0) + 1); notes[i] = `[the picture ${path.length > 300 ? `…${path.slice(-300)}` : path} is not attached: ${reason}]`; return m }
    if (skip-- > 0) return missing('only the newest pictures are; read it again if you need it', 'more pictures than one turn takes')
    try {
      const url = await bounded(readPicture(named[i]))
      return { ...m, content: [{ type: 'text', text: textOf(m.content) }, { type: 'image_url', image_url: { url } }] }
    } catch (e) { return missing(reasonOf(e)) }
  }))
  const asked = named.filter(Boolean).length
  const lost = notes.filter(Boolean).length
  // The reasons are in the log because the client shows none of this: "0 of 3"
  // alone took a day to explain. They are this file's own words, no path.
  const untimed = named.filter((n) => n?.untimed)
  const said = [
    `${asked - lost} of ${asked} picture(s) the client only named read from disk`,
    whys.size ? `not read: ${[...whys].map(([reason, n]) => `${n} × ${reason}`).join(', ')}` : '',
    untimed.length ? `${untimed.length} without a usable time of the read (${[...new Set(untimed.map((n) => n.untimed))].slice(0, 3).join(', ')})` : '',
  ]
  if (asked) log?.(said.filter(Boolean).join('; '))
  return { messages: out, notes, note: joinNotes(notes) }
}
