// Messages Antigravity writes itself.
//
// Antigravity delivers a sub-agent's task, messages between agents and the
// results of background commands as user messages in a wrapper that says they
// are "not actually sent by the user". A sub-agent therefore opens with a hook
// line, a board notice and its task, none of them the user's by their own
// words. Live 2026-12-24 the model took such openings for an injected role,
// said it was no Antigravity agent, and asked instead of working. The task is
// sent as the request it is, notices ahead of it as client context, and later
// messages in plain words. What precedes the first reply decides the opening,
// so each later request of the conversation opens the same way.
import { canonRole } from './translate.mjs'

const WRAPPER = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.'
const OPEN = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\n\s*<SYSTEM_MESSAGE>\r?\n/
const CLOSE = '</SYSTEM_MESSAGE>'
const NEXT = /<\/SYSTEM_MESSAGE>\s*(?=The following is a <SYSTEM_MESSAGE> not actually sent by the user\.|<USER_REQUEST>\r?\n)/g
const HEADER = /^\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=/
// The assignment names its reader twice, in this line and as the first word of
// the task. "@name" in front of a request reads as mail for somebody else.
const ASSIGNMENT = /^You have just started\. Your assignment(?: \(([^\n]{0,300})\))?:[ \t\r]*\n\s*/
// The one request nobody typed: a line the Concord hook puts there.
const HOOK_REQUEST = /^<USER_REQUEST>\r?\nConcord: this session [^\n]*\r?\n<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[^<]*<\/ADDITIONAL_METADATA>)?/
const REQUEST = /^<USER_REQUEST>\r?\n/
// Antigravity describes a swarm at the very end of its system text. Without a
// word on where that comes from, 5 of 14 openings (live 2026-12-24) still
// called the swarm invented, in front of tools that reach it.
const SWARM = /^<swarm_worker>\r?\nYou are /m
// Said once: a request the native path hands on is converted again.
const swarms = (text) => SWARM.test(text) && !text.includes(SWARM_NOTE)
const SWARM_NOTE = 'The user runs this work in Antigravity with several agents at once, and each agent has its own conversation. The instructions below are the ones Antigravity gave this conversation. Its team tools (read_board, post_message, swarm_wait) are among the device tools of this session and reach the other agents, so a report to another agent is sent with post_message.\n\n'

const isText = (p) => typeof p === 'string' || ['text', 'input_text', 'output_text'].includes(p?.type)
const textIn = (p) => (typeof p === 'string' ? p : String(p.text ?? ''))
const isUser = (m) => !!m && typeof m === 'object' && m.role !== 'tool' && m.role !== 'function' && canonRole(m.role) === 'user'
const reminder = (text) => `<system-reminder>\n${text}\n</system-reminder>`

/** The pieces a text is made of, or null when Antigravity wrote none of them. */
function piecesOf(text) {
  if (!text.includes(WRAPPER) && !text.includes('<USER_REQUEST>')) return null
  const pieces = []
  let ours = false
  let rest = text.trim()
  while (rest) {
    const open = OPEN.exec(rest)
    if (open) {
      NEXT.lastIndex = open[0].length
      const next = NEXT.exec(rest)
      // A message may quote the closing tag: it ends at the last one.
      const end = next ? next.index : rest.lastIndexOf(CLOSE)
      if (end >= open[0].length) {
        const body = rest.slice(open[0].length, end).trim()
        const head = HEADER.exec(body)
        const from = head?.[1] ?? 'system'
        const said = head ? body.slice(head[0].length).trim() : body
        const kind = from === 'system' ? 'notice' : from.includes('/task-') ? 'result' : 'mail'
        pieces.push({ kind, from, text: said })
        ours = true
        rest = rest.slice(end + CLOSE.length).trim()
        continue
      }
    }
    const hook = HOOK_REQUEST.exec(rest)
    if (hook) {
      pieces.push({ kind: 'notice', from: 'hook', text: /^<USER_REQUEST>\r?\n([^\n]*)/.exec(rest)[1].trim() })
      ours = true
      rest = rest.slice(hook[0].length).trim()
      continue
    }
    // The user's own words stay as they came, up to the next wrapped message.
    // Antigravity frames each request it passes on. Words outside a frame mean
    // the wrapped text around them was pasted, and so does one inside a frame.
    if (!REQUEST.test(rest)) return null
    const close = rest.indexOf('</USER_REQUEST>')
    const at = close < 0 ? -1 : rest.indexOf(`\n${WRAPPER}`, close)
    pieces.push({ kind: 'user', text: at < 0 ? rest : rest.slice(0, at).trim() })
    rest = at < 0 ? '' : rest.slice(at).trim()
  }
  return ours ? pieces : null
}

