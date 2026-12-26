// OpenAI ⇄ Quick message rendering + model/mode mapping.
// Conversation history travels in text. The application instructions travel
// separately in Quick's per-turn custom_prompt, which the desktop backend
// actually passes to the model.

/** Text content of one content-part object (OpenAI/Anthropic/Responses shapes). */
function partText(p, mapToolName) {
  if (typeof p === 'string') return p
  const t = p?.type
  if (t === 'text' || t === 'input_text' || t === 'output_text') return p.text ?? ''
  if (t === 'image_url' || t === 'input_image' || t === 'image') return '[image]'
  if (t === 'file' || t === 'input_file') return '[file omitted]'
  if (t === 'tool_result') return textOf(p.content, mapToolName) // string or nested parts
  if (t === 'tool_use') {
    const args = typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? {})
    const raw = p.name ?? 'tool'
    const name = mapToolName ? mapToolName(raw) : raw
    return `[called tool ${name}(${args})]`
  }
  return '' // thinking/redacted_thinking/audio/etc carry no user-visible text
}

/** Text content of an OpenAI message (string or parts array). */
export function textOf(content, mapToolName) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((p) => partText(p, mapToolName)).filter(Boolean).join('\n')
  }
  return String(content)
}

const DATA_URL = /^data:(image\/[\w.+-]+);base64,(.+)$/s

/** One image part as {mimeType, data(base64)} or {url} when it isn't inline data. */
function partImage(p) {
  const t = p?.type
  if (t !== 'image_url' && t !== 'input_image' && t !== 'image') return null
  const src = p.source
  if (src?.type === 'base64' && typeof src.data === 'string') return { mimeType: src.media_type || 'image/png', data: src.data }
  const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url ?? p.url ?? (typeof p.data === 'string' && p.mimeType ? `data:${p.mimeType};base64,${p.data}` : '')
  const m = DATA_URL.exec(String(url ?? ''))
  return m ? { mimeType: m[1], data: m[2].replace(/\s+/g, '') } : { url: String(url ?? '') }
}

/** Images in a message's content, including those nested in tool_result parts. */
export function imagesOf(content) {
  if (!Array.isArray(content)) return []
  return content.flatMap((p) => (p?.type === 'tool_result' ? imagesOf(p.content) : [partImage(p)].filter(Boolean)))
}

const IMAGE_ENTRY_OVERHEAD = 256

// Cloud-upload caps for images too big for the inline frame (per turn).
export const MAX_UPLOAD_IMAGE_BYTES = 3 * 1024 * 1024
export const MAX_UPLOADS = 4
export const MAX_UPLOAD_TOTAL_BYTES = 5 * 1024 * 1024

const imageExt = (mimeType) => mimeType?.split('/')[1]?.replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'img'
const decodedSize = (data) => {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.floor((data.length * 3) / 4) - pad
}

/**
 * Pick images from `messages` for user_message.attachments. Quick counts
 * inline attachment data against the same ~64 KB frame as the text, so only
 * images whose base64 fits `maxBytes` go inline; the rest (and non-inline
 * URLs) are counted in `skipped`. With `{upload:true}` (direct/cloud
 * sessions), inline-data images that don't fit instead queue in `toUpload`
 * for lib/attach.mjs, subject to the upload caps — anything beyond them
 * still lands in `skipped`. Names are numbered across inline + upload.
 */
export function pickImages(messages, maxBytes, { upload = false } = {}) {
  const attachments = []
  const toUpload = []
  let bytes = 0
  let skipped = 0
  let seq = 0
  let uploadCount = 0
  let uploadBytes = 0
  for (const m of messages) {
    for (const img of imagesOf(m.content)) {
      const cost = (img.data?.length ?? Infinity) + IMAGE_ENTRY_OVERHEAD
      if (img.data && bytes + cost <= maxBytes) {
        attachments.push({ type: 'image', name: `image-${++seq}.${imageExt(img.mimeType)}`, size: decodedSize(img.data), mimeType: img.mimeType, data: img.data })
        bytes += cost
        continue
      }
      const decoded = img.data ? decodedSize(img.data) : Infinity
      if (upload && img.data && decoded <= MAX_UPLOAD_IMAGE_BYTES && uploadCount < MAX_UPLOADS && uploadBytes + decoded <= MAX_UPLOAD_TOTAL_BYTES) {
        toUpload.push({ mimeType: img.mimeType, data: img.data, name: `image-${++seq}.${imageExt(img.mimeType)}` })
        uploadCount++
        uploadBytes += decoded
        continue
      }
      skipped++
    }
  }
  return { attachments, bytes, skipped, toUpload }
}

/**
 * Canonical role across client dialects: some agents/gateways emit 'ai',
 * 'human', 'observation' etc. instead of the OpenAI names. Thread-reuse
 * prefix matching and transcript rendering both key off this.
 */
export function canonRole(role) {
  const r = String(role ?? '').toLowerCase()
  if (r === 'assistant' || r === 'ai' || r === 'bot' || r === 'model' || r === 'assistant_message') return 'assistant'
  if (r === 'user' || r === 'human' || r === 'input') return 'user'
  if (r === 'tool' || r === 'tool_result' || r === 'observation' || r === 'tool_output') return 'tool'
  return r
}

/** Agent modes the desktop client can send as `agent_mode`. */
export const AGENT_MODES = Object.freeze(['fast', 'balanced', 'smart', 'advanced'])

export const MODELS = Object.freeze(
  AGENT_MODES.map((mode) => ({
    id: mode,
    object: 'model',
    created: 0,
    owned_by: 'aws-quick',
    name: { fast: 'Quick Fast', balanced: 'Quick Balanced', smart: 'Quick Smart', advanced: 'Quick Advanced' }[mode],
  })),
)

/** Map a requested model id to an agent_mode; unknown → 'smart'. */
export function modeFor(model) {
  const m = String(model ?? '').trim().toLowerCase()
  const bare = m.includes('/') ? m.split('/').pop() : m
  return AGENT_MODES.includes(bare) ? bare : 'smart'
}

/** thinking_effort levels the client understands (off/low/medium/high/max). */
export const EFFORT_LEVELS = Object.freeze(['off', 'low', 'medium', 'high', 'max'])

/**
 * thinking_effort from the X-Magpie-Effort header or body.reasoning_effort.
 * Returns undefined when unset/invalid (server then uses its default).
 */
export function effortFor(effortHeader, body) {
  // Claude Code (2.1.x) declares its thinking level in output_config.effort,
  // not in thinking/reasoning_effort, and sends no x-magpie-effort header: left
  // unread, every Claude Code turn ran with the server default and the client
  // got no thinking at all (live 2026-12-20, --effort max still streamed zero
  // thinking blocks).
  const raw = effortHeader ?? body?.output_config?.effort ?? body?.reasoning_effort ?? body?.thinking_effort
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (EFFORT_LEVELS.includes(v)) return v
  // magpie/OpenAI spellings → quick levels
  const map = { none: 'off', minimal: 'low', low: 'low', medium: 'medium', med: 'medium', high: 'high', xhigh: 'max', max: 'max' }
  return map[v] ?? (v === 'enabled' || v === 'true' ? 'high' : v === 'disabled' || v === 'false' ? 'off' : undefined)
}

