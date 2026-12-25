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
const USER_TURN_CAP = 20 * 1024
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

// On local outpost, Smart retrieved labels from custom_prompt at both 124 B
// and 40 KiB, and missed both labels in system_prompt at either size. Keep
// the persona override small; the caller's instructions appear exactly once.
export function setInstructions(payload, system, custom, threadId, { head = '' } = {}) {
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
  const budget = Math.max(0, UPSTREAM_TEXT_LIMIT - frameBytes(threadId, payload))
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
  let reserved = ''
  let rest = sys
  // The head as it stands in `sys`: the rewording above reaches into a lifted
  // instruction file that carries the client's line, and the head the caller
  // holds is from before it. Compared as it was, it no longer matched the
  // start of the text and went out a second time in front of it.
  head = head ? clientNamed(head) : ''
  if (threadId !== undefined && head) {
    if (sys.startsWith(head)) {
      // The client block keeps up to half of the budget, so the client's own
      // base rules keep the other half; only a block larger than the whole
      // budget is cut, and then it keeps both ends.
      const share = Math.floor(budget / 2)
      const room = escapedBytes(head) <= budget - 16 ? escapedBytes(head) : Math.max(0, share)
      if (room >= 1024) {
        reserved = capMiddle(head, room, escapedBytes)
        // The join below adds the "\n\n" that composeSystemText put between
        // the block and the text; drop the separator the text still carries
        // so the model does not read the block twice or lose the join.
        rest = sys.slice(head.length).replace(/^\n\n?/, '')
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
      reserved = capMiddle(block, room, escapedBytes)
      rest = sys.slice(block.length)
    }
  }
  // The 16 bytes cover the "\n\n" join and JSON's framing around the value.
  const room = Math.max(0, budget - (reserved ? escapedBytes(reserved) + 16 : 16))
  const instruction = threadId === undefined ? sys
    : (reserved ? `${reserved}\n\n` : '') + capMiddle(rest, room, escapedBytes)
  payload.custom_prompt += instruction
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
function shrinkTool(body, max) {
  const total = byteLen(body)
  if (total <= max) return body
  const mark = `\n…[${total}-byte result, middle omitted to fit Quick's frame — re-run the tool with a narrower range if you need it]…\n`
  const room = max - byteLen(mark)
  if (room < 256) return `[${total}-byte result omitted to fit Quick's frame — re-run the tool if you need it]`
  const head = fitBytes(body, Math.floor((room * 2) / 3))
  return head + mark + tailBytes(body, room - byteLen(head))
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