/** The system text of a swarm's agent with the note in front of it; `m` itself for any other message. */
function explained(m) {
  if (!m || typeof m !== 'object' || canonRole(m.role) !== 'system') return m
  if (typeof m.content === 'string') return swarms(m.content) ? { ...m, content: SWARM_NOTE + m.content } : m
  if (!Array.isArray(m.content)) return m
  const at = m.content.findIndex((p) => isText(p) && swarms(textIn(p)))
  if (at < 0) return m
  return { ...m, content: m.content.map((p, i) => (i !== at ? p : typeof p === 'string' ? SWARM_NOTE + p : { ...p, text: SWARM_NOTE + textIn(p) })) }
}

/** The task of an assignment, without the line and the name that address it. */
function assignment(text) {
  const head = ASSIGNMENT.exec(text)
  if (!head) return text
  const task = text.slice(head[0].length)
  const name = / for (@[^\s)]+)/.exec(head[1] ?? '')?.[1]
  if (!name || !task.startsWith(name)) return task
  const bare = task.slice(name.length)
  return /^[\s,:，：]/.test(bare) ? bare.replace(/^[\s,:，：]+/, '') : task
}

/** The conversation with Antigravity's own messages in plain words; `sent` itself when it holds none. */
export function plainAntigravity(given) {
  if (!Array.isArray(given)) return given
  const lead = given.map(explained)
  const sent = lead.some((m, i) => m !== given[i]) ? lead : given
  const split = new Map()
  let first = -1
  sent.forEach((m, i) => {
    if (first < 0 && m && (m.role === 'assistant' || m.role === 'tool')) first = i
    if (!isUser(m)) return
    const parts = (Array.isArray(m.content) ? m.content : [m.content ?? ''])
      .map((p) => ({ part: p, pieces: isText(p) ? piecesOf(textIn(p)) : null }))
    if (parts.some((p) => p.pieces)) split.set(i, parts)
  })
  if (!split.size) return sent
  if (first < 0) first = sent.length
  // Notices leave the opening only when something is left to ask.
  const asks = sent.slice(0, first).some((m, i) => isUser(m) && (split.get(i)
    ? split.get(i).some(({ part, pieces }) => (pieces ? pieces.some((p) => p.kind !== 'notice') : !isText(part) || textIn(part).trim()))
    : !!m.content?.length))
  let opened = false
  const say = (piece, opening) => {
    if (piece.kind === 'notice') return opening && asks ? reminder(piece.text) : piece.text
    const leads = opening && !opened
    if (opening) opened = true
    if (piece.kind !== 'mail') return piece.text
    const text = assignment(piece.text)
    // The task of a sub-agent is simply the request.
    return leads || text !== piece.text ? text : `Message from agent ${piece.from}:\n${text}`
  }
  return sent.map((m, i) => {
    const parts = split.get(i)
    if (!parts) {
      if (i < first && isUser(m) && m.content?.length) opened = true
      return m
    }
    const content = parts.map(({ part, pieces }) => {
      if (!pieces) { if (i < first) opened = true; return part }
      const text = pieces.map((p) => say(p, i < first)).join('\n\n')
      return typeof part === 'string' ? text : { ...part, text }
    })
    return { ...m, content: Array.isArray(m.content) ? content : content[0] }
  })
}