export function renderToolCalls(calls, mapToolName) {
  if (!Array.isArray(calls) || !calls.length) return ''
  return calls
    .map((c) => {
      const raw = c?.function?.name ?? c?.name ?? 'tool'
      const name = mapToolName ? mapToolName(raw) : raw
      const args = c?.function?.arguments ?? c?.arguments ?? ''
      return `[called tool ${name}(${typeof args === 'string' ? args : JSON.stringify(args)})]`
    })
    .join('\n')
}

const te = new TextEncoder()
export const byteLen = (s) => te.encode(String(s ?? '')).length

/** user_message.text is hard-capped at 64 KB server-side; stay under it. */
export const UPSTREAM_TEXT_LIMIT = 60 * 1024
const SYSTEM_CAP = 24 * 1024
export const USER_TURN_CAP = 20 * 1024
const TOOL_RESULT_CAP = 16 * 1024
const TRUNC_MARK = '\n…[truncated]'

export function fitBytes(s, max, measure = byteLen) {
  if (measure(s) <= max) return s
  let lo = 0, hi = s.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (measure(s.slice(0, mid)) <= max) lo = mid
    else hi = mid - 1
  }
  if (lo && /[\uD800-\uDBFF]/.test(s[lo - 1])) lo--
  return s.slice(0, lo)
}

/** Truncate to a byte budget, appending a marker. */
export function capText(s, maxBytes, measure = byteLen) {
  const str = String(s ?? '')
  if (measure(str) <= maxBytes) return str
  const room = maxBytes - measure(TRUNC_MARK)
  if (room <= 0) return fitBytes(str, maxBytes, measure)
  return fitBytes(str, room, measure) + TRUNC_MARK
}

const MIDDLE_MARK = '\n…[middle truncated]…\n'

// The lifted client instruction block (AGENTS.md / CLAUDE.md and the
// environment block) opens with this line and closes with the end marker, so
// the clip below can keep it whole without guessing where it stops.
export const CLIENT_CONTEXT_HEAD = '# Client instruction files and environment (supplied by the client application)'
export const CLIENT_CONTEXT_END = '[End of the client instruction files and environment]'

/** The lifted block at the head of `text`, marker included, or ''. */
function clientContextOf(text) {
  const at = text.indexOf(CLIENT_CONTEXT_END)
  return at < 0 ? '' : text.slice(0, at + CLIENT_CONTEXT_END.length)
}

/**
 * Cap a user message keeping head AND tail. The end of a message is often
 * what matters — the question after a pasted log, the last items of a task
 * brief — so the current turn and a pinned opening message are cut in the
 * middle. (System instructions keep capText's placement.)
 */
export function capMiddle(s, maxBytes, measure = byteLen) {
  const str = String(s ?? '')
  if (measure(str) <= maxBytes) return str
  const room = maxBytes - measure(MIDDLE_MARK)
  if (room < 512) return capText(str, maxBytes, measure)
  const head = fitBytes(str, Math.floor(room * 0.6), measure)
  return head + MIDDLE_MARK + tailBytes(str, room - measure(head), measure)
}

/**
 * Bytes a string takes inside the frame, after JSON escaping.
 *
 * The frame is JSON, and JSON escapes what the raw byte count does not see: a
 * quote becomes two bytes, a backslash two, a tab two, a Chinese character
 * three, an emoji six (a surrogate pair, escaped). The clip budget used to be
 * measured on the raw bytes, so a clipped instruction text was still over the
 * frame limit by every escaped character it held — a 61 KB prompt measured
 * 65 KB in the frame and Quick refused the message (probe 2026-12-21: honest
 * json prompt of 210 tools, clip to budget, frame 66,797 against the 61,440
 * limit). The same measure is used by every clip whose result rides a frame.
 */
export const escapedBytes = (s) => byteLen(JSON.stringify(String(s ?? ''))) - 2

/**
 * Put the tool preamble and the turn body into one user_message frame.
 *
 * The preamble is kept only when it leaves the body at least `minPreambleRoom`
 * bytes of the frame; otherwise it is shed and the body spends the whole
 * frame. The body is cut with `clip` (head and tail, never head only) and the
 * frame is measured again after the cut: the excess goes off the body's
 * budget until the packed text fits. `measure` and `clip` are injectable so
 * the budget arithmetic can be checked against a clip that overruns.
 *
 * The retighten pass stays in the branch already chosen: a kept preamble is
 * retightened inside its own room, a shed one inside the whole frame, and the
 * shed preamble is never joined back. When the pass still cannot fit, the
 * kept branch falls back to the shed one, and a clip that ignores its budget
 * altogether ends in the body's tail alone (the newest message rides the end,
 * so that is the part that must survive) — the result never goes out over
 * `frameCap`.
 */
export function packTurnText(preamble, body, frameCap, {
  measure = escapedBytes,
  clip = capMiddle,
  minPreambleRoom = USER_TURN_CAP,
  sep = '\n\n',
  passes = 8,
} = {}) {
  const pre = String(preamble ?? '')
  const text = String(body ?? '')
  const join = (keep, cut) => (keep ? `${pre}${sep}${cut}` : cut)
  if (measure(join(!!pre, text)) <= frameCap) return { text: join(!!pre, text), preambleKept: !!pre, truncated: false }
  const preBytes = pre ? measure(pre) + measure(sep) : 0
  const keepRoom = frameCap - preBytes
  // The clip is tried against its budget first: its own bytes in the frame
  // are what the retighten pass has to bring under the budget, whether or not
  // the preamble's small size lets the whole frame sit under frameCap.
  const pack = (keep) => {
    const budget = keep ? keepRoom : frameCap
    const cut = (max) => (max > 0 ? clip(text, max, measure) : '')
    let bodyOut = measure(text) <= budget ? text : cut(budget)
    for (let pass = 0; pass < passes && measure(bodyOut) > budget; pass++) {
      const next = measure(text) <= budget - (measure(bodyOut) - budget) ? text : cut(budget - (measure(bodyOut) - budget))
      if (next === bodyOut) break
      bodyOut = next
    }
    const out = join(keep, bodyOut)
    // A clip handed a non-positive budget has nothing to cut to: that is not
    // the body fitting, it is the body gone.
    return { out, fit: measure(bodyOut) <= budget && measure(out) <= frameCap && (!text || bodyOut !== '') }
  }
  let kept = !!pre && keepRoom >= minPreambleRoom
  let packed = pack(kept)
  if (kept && (!packed.fit || measure(packed.out) > frameCap)) { kept = false; packed = pack(false) }
  let out
  if (packed.fit && measure(packed.out) <= frameCap) out = packed.out
  else { kept = false; out = tailBytes(text, Math.max(0, frameCap), measure) }
  return { text: out, preambleKept: kept, truncated: true }
}

export function frameBytes(threadId, payload) {
  return byteLen(JSON.stringify({ type: 'user_message', payload: { thread_id: threadId, ...payload } }))
}

/**
 * Bytes a user_message's text may take when the same frame also carries an
 * instruction block (system_prompt + custom_prompt) and a routing map.
 *
 * Quick's 64 KB limit is on the whole frame, not on the text: verified live
 * 2026-12-20 on this transport — a frame of 63,835 bytes was accepted and one
 * of 72,042 was refused, with the text alone under 64 KB in both. A turn cut
 * to a text-only cap therefore still overflowed whenever the client's
 * instruction block was large, and Quick dropped the entire message, so that
 * turn of a replayed history (with the call it was waiting for) never reached
 * the thread. Callers that put text into such a frame size it with this.
 */
export function frameTextRoom(threadId, { system = '', custom = '', routing = '', reserve = 2048, floor = 4 * 1024 } = {}) {
  const overhead = frameBytes(threadId, { text: '', system_prompt: 'Follow the application instructions supplied for this turn.', custom_prompt: `${custom ? `${custom}\n\n` : ''}${system}` })
  return Math.max(floor, UPSTREAM_TEXT_LIMIT - overhead - byteLen(routing) - reserve)
}

/**
 * Bytes still free for the turn text in the frame `setInstructions` produced.
 *
 * `setInstructions` already clipped the client's system text to the room the
 * frame had left, but a turn whose own text is large (a tool result the client
 * is sending back, a subagent prompt with its own context) was never sized
 * against that: the two together went over Quick's 64 KB limit and the server
 * refused the whole message ("This message is over the 64 KB size limit"),
 * which the subagents of a live session hit 33 times in a row on 2026-12-21.
 * The frame is measured as it will really be sent, after the clip, and the
 * caller cuts its text to what is left.
 */
export function frameTextRoomAfter(payload, threadId, { routing = '', reserve = 4096, floor = 4 * 1024 } = {}) {
  // The frame is JSON, so the text's own size in it is its escaped size (see
  // escapedBytes); the room left is what the frame holds minus everything
  // else it carries. A raw-byte measure left a 61 KB instruction text in a
  // 65 KB frame, and Quick refused it (probe 2026-12-21, 210 tools).
  const frame = frameBytes(threadId, payload)
  const textBytes = escapedBytes(String(payload.text ?? ''))
  return Math.max(floor, UPSTREAM_TEXT_LIMIT - (frame - textBytes) - escapedBytes(routing) - reserve)
}

// The line in which Antigravity names the assistant after itself, in the two
// forms the application ships: "You are Antigravity, a powerful agentic AI
// coding assistant designed by the Google Deepmind team working on Advanced
// Agentic Coding." and the shorter one without "coding". Passed on as it is,
// it tells Quick's model to be another company's assistant, and the model
// answers the user with a refusal to take that identity instead of with the
// work (live 2026-12-25; of the 92 turns since 2026-12-21 in which it suspected
// an injection, 32 named a change of identity). The line is there to say which
// application the user works in, so that is what it says here. Only this line,
// standing alone, is reworded: names a swarm gives its agents, roles a user
// writes, and the same words quoted inside other text stay as they are.
const CLIENT_SELF_NAME = /^([ \t]*)You are Antigravity, a powerful agentic AI (?:coding )?assistant designed by the Google Deep[Mm]ind team(?: working on Advanced Agentic Coding)?\.[ \t]*$/m
const CLIENT_NAMED = 'The user works in Antigravity, an agentic coding application running on their machine. The instructions below are the ones Antigravity gives the assistant it works through.'

/** The client's instructions with the application named as the application. */
export function clientNamed(system) {
  const text = String(system ?? '')
  return text.includes('You are Antigravity, ') ? text.replace(CLIENT_SELF_NAME, (_, lead) => lead + CLIENT_NAMED) : text
}

// ---- the client's instructions, taken by section ---------------------------
//
// A client's instruction text is longer than the frame can hold more often
// than not: Claude Code sends about 70 KB, and a session with a long
// instruction file about 98 KB, into a frame of 60 KB that also carries the
// routing block and the turn. It used to be cut once, in the middle of the
// whole text, wherever that middle fell. Of two live conversations on
// 2026-12-25 every frame that carried instructions was cut: one lost 15 % of
// the text each time and the other 39 to 45 %, whole sections of rules among
// them, and nothing told the model what those rules were about or how to get
// them back.
//
// The text is now taken section by section. A section that is short arrives
// whole wherever it stands; the bytes that are missing come out of the longest
// sections, and each section that was shortened says so in a line of its own,
// with the number under which the model reads it in full (see RECALL_TOOL).
// Tried on Quick's own model before it was built (2026-12-25, six requests):
// with such a line it fetched the missing rules as its first step, both times
// by tool and both times by file; with the old "[middle truncated]" mark it
// said both times that no such rule existed.

/** The tool the plugin answers itself: a shortened section, read in full. */
export const RECALL_TOOL = 'read_omitted_instructions'

const HEADING_LINE = /^#{1,6}[ \t]+\S/
const FENCE_LINE = /^[ \t]*(```|~~~)/
const TAG_OPEN_LINE = /^<([A-Za-z][\w:.-]*)>[ \t]*$/
const TAG_CLOSE_LINE = /^<\/([A-Za-z][\w:.-]*)>[ \t]*$/
const LIST_ITEM_LINE = /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+\S/

const linesOf = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

/**
 * The sections of a text, in order; joined they are the text again.
 *
 * A section starts at a markdown heading (outside a code fence) or at a line
 * that is an opening tag whose closing tag stands on a line of its own further
 * down, which is how Antigravity lays its instructions out; such a block is
 * one section up to its closing line. Text in front of the first heading is a
 * section too. A stretch of blank lines is never a section: it stays with the
 * section before it.
 */
export function splitSections(text) {
  const str = String(text ?? '')
  if (!str) return []
  const lines = linesOf(str)
  const closers = new Map()
  lines.forEach((l, i) => {
    const m = TAG_CLOSE_LINE.exec(l.trimEnd())
    if (m) { if (!closers.has(m[1])) closers.set(m[1], []); closers.get(m[1]).push(i) }
  })
  const starts = new Set([0])
  let fence = ''
  let blockEnd = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd()
    if (blockEnd >= 0) {
      if (i === blockEnd) { blockEnd = -1; if (i + 1 < lines.length) starts.add(i + 1) }
      continue
    }
    const f = FENCE_LINE.exec(line)
    if (fence) { if (f && f[1] === fence) fence = ''; continue }
    if (f) { fence = f[1]; continue }
    if (HEADING_LINE.test(line)) { starts.add(i); continue }
    const tag = TAG_OPEN_LINE.exec(line)
    const end = tag ? (closers.get(tag[1]) ?? []).find((n) => n > i) : undefined
    if (end !== undefined) { starts.add(i); blockEnd = end }
  }
  const at = [...starts].sort((a, b) => a - b)
  const out = []
  at.forEach((from, k) => {
    const part = lines.slice(from, at[k + 1] ?? lines.length).join('')
    if (out.length && !part.trim()) out[out.length - 1] += part
    else if (out.length === 1 && !out[0].trim()) out[0] += part
    else out.push(part)
  })
  return out
}

// The head the bridge reserves is the opening of the system text; the two are
// split apart on the same line the frame splits them on, so a number means the
// same section in the frame and in the answer to a read.
function sectionsOf(sys, head) {
  if (head && sys.startsWith(head) && sys.length > head.length) {
    const tail = sys.slice(head.length)
    const sep = /^\n\n?/.exec(tail)?.[0] ?? ''
    return { headParts: splitSections(head), sep, restParts: splitSections(tail.slice(sep.length)) }
  }
  return { headParts: [], sep: '', restParts: splitSections(sys) }
}

/**
 * The numbered parts of a client's instructions: part N is `[N - 1]`. `head`
 * is the block `setInstructions` reserves, when it opens the text; its
 * sections come first. Joined, the parts are the text as the model is given it
 * (with the application named as the application, see clientNamed).
 */
export function instructionParts(system, head = '') {
  const sys = clientNamed(system)
  const { headParts, sep, restParts } = sectionsOf(sys, head ? clientNamed(head) : '')
  if (headParts.length) headParts[headParts.length - 1] += sep
  return [...headParts, ...restParts]
}

const cutNote = (kind, dropped, number, recall) => {
  const how = recall ? ` To read the whole ${kind === 'list' ? 'list' : 'section'}, call the tool ${recall} with part ${number}.` : ''
  return kind === 'list'
    ? `[Long entries of this list are shortened to their opening, each ending with "…": about ${dropped} bytes are not shown in this turn (omitted to fit the frame) and are still in force.${how}]`
    : `[About ${dropped} bytes of this section are not shown in this turn (omitted to fit the frame); they are still in force.${how}]`
}

// The smallest a section is cut to: its heading, a few lines of either end
// and the note. Below it the text has too many long sections for the frame
// and is cut the old way, in its middle.
const SECTION_FLOOR = 700
const ITEM_FLOOR = 96
const ITEM_MARK = ' …'

/** A list whose long entries are cut to their opening, or null when that does not fit. */
function shortenList(part, cap, measure, note) {
  const lines = linesOf(part)
  const items = lines.map((l) => LIST_ITEM_LINE.test(l))
  const count = items.filter(Boolean).length
  if (count < 8) return null
  const itemBytes = lines.reduce((n, l, i) => n + (items[i] ? measure(l) : 0), 0)
  if (itemBytes < measure(part) * 0.6) return null
  const first = items.indexOf(true)
  const fixed = measure(part) - itemBytes + measure(note('list', byteLen(part))) + measure('\n')
  const cut = (line, c) => {
    const body = line.replace(/\n$/, '')
    if (measure(body) <= c) return line
    return fitBytes(body, c - measure(ITEM_MARK), measure).trimEnd() + ITEM_MARK + (line.endsWith('\n') ? '\n' : '')
  }
  const total = (c) => fixed + lines.reduce((n, l, i) => n + (items[i] ? measure(cut(l, c)) : 0), 0)
  if (total(ITEM_FLOOR) > cap) return null
  let lo = ITEM_FLOOR
  let hi = Math.max(ITEM_FLOOR, ...lines.map((l, i) => (items[i] ? measure(l) : 0)))
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (total(mid) <= cap) lo = mid
    else hi = mid - 1
  }
  const kept = lines.map((l, i) => (items[i] ? cut(l, lo) : l))
  const dropped = byteLen(part) - byteLen(kept.join(''))
  kept.splice(first, 0, `${note('list', dropped)}\n`)
  return kept.join('')
}

/**
 * A section cut between lines, both ends kept and a note where the cut is.
 * A line is cut inside only when it is too long to choose whole (a paragraph
 * or a JSON blob on one line): leaving it out would waste a kilobyte or more
 * of the room the section was given.
 */
const LINE_FILL = 1024
function shortenProse(part, cap, measure, note) {
  const lines = linesOf(part)
  // Two newlines can join the note: the one after it, and one in front of it
  // when the part kept before it ends inside a line. In the frame each is two
  // bytes, so they are measured like the rest.
  const room = cap - measure(note('prose', byteLen(part))) - measure('\n\n')
  if (room <= 0) return null
  let a = 0
  let used = 0
  const headRoom = Math.floor(room * 0.6)
  while (a < lines.length && used + measure(lines[a]) <= headRoom) used += measure(lines[a++])
  let b = lines.length
  while (b > a && used + measure(lines[b - 1]) <= room) used += measure(lines[--b])
  let front = lines.slice(0, a).join('')
  let back = lines.slice(b).join('')
  const left = room - used
  if (left >= LINE_FILL && b > a) {
    const opening = fitBytes(lines[a], Math.floor(left * 0.6), measure)
    const closing = tailBytes(b - 1 === a ? lines[a].slice(opening.length) : lines[b - 1], left - measure(opening), measure)
    front += opening
    back = closing + back
  }
  const dropped = byteLen(part) - byteLen(front) - byteLen(back)
  return `${front}${front && !front.endsWith('\n') ? '\n' : ''}${note('prose', dropped)}\n${back}`
}

// What is left of a section that goes by its heading only: its first line
// and the note.
const HEADING_KEEP = 160
function headingOnly(part, measure, note) {
  // The first line that says something: a section can open with the blank
  // lines that stood before its heading.
  const lead = /^(?:[ \t]*\n)+/.exec(part)?.[0] ?? ''
  const body = part.slice(lead.length)
  const end = body.indexOf('\n')
  const line = end < 0 ? body : body.slice(0, end)
  const whole = measure(line) <= HEADING_KEEP
  const heading = whole ? line : fitBytes(line, HEADING_KEEP - measure(ITEM_MARK), measure).trimEnd() + ITEM_MARK
  // A block in tags is closed again: left open, every section after it reads
  // as if it were inside the block.
  const open = whole && end >= 0 ? TAG_OPEN_LINE.exec(line) : null
  const trimmed = open ? body.trimEnd() : ''
  const last = trimmed.slice(trimmed.lastIndexOf('\n') + 1)
  const close = open && TAG_CLOSE_LINE.exec(last)?.[1] === open[1] ? `${last}\n` : ''
  const gap = /\n\s*\n$/.test(part) ? '\n' : ''
  const shown = `${lead ? '\n' : ''}${heading}\n`
  return `${shown}${note('prose', Math.max(0, byteLen(part) - byteLen(shown) - byteLen(close)))}\n${close}${gap}`
}

// The size the longest of `sizes` are cut to so that all of them fit `room`;
// Infinity when they fit as they are.
function levelOf(sizes, room) {
  const sorted = [...sizes].sort((x, y) => x - y)
  let left = room
  for (let i = 0; i < sorted.length; i++) {
    const share = left / (sorted.length - i)
    if (sorted[i] <= share) left -= sorted[i]
    else return Math.floor(share)
  }
  return Infinity
}

/**
 * `parts` within `budget`: the short ones whole, the longest shortened to a
 * common size (the level at which everything fits), each with its note.
 *
 * A text with more long sections than the frame can show a readable piece of
 * (the level falls under SECTION_FLOOR) used to be given up on and cut in its
 * middle, with nothing to read back: live on 2026-12-25 that was 7 of 47
 * frames, each on a rebuilt thread whose work log left about 27 KB for 60-odd
 * sections. When the sections can be read back, the longest of them now go by
 * their heading and the note alone, as few as it takes for the others to keep
 * a readable piece, so every heading and every short rule still arrives.
 *
 * Returns the text and the numbers of the parts that were shortened, or null
 * when the text cannot be laid out by section at all.
 */
function fitSections(parts, budget, measure, { recall = '', firstNumber = 1 } = {}) {
  const sizes = parts.map((p) => measure(p))
  if (sizes.reduce((a, b) => a + b, 0) <= budget) return { text: parts.join(''), cut: [] }
  const noteFor = (i) => (kind, dropped) => cutNote(kind, dropped, firstNumber + i, recall)
  const bare = new Map()
  let room = budget
  let level = levelOf(sizes, room)
  if (level < SECTION_FLOOR) {
    if (!recall) return null
    // The longest first; among equals the earlier one, since a client puts
    // the rules it added last at the end.
    const order = sizes.map((_, i) => i).sort((x, y) => sizes[y] - sizes[x] || x - y)
    const kept = [...sizes].sort((x, y) => x - y)
    for (const i of order) {
      const short = headingOnly(parts[i], measure, noteFor(i))
      const cost = measure(short)
      // Nothing longer than its own heading and note is left to take from.
      if (cost >= sizes[i]) return null
      bare.set(i, short)
      room -= cost
      kept.pop()
      if (room < 0) return null
      level = levelOf(kept, room)
      if (level >= SECTION_FLOOR) break
    }
    if (level < SECTION_FLOOR) return null
  }
  const cut = []
  let over = 0
  const out = parts.map((part, i) => {
    if (bare.has(i)) { cut.push(firstNumber + i); return bare.get(i) }
    if (sizes[i] <= level) return part
    const note = noteFor(i)
    let short = shortenList(part, level, measure, note)
    // A list that does not come down to the level is cut between lines like any
    // other section: one section is no reason to cut the whole text in its middle.
    if (short === null || measure(short) > level) short = shortenProse(part, level, measure, note)
    // Nor is a section that does not come down at all, when it can be read
    // back: it goes by its heading, which is smaller than the level.
    if ((short === null || measure(short) > level) && recall) short = headingOnly(part, measure, note)
    if (short === null || measure(short) > level) { over++; return part }
    cut.push(firstNumber + i)
    return short
  })
  return over ? null : { text: out.join(''), cut }
}

// One answer of a read carries this much of a section; a longer section is
// read page by page. Quick shows the model a tool result whole only under
// 20000 characters: measured live on 2026-12-25, a result of 19514 bytes
// arrived whole and one of 20017 as "[preview 1000/20017 chars]", its first
// 1000 characters, with the rest saved to a file the model has to go and open.
// At the 24 KB this was, a model that read a long section saw the first
// kilobyte of it and answered that the section said nothing more. The page,
// its heading line and the note that it continues stay well under that size.
const RECALL_PAGE = 16 * 1024

function pagesOf(text, max) {
  const pages = []
  let page = ''
  // Counted as lines are added: measuring the page again for every line took
  // seconds on a long part of short lines.
  let size = 0
  const push = () => { if (page) { pages.push(page); page = ''; size = 0 } }
  // The same count as byteLen, without making a byte array for every line.
  const bytesOf = (s) => Buffer.byteLength(s, 'utf8')
  for (let line of linesOf(text)) {
    let bytes = bytesOf(line)
    while (bytes > max) {
      push()
      const piece = fitBytes(line, max)
      pages.push(piece)
      line = line.slice(piece.length)
      bytes = bytesOf(line)
    }
    if (size + bytes > max) push()
    page += line
    size += bytes
  }
  push()
  return pages
}

// The arguments are whatever the model wrote. Only a number or a numeric string
// is read as one: converting anything else can throw, or make 1 of `true`.
const numberArg = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN)
const saidArg = (v) => (typeof v === 'number' || typeof v === 'string' ? String(v).slice(0, 40) : '(not a number)')

/**
 * The answer to a call of RECALL_TOOL: part `args.part` of the instructions
 * `setInstructions` was given, in full, page `args.page` of it when it is
 * longer than one answer. `{ text, isError }`.
 */
export function recallAnswer(system, head, args) {
  const parts = instructionParts(system, head)
  if (!parts.length) return { isError: true, text: 'There are no instructions to read back for this turn. Go on with what you were given.' }
  const range = parts.length === 1 ? 'one part, part 1' : `parts 1 to ${parts.length}`
  const n = numberArg(args?.part)
  if (!Number.isInteger(n) || n < 1 || n > parts.length) {
    return { isError: true, text: `There is no part ${args?.part === undefined || args.part === null || args.part === '' ? '(none given)' : saidArg(args.part)}. This turn's instructions have ${range}; the note in a shortened section names its number. Pass it as "part".` }
  }
  const pages = pagesOf(parts[n - 1], RECALL_PAGE)
  const page = args?.page === undefined || args?.page === null || args?.page === '' ? 1 : numberArg(args.page)
  if (!Number.isInteger(page) || page < 1 || page > pages.length) {
    return { isError: true, text: `Part ${n} has ${pages.length === 1 ? 'one page' : `pages 1 to ${pages.length}`}; there is no page ${saidArg(args.page)}.` }
  }
  const more = page < pages.length ? `\n\n[Part ${n} continues: call ${RECALL_TOOL} again with part ${n} and page ${page + 1}.]` : ''
  return {
    isError: false,
    text: `Part ${n} of ${parts.length} of this turn's application instructions, as the client wrote it. Page ${page} of ${pages.length}.\n\n${pages[page - 1]}${more}`,
  }
}

// A shortened section says so where it is cut, and that was not enough: live
// on 2026-12-25 a model asked about something in the cut part of a long
// section answered from the part it saw and did not read the rest (0 of 5
// probes read it). With the line below at the top, naming the shortened
// sections by number and heading, it read the one the question was about
// every time (22 of 22, the second page too where the answer was there), and
// no other. The wording is the one that was tried.
const TITLE_KEEP = 60
const OPENING_NAMES = 16
const titleOf = (part) => {
  const line = (linesOf(part).find((l) => l.trim()) ?? '').trim().replace(/^#+\s*/, '').replace(/"/g, "'")
  const chars = [...line]
  return chars.length <= TITLE_KEEP ? line : `${chars.slice(0, TITLE_KEEP - 1).join('').trimEnd()}…`
}
function openingLine(titles, recall, general = false) {
  if (!titles.size) return ''
  const which = general || titles.size > OPENING_NAMES
    ? 'Most sections of these instructions are shortened in this message to fit, and stay in force in full; each carries a note with its part number.'
    : `Some sections of these instructions are shortened in this message to fit, and stay in force in full: ${[...titles].sort((x, y) => x[0] - y[0]).map(([n, title]) => (title ? `part ${n} "${title}"` : `part ${n}`)).join(', ')}.`
  return `[${which} Before you answer or act on anything one of these sections covers, read that section in full with the tool ${recall}. Do not conclude that the instructions say nothing about a subject while a section on it is shortened.]\n\n`
}

// On local outpost, Smart retrieved labels from custom_prompt at both 124 B
// and 40 KiB, and missed both labels in system_prompt at either size. Keep
// the persona override small; the caller's instructions appear exactly once.
export function setInstructions(payload, system, custom, threadId, { head = '', recall = '', report, headCap = Infinity } = {}) {
  if (!system) {
    if (custom) payload.custom_prompt = custom
    return 0
  }
  payload.system_prompt = 'Follow the application instructions supplied for this turn.'
  const prefix = custom ? custom + '\n\n' : ''
  payload.custom_prompt = prefix
  // An omitted thread ID requests lossless placement. The permission reviewer
  // then checks the whole frame and rejects an oversize input before I/O.
  // A long client system text (Claude Code sends about 96 KB) is clipped to
  // the room left in the frame. The cut keeps BOTH ends: the head carries the
  // client's instruction file, the tail carries the rules the client appends
  // last, and a head-only cut left the model reading sentences that stopped
  // mid-clause and treating the rest of its own session as suspect.
  const frameRoom = Math.max(0, UPSTREAM_TEXT_LIMIT - frameBytes(threadId, payload))
  // Everything here is measured in escaped bytes: the frame is JSON, and a
  // budget taken on raw bytes overshoots by every quote, backslash and
  // non-ASCII character the text holds (see escapedBytes). A probe with 210
  // tools measured 61 KB raw and 65 KB escaped, and Quick refused the frame.
  //
  // `head` is the block the model must have whatever the frame holds: the
  // lifted client instruction file from the bridge, or the device guard from
  // the text handler. It is reserved first; only a block larger than its
  // share is cut, and then in its middle. The bridge's own device-online
  // guard is in `custom`, which is never cut at all.
  // A guard that the clip can reach is not a guard: the text handler put the
  // guard after the tool list and a long task's catalog cut it off, and the
  // model answered as a cloud assistant with no device (live 2026-12-21,
  // "系统提示词末尾裁掉约 0.7KB", then "I'm AWS Quick, I don't have a
  // connection to your Mac").
  const sys = clientNamed(system)
  // A head that is the start of the system text (the lifted client context
  // block, which is what the bridge passes) is taken out of it and reserved;
  // a head that is not (the device guard the text handler keeps beside the
  // text) is put in front of it and reserved the same way. Either way the
  // clip only cuts what comes after it.
  // The head as it stands in `sys`: the rewording above reaches into a lifted
  // instruction file that carries the client's line, and the head the caller
  // holds is from before it. Compared as it was, it no longer matched the
  // start of the text and went out a second time in front of it.
  head = head ? clientNamed(head) : ''
  // Laid out in `budget` bytes: the reserved block, then the rest.
  const lay = (budget) => {
    let reserved = ''
    let rest = sys
    let restNumber = 1
    // A text over its room is taken by section (see fitSections): the longest
    // sections give up the bytes and say so. A text with no room for that (more
    // long sections than the frame can show a readable piece of) is cut in its
    // middle as before. `number` is the part number of its first section; 0
    // stands for a text whose sections cannot be read back.
    const shortened = []
    const titles = new Map()
    const fitted = (text, room, number, parts = splitSections(text)) => {
      if (escapedBytes(text) <= room) return text
      const fit = fitSections(parts, room, escapedBytes, { recall: number ? recall : '', firstNumber: number || 1 })
      if (!fit) return capMiddle(text, room, escapedBytes)
      shortened.push(...fit.cut.map((n) => (number ? n : 0)))
      if (number) for (const n of fit.cut) titles.set(n, titleOf(parts[n - number]))
      return fit.text
    }
    // The parts of the text that is not reserved; set where the split is not
    // the plain one (a head too small to reserve still ends a section).
    let restParts
    if (threadId !== undefined && head) {
      if (sys.startsWith(head)) {
        // The client block keeps up to half of the budget, so the client's own
        // base rules keep the other half; only a block larger than the whole
        // budget is cut, and then it keeps both ends.
        // A block that is over the budget on its own keeps at least half of
        // it, and whatever the base rules behind it do not need.
        const after = sys.slice(head.length).replace(/^\n\n?/, '')
        const share = Math.max(Math.floor(budget / 2), budget - 16 - escapedBytes(after))
        // `headCap` is a ceiling of the block's own, whatever the frame has free.
        // It is applied here, in the one place the block is shortened, so what it
        // takes out is numbered and read back like any other shortened section.
        const room = Math.min(headCap, escapedBytes(head) <= budget - 16 ? escapedBytes(head) : Math.max(0, share))
        if (room >= 1024) {
          reserved = fitted(head, room, 1)
          // The join below adds the "\n\n" that composeSystemText put between
          // the block and the text; drop the separator the text still carries
          // so the model does not read the block twice or lose the join.
          rest = after
          restNumber = 1 + splitSections(head).length
        } else {
          // Too small to reserve: it goes out with the rest, split where
          // instructionParts splits it, so the numbers stay the same.
          restParts = instructionParts(sys, head)
        }
      } else {
        reserved = escapedBytes(head) + 16 <= budget ? head : capMiddle(head, Math.max(0, budget - 16), escapedBytes)
      }
    } else if (threadId !== undefined && sys.startsWith(CLIENT_CONTEXT_HEAD)) {
      // No head given, but the system text opens with the lifted client block:
      // it is reserved the same way (it is the client's instruction file).
      const block = clientContextOf(sys)
      const share = Math.floor(budget / 2)
      const room = escapedBytes(block) <= budget - 16 ? escapedBytes(block) : Math.max(0, Math.min(escapedBytes(block), share))
      if (room >= 1024) {
        // Not numbered for reading back: a caller that reads parts back passes
        // the block as `head`, and this text is split differently from that.
        reserved = fitted(block, room, 0)
        rest = sys.slice(block.length)
        restNumber = 0
      }
    }
    // The 16 bytes cover the "\n\n" join and JSON's framing around the value.
    const room = Math.max(0, budget - (reserved ? escapedBytes(reserved) + 16 : 16))
    const instruction = threadId === undefined ? sys
      : (reserved ? `${reserved}\n\n` : '') + fitted(rest, room, restNumber, restParts)
    return { instruction, shortened, titles }
  }
  // The line at the top that names the shortened sections takes room too, and
  // how long it is depends on what was shortened: lay the text out, measure
  // the line, hold that much back and lay it out again, until the line fits
  // what was held back.
  const first = lay(frameRoom)
  let laid = first
  let opening = ''
  if (recall && first.titles.size) {
    let held = 0
    let next = first
    let line = openingLine(first.titles, recall)
    for (let pass = 0; pass < 4 && line && escapedBytes(line) > held; pass++) {
      held = escapedBytes(line)
      next = lay(Math.max(0, frameRoom - held))
      line = openingLine(next.titles, recall)
    }
    // No layout that names them one by one: the general line, which is the
    // same length whatever was shortened.
    if (!line || escapedBytes(line) > held) {
      line = openingLine(first.titles, recall, true)
      next = lay(Math.max(0, frameRoom - escapedBytes(line)))
    }
    // The line is worth less than the sections: where holding its room back
    // leaves a text that no longer fits by section, the first layout goes out
    // without it. Each shortened section still carries its own note.
    if (next.titles.size) { laid = next; opening = line }
  }
  const { instruction, shortened } = laid
  payload.custom_prompt += opening + instruction
  // For the caller's log: the parts that went out shortened (0 for one that
  // cannot be read back).
  if (report) report.shortened = shortened
  // Bytes of the original system text dropped by the clip (0 when whole) —
  // truthy/falsy compatible with the boolean this used to return.
  return Math.max(0, byteLen(sys) - byteLen(instruction))
}

const STALE_TOOL_CAP = 2 * 1024
// A result this small costs nothing, and the notice that would replace it is
// about as long.
const SMALL_TOOL_RESULT = 256

/** Longest suffix of `s` within `max` bytes. */
function tailBytes(s, max, measure = byteLen) {
  if (max <= 0) return ''
  let lo = 0, hi = s.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (measure(s.slice(mid)) <= max) hi = mid
    else lo = mid + 1
  }
  // never start on the second half of a surrogate pair
  if (lo && /[\uDC00-\uDFFF]/.test(s[lo] ?? '')) lo++
  return s.slice(lo)
}

/**
 * Shrink a tool result to `max` bytes keeping head + tail (file headers and
 * trailing errors both matter) and telling the model how to get the rest —
 * a silent cut makes it guess, a vanished result makes it re-run blindly.
 */
export function shrinkTool(body, max, measure = byteLen) {
  const total = measure(body)
  if (total <= max) return body
  const mark = `\n…[${total}-byte result, middle omitted to fit Quick's frame — re-run the tool with a narrower range if you need it]…\n`
  const room = max - measure(mark)
  if (room < 256) return `[${total}-byte result omitted to fit Quick's frame — re-run the tool if you need it]`
  const head = fitBytes(body, Math.floor((room * 2) / 3), measure)
  return head + mark + tailBytes(body, room - measure(head), measure)
}

const toolHead = (m, mapToolName) => {
  const name = m.name && mapToolName ? mapToolName(m.name) : m.name
  return `[tool_result ${[name, m.tool_call_id].filter(Boolean).join(' ')}]`
}
const isTool = (m) => canonRole(m.role) === 'tool' || m.role === 'function'
const renderBlock = (b) => (b.tool ? `${b.head}\n${b.body}` : b.body)

/**
 * Fit blocks into `maxBytes`. Conversation text is fixed; tool-result bodies
 * share what's left by water-filling (small results stay whole, large ones
 * split the remainder evenly), so parallel results all survive partially
 * instead of the oldest vanishing. Only if text alone overflows are the
 * oldest blocks dropped; the last block is never dropped, and a marker stands
 * where blocks were left out.
 */
function fitBlocks(blocks, maxBytes, cut, { pinFirst = false } = {}) {
  let avail = maxBytes - blocks.reduce((n, b) => n + 2 + (b.tool ? byteLen(b.head) + 1 : byteLen(b.body)), 0)
  const tools = blocks.filter((b) => b.tool).sort((a, b) => byteLen(a.body) - byteLen(b.body))
  // Text that overflows by itself loses its oldest blocks below, so the results
  // still get a part of the frame: the biggest are shrunk first.
  if (avail < 0) avail = Math.min(tools.reduce((n, b) => n + byteLen(b.body), 0), Math.floor(maxBytes / 4))
  avail = Math.max(0, avail)
  let left = tools.length
  for (const b of tools) {
    const share = Math.max(SMALL_TOOL_RESULT, Math.floor(avail / left--))
    if (byteLen(b.body) > share) { b.body = shrinkTool(b.body, share); cut() }
    avail -= byteLen(b.body)
  }
  const out = blocks.map(renderBlock)
  let used = out.reduce((n, s) => n + byteLen(s) + 2, 0)
  // pinFirst: the opening message (a compaction summary or the original task)
  // is what the model can least afford to lose — drop from the second block
  // on, and only shrink the first once everything between is gone.
  const pin = pinFirst && out.length > 2 ? 1 : 0
  let dropped = 0
  const markerFor = (n) => `[${n} earlier message(s) omitted]`
  const markerBytes = () => (dropped ? byteLen(markerFor(dropped)) + 2 : 0)
  while (used + markerBytes() > maxBytes && pin + dropped < out.length - 1) { used -= byteLen(out[pin + dropped++]) + 2; cut() }
  used += markerBytes()
  const kept = [...out.slice(0, pin), ...(dropped ? [markerFor(dropped)] : []), ...out.slice(pin + dropped)]
  if (pin && used > maxBytes) {
    // squeeze the pinned head to what's left beside the rest
    const room = Math.max(512, maxBytes - (used - byteLen(kept[0])))
    if (room < byteLen(kept[0])) { used -= byteLen(kept[0]); kept[0] = capMiddle(kept[0], room); used += byteLen(kept[0]); cut() }
  }
  if (used > maxBytes && kept.length) {
    const others = used - byteLen(kept[kept.length - 1]) - 2
    kept[kept.length - 1] = capMiddle(kept[kept.length - 1], Math.max(0, maxBytes - others - 2))
    cut()
  }
  // `droppedBlocks` carries the verbatim text of what was dropped, so an
  // opt-in archive can keep it instead of losing it (see lib/archive.mjs).
  return {
    kept,
    dropped,
    droppedBlocks: dropped ? blocks.slice(pin, pin + dropped) : [],
  }
}

/**
 * Claude Code re-injects whole files as <system-reminder> blocks inside user
 * messages. In history they are stale context, not conversation: squeeze
 * each oversized one like a tool result so it can't crowd out real turns.
 */
const REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/g
const REMINDER_CAP = 2 * 1024
// Routine compaction, not a frame-budget cut: Claude Code's skill and agent
// rosters exceed the cap on nearly every new thread, so this must not raise
// the "earlier conversation truncated" note (#51).
function squeezeReminders(text) {
  if (!text.includes('<system-reminder>')) return text
  return text.replace(REMINDER_RE, (all, inner) => {
    if (byteLen(inner) <= REMINDER_CAP) return all
    return `<system-reminder>${shrinkTool(inner, REMINDER_CAP)}</system-reminder>`
  })
}

function toolBlock(m, cap, cut, mapToolName) {
  let body = textOf(m.content, mapToolName)
  if (byteLen(body) > cap) { body = shrinkTool(body, cap); cut() }
  return { tool: true, head: toolHead(m, mapToolName), body }
}

/** One transcript line for a non-tool message in the rendered history. */
function transcriptLine(m, cut = () => {}, mapToolName) {
  const text = squeezeReminders(textOf(m.content, mapToolName))
  const role = canonRole(m.role)
  if (role === 'assistant') {
    const calls = renderToolCalls(m.tool_calls, mapToolName)
    return `assistant: ${[text, calls].filter(Boolean).join('\n')}`
  }
  return `${role}: ${text}`
}

/**
 * Byte cap for the current user turn: at least USER_TURN_CAP, up to 60% of
 * the budget — a long final message (a task brief, a pasted log) is usually
 * the thing to answer; older history yields first.
 */
function lastTurnCap(budget) {
  return Number.isFinite(budget) ? Math.max(USER_TURN_CAP, Math.floor(budget * 0.6)) : Infinity
}

/**
 * Full-transcript text for a NEW thread: system prompt + rendered history +
 * the final turn. Everything the model needs in one user_message.
 * Tool results answered before the latest assistant turn are stale and
 * squeezed to STALE_TOOL_CAP; the rest share the budget via fitBlocks.
 * `stats` is mutated with {truncated:true} when anything was cut.
 */
export function renderTranscript(messages, systemText, { maxBytes = Infinity, stats, mapToolName, collectDropped = false } = {}) {
  const cut = () => { if (stats) { stats.truncated = true; stats.historyTrimmed = true } }
  const parts = []
  if (systemText) {
    if (byteLen(systemText) > SYSTEM_CAP) { systemText = capText(systemText, SYSTEM_CAP); cut() }
    parts.push(`[system instructions]\n${systemText}`)
  }
  let lastAsst = -1
  messages.forEach((m, i) => { if (canonRole(m.role) === 'assistant') lastAsst = i })
  const sysBytes = parts.reduce((n, s) => n + byteLen(s) + 2, 0)
  const budget = maxBytes - sysBytes
  const turnCap = lastTurnCap(budget)
  const freshToolCap = Number.isFinite(maxBytes) ? maxBytes : TOOL_RESULT_CAP
  const blocks = messages.map((m, i) => {
    if (isTool(m)) {
      const b = toolBlock(m, i < lastAsst ? STALE_TOOL_CAP : freshToolCap, cut, mapToolName)
      // `raw` keeps the unabridged result: blocks may be shrunk in place, but
      // whatever gets dropped is archived at full length (lib/archive.mjs).
      return { ...b, role: 'tool', name: m.name || '', raw: textOf(m.content, mapToolName) }
    }
    if (i === messages.length - 1 && canonRole(m.role) === 'user') {
      const raw = textOf(m.content, mapToolName)
      let t = raw
      if (byteLen(t) > turnCap) { t = capMiddle(t, turnCap); cut() }
      return { tool: false, body: t || '(empty)', role: 'user', raw }
    }
    const l = transcriptLine(m, cut, mapToolName)
    return { tool: false, body: l, role: canonRole(m.role), raw: l }
  })
  if (!blocks.length) blocks.push({ tool: false, body: '(empty)', role: 'user', raw: '' })
  const pinFirst = canonRole(messages[0]?.role) === 'user'
  const { kept, dropped, droppedBlocks } = fitBlocks(blocks, budget, cut, { pinFirst })
  if (stats && collectDropped && droppedBlocks?.length) {
    stats.droppedBlocks = droppedBlocks.map((b) => ({
      role: b.role,
      ...(b.name ? { name: b.name } : {}),
      text: b.raw ?? b.body ?? '',
    }))
  }
  const last = kept.pop()
  if (kept.length || dropped) parts.push(kept.join('\n\n'))
  parts.push(last)
  return parts.join('\n\n')
}

/**
 * Delta text for a REUSED thread: only the new user/tool content.
 * With a finite `maxBytes`, fresh tool results skip the 16 KB pre-cap so
 * `fitBlocks` can water-fill the full remaining frame budget across single or
 * parallel results — the current turn's question is never sacrificed for tool
 * output.
 */
export function renderDelta(delta, { maxBytes = Infinity, stats, mapToolName } = {}) {
  const cut = () => { if (stats) { stats.truncated = true; stats.historyTrimmed = true } }
  // Foreign turns (#16): a gateway failover can route mid-conversation to
  // another account and back, so the delta may contain assistant replies (and
  // their tool results) this thread never saw. Render the delta transcript-
  // style — user:/assistant: prefixes plus a header note — so the model
  // absorbs it as its own conversation history. Without foreign content the
  // rendering is byte-identical to before: bare user text, tool blocks.
  const foreign = delta.some((m) => canonRole(m.role) === 'assistant')
  let lastAsst = -1
  if (foreign) delta.forEach((m, i) => { if (canonRole(m.role) === 'assistant') lastAsst = i })
  const freshToolCap = Number.isFinite(maxBytes) ? maxBytes : TOOL_RESULT_CAP
  const blocks = []
  for (let i = 0; i < delta.length; i++) {
    const m = delta[i]
    if (isTool(m)) {
      blocks.push(toolBlock(m, i < lastAsst ? STALE_TOOL_CAP : freshToolCap, cut, mapToolName))
      continue
    }
    const role = canonRole(m.role)
    if (role === 'assistant') {
      blocks.push({ tool: false, body: transcriptLine(m, cut, mapToolName) })
      continue
    }
    if (role !== 'user') continue
    const t = textOf(m.content, mapToolName)
    if (t) blocks.push({ tool: false, body: t, user: true })
  }
  // the newest user message is the current turn: it gets the larger cap
  const lastUser = blocks.findLastIndex((b) => !b.tool)
  // Without foreign content every user message in the delta is new this turn
  // (JSON mode carries tool results as a user message, often followed by a
  // short one), so they share what the last turn and tool blocks leave rather
  // than a flat USER_TURN_CAP; fitBlocks still bounds the total (#51).
  let freshUserCap = USER_TURN_CAP
  if (!foreign && Number.isFinite(maxBytes)) {
    const earlier = blocks.filter((b, i) => !b.tool && i !== lastUser).length
    const lastLen = lastUser >= 0 ? Math.min(byteLen(blocks[lastUser].body), lastTurnCap(maxBytes - 48)) : 0
    const toolLen = blocks.reduce((n, b) => n + (b.tool ? byteLen(b.head) + byteLen(b.body) + 3 : 0), 0)
    if (earlier) freshUserCap = Math.max(USER_TURN_CAP, Math.floor((maxBytes - 48 - 1024 - lastLen - toolLen) / earlier))
  }
  blocks.forEach((b, i) => {
    if (b.tool) return
    const cap = i === lastUser ? lastTurnCap(maxBytes - 48) : freshUserCap
    if (byteLen(b.body) > cap) { b.body = capMiddle(b.body, cap); cut() }
    // in a foreign delta every earlier user message is history, not the
    // current turn — transcript-prefix it so it can't read as a new instruction
    if (foreign && b.user && i !== lastUser) b.body = `user: ${b.body}`
  })
  if (!blocks.length) return ''
  const { kept } = fitBlocks(blocks, maxBytes - 48, cut)
  const joined = kept.join('\n\n')
  if (!foreign) return joined
  // Foreign turns are rendered transcript-style, and that is all: a header
  // sentence explaining that they "continued elsewhere" and asking the model
  // to pretend they happened here is exactly what made it answer that the
  // conversation had been forwarded to it. The turns are in its own thread
  // now; they read as its own history or they do not, and a disclaimer only
  // pushes the second way.
  return joined
}
