// Sub-agents of Codex.
//
// Codex starts a sub-agent as a fork: the request holds the whole conversation
// of the agent that started it, that agent's own spawn calls included, then a
// developer notice ("You are now a newly spawned child agent …") and the task
// as an agent_message, which the gateway turns into a plain user message. The
// notice went to the instruction channel with the other reminders, so nothing
// was left to say where the parent's work ended: live 2026-12-23 one of three
// sub-agents waited for the other two as if it had started them, one reported
// on them and did nothing, and one did the parent's job and pushed a branch.
//
// The fork is therefore sent as a conversation of its own that opens with the
// task, as other clients start theirs. Nothing tells the model which agent it is
// or who else is at work: with such an opening, or with the parent's work as
// background, it took the message for a staged role and declined in most live
// runs; with the task alone two real tasks started in 8 of 8 runs on the native
// channel. Only a task too short to stand by itself brings notes of the parent's
// work along. The result depends only on what precedes the first reply of the
// sub-agent, so each later request of it opens the same way.
import { textOf, canonRole } from './translate.mjs'
import { sessionLog } from './compaction.mjs'
import { plainAntigravity } from './antigravity.mjs'

const FORK_NOTICE = 'You are now a newly spawned child agent.'
const REMINDER_OPEN = /^\s*<system-reminder>\s*/
const MAIL = /^\s*Message Type: (NEW_TASK|MESSAGE|FINAL_ANSWER)\r?\nTask name: (\/\S+)\r?\nSender: (\/\S+)\r?\nPayload:(?:\r?\n|$)/
// Tools an agent runs its sub-agents with, bare or under a Codex namespace
// (another service's send_message is ordinary work). Seen as steps of its own
// they are what makes a sub-agent wait for its siblings.
const TEAM_TOOL = /^(?:(?:collaboration|multi_agent(?:_v\d+)?)(?:__|\.))?(?:spawn_agent|wait_agent|list_agents|list_agent_models|send_message|followup_task|interrupt_agent|close_agent)$/
// A task below this length may lean on what was said before it ("do the second one").
const SHORT_TASK = 200
const NOTES_BYTES = 6_000

const isUser = (m) => canonRole(m?.role) === 'user' && m.role !== 'tool' && m.role !== 'function'
const isSystem = (m) => m?.role === 'system' || m?.role === 'developer'
const mailOf = (m) => {
  if (!m || typeof m !== 'object' || !isUser(m)) return null
  // Pictures stay parts of the message; their placeholder is no part of its text.
  const text = textOf(Array.isArray(m.content) ? m.content.filter((p) => typeof p === 'string' || ['text', 'input_text', 'output_text'].includes(p?.type)) : m.content)
  const hit = MAIL.exec(text)
  return hit ? { type: hit[1], to: hit[2], from: hit[3], text: text.slice(hit[0].length).trim() } : null
}
const isNotice = (m) => (isUser(m) || isSystem(m)) && textOf(m.content).replace(REMINDER_OPEN, '').trimStart().startsWith(FORK_NOTICE)
const isReminder = (m) => isUser(m) && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(textOf(m.content))

// The gateway sends neighbouring user messages as one, a blank line between
// them: the fork notice, the reminders and the task arrive as a single message
// (live 2026-12-24, all seven forks of one session, none of them recognised).
const REMINDER_CLOSE = '</system-reminder>'
const BOUNDARY = /\n\n(?=<system-reminder>\n|Message Type: (?:NEW_TASK|MESSAGE|FINAL_ANSWER)\r?\n)/g
const isText = (p) => typeof p === 'string' || ['text', 'input_text', 'output_text'].includes(p?.type)

/** Where the reminder block at `at` ends, or -1. */
function reminderEnd(text, at, last = Infinity) {
  if (at > last || !text.startsWith('<system-reminder>', at)) return -1
  const close = text.indexOf(REMINDER_CLOSE, at)
  return close < 0 ? -1 : close + REMINDER_CLOSE.length
}
const skipBlank = (text, at) => { while (at < text.length && /\s/.test(text[at])) at += 1; return at }

/**
 * Where the message between agents at the head of `text` ends. What it says may
 * quote reminders and other such messages, so it ends only where nothing but
 * reminders follows, up to the end or to the next message for the same agent.
 * A fork notice always follows a call, never another agent's words.
 */
function mailEnd(text, to) {
  const last = text.lastIndexOf(REMINDER_CLOSE)
  BOUNDARY.lastIndex = 0
  for (let hit = BOUNDARY.exec(text); hit; hit = BOUNDARY.exec(text)) {
    let at = hit.index + 2
    for (let end = reminderEnd(text, at, last); end >= 0; end = reminderEnd(text, at, last)) {
      const says = text.slice(at, Math.min(end, at + 1_000)).replace(REMINDER_OPEN, '')
      if (says.startsWith(FORK_NOTICE)) break
      // Codex tells the time after a message: what follows is the user's.
      if (says.startsWith('<current_time_reminder>')) return hit.index
      at = skipBlank(text, end)
    }
    if (at >= text.length || MAIL.exec(text.slice(at, at + 2_000))?.[2] === to) return hit.index
    BOUNDARY.lastIndex = Math.max(hit.index + 2, at)
  }
  return text.length
}

/** The messages a joined one was made of, reminders ahead of the message they follow; null when it holds none between agents. */
function apart(m) {
  if (!m || typeof m !== 'object' || !isUser(m)) return null
  const parts = Array.isArray(m.content) ? m.content : [textOf(m.content)]
  if (!parts.some((p) => isText(p) && textOf([p]).includes('Message Type: '))) return null
  const pieces = []
  let mails = 0
  let open = null
  for (const p of parts) {
    if (!isText(p)) {
      if (!open) pieces.push(open = { kind: 'other', content: [] })
      open.content.push(p)
      continue
    }
    const whole = textOf([p])
    let rest = whole.trimStart()
    while (rest) {
      const end = reminderEnd(rest, 0)
      const mail = end < 0 ? MAIL.exec(rest.slice(0, 2_000)) : null
      const setup = end < 0 && !mail && !open ? setupAt(rest, 0) : null
      if (setup) {
        pieces.push({ kind: 'setup', content: [{ type: 'text', text: rest.slice(0, setup.end) }] })
        rest = rest.slice(setup.end).trimStart()
      } else if (end >= 0) {
        // Reminders go ahead of the message they follow, which stays open for its pictures.
        // The fork notice starts anew: what stands before it is the parent's.
        const block = { kind: 'reminder', content: [{ type: 'text', text: rest.slice(0, end) }] }
        if (rest.slice(0, 1_000).replace(REMINDER_OPEN, '').startsWith(FORK_NOTICE)) open = null
        pieces.splice(open ? pieces.indexOf(open) : pieces.length, 0, block)
        rest = rest.slice(end).trimStart()
      } else if (mail) {
        const stop = mailEnd(rest, mail[2])
        pieces.push(open = { kind: 'mail', content: [{ type: 'text', text: rest.slice(0, stop) }] })
        mails += 1
        rest = rest.slice(stop).trimStart()
      } else {
        // A blank line ahead of it, or a message that ended: words of their own.
        if (!open || (open.kind === 'mail' && (rest !== whole.trimStart() || whole.startsWith('\n\n')))) pieces.push(open = { kind: 'other', content: [] })
        open.content.push({ type: 'text', text: open.content.length && rest === whole.trimStart() ? whole : rest })
        rest = ''
      }
    }
  }
  if (!mails || pieces.length < 2) return null
  return pieces.map(({ content }) => ({ ...m, content: content.length === 1 && isText(content[0]) ? content[0].text : content }))
}

/** Pieces of one message as one message again. */
function joined(pieces) {
  if (pieces.length < 2) return pieces[0]
  if (pieces.every((m) => typeof m.content === 'string')) return { ...pieces[0], content: pieces.map((m) => m.content).join('\n\n') }
  const content = pieces.flatMap((m, i) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content)
    .map((p, j) => (i && !j && isText(p) ? { type: 'text', text: `\n\n${textOf([p])}` } : p)))
  return { ...pieces[0], content }
}

/** Message content with its text replaced; pictures and files stay. */
const withText = (m, text) => {
  const rest = Array.isArray(m.content) ? m.content.filter((p) => p && typeof p === 'object' && !['text', 'input_text', 'output_text'].includes(p.type)) : []
  return { ...m, content: rest.length ? [{ type: 'text', text }, ...rest] : text }
}

const SETUP_HEAD = /(?:<\/system-reminder>\s*)?(?:<system-reminder>\s*)?(?:# (AGENTS\.md) instructions|<(environment_context|developer_instructions)>)/y
const SETUP_NEXT = /\n\n(?=(?:<system-reminder>\s{0,4})?(?:# AGENTS\.md instructions|<environment_context>|<developer_instructions>))/g
/** The setup block at `at`: its name, where it starts and where it ends. `gone` remembers closing tags the rest does not hold. */
function setupAt(text, at, gone = new Set()) {
  SETUP_HEAD.lastIndex = at
  const hit = SETUP_HEAD.exec(text)
  if (!hit) return null
  const name = hit[1] ?? hit[2]
  if (gone.has(name)) return null
  const close = hit[1] ? '</INSTRUCTIONS>' : `</${name}>`
  const end = text.indexOf(close, SETUP_HEAD.lastIndex)
  if (end < 0) { gone.add(name); return null }
  return { name, from: SETUP_HEAD.lastIndex - (hit[1] ? '# AGENTS.md instructions'.length : name.length + 2), end: end + close.length }
}
/** The setup that holds for the whole session, from the part a fork inherits. */
function setupOf(inherited) {
  const found = new Map()
  // A block can stand after the user's own words, where the gateway joined the
  // messages. So can one the user quotes: there the first one counts, and one
  // that opens a message goes before both.
  const later = new Map()
  for (const m of inherited) {
    if (!isUser(m)) continue
    for (const text of Array.isArray(m.content) ? m.content.map((p) => textOf([p])) : [textOf(m.content)]) {
      const gone = new Set()
      let leads = true
      for (let at = skipBlank(text, 0); at < text.length;) {
        const hit = setupAt(text, at, gone)
        if (hit) {
          const block = text.slice(hit.from, hit.end)
          const content = hit.name === 'developer_instructions' ? `<system-reminder>\n${block}\n</system-reminder>` : block
          if (leads) found.set(hit.name, content)
          else if (!later.has(hit.name)) later.set(hit.name, content)
          at = skipBlank(text, hit.end)
          continue
        }
        leads = false
        SETUP_NEXT.lastIndex = at
        if (!SETUP_NEXT.exec(text)) break
        at = SETUP_NEXT.lastIndex
      }
    }
  }
  return ['AGENTS.md', 'environment_context', 'developer_instructions']
    .map((name) => found.get(name) ?? later.get(name)).filter(Boolean).map((content) => ({ role: 'user', content }))
}

/** The parent's work without its dealings with its sub-agents. */
function parentWork(inherited) {
  const teamCalls = new Set()
  const work = []
  for (const m of inherited) {
    if (isSystem(m) || isReminder(m) || isNotice(m)) continue
    if (m.role === 'tool' && teamCalls.has(m.tool_call_id)) continue
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
    const own = calls.filter((c) => !TEAM_TOOL.test(c?.function?.name ?? ''))
    for (const c of calls) if (c?.id && !own.includes(c)) teamCalls.add(c.id)
    if (calls.length && !own.length && !textOf(m.content).trim()) continue
    work.push(own.length === calls.length ? m : { ...m, tool_calls: own.length ? own : undefined })
  }
  return work
}

/** A message from another agent, said as one. A task is simply the request. */
function mailText(mail) {
  if (mail.type === 'NEW_TASK') return mail.text
  if (mail.type === 'FINAL_ANSWER') return `Result of the sub-agent ${mail.from}:\n${mail.text}`
  return `Message from ${mail.from}:\n${mail.text}`
}

/** Messages between agents in plain words, and a fork as a conversation of its own. */
export function adoptSubagent(given) {
  const sent = plainAntigravity(given)
  if (!Array.isArray(sent)) return sent
  const source = new Map()
  const messages = sent.flatMap((m, i) => {
    const pieces = apart(m) ?? [m]
    if (pieces.length > 1) for (const p of pieces) source.set(p, i)
    return pieces
  })
  let start = messages.findLastIndex(isNotice)
  const inSystem = start < 0 && messages.some((m) => isSystem(m) && textOf(m.content).split('\n').some((l) => l.startsWith(FORK_NOTICE)))
  // In the system text the notice marks no place: the history may hold the
  // task the parent was started with, so the agent's own name picks the task.
  const self = inSystem ? mailOf(messages.findLast((m) => mailOf(m)?.type === 'NEW_TASK'))?.to : undefined
  const task = messages.findIndex((m, i) => {
    const mail = i > start ? mailOf(m) : null
    return mail?.type === 'NEW_TASK' && (!self || mail.to === self)
  })
  // A notice that comes after its task belongs to no fork this code knows.
  if (inSystem && task > 0) start = task
  let list = messages
  let done = -1
  if (start >= 0 && task >= 0) {
    const mail = mailOf(messages[task])
    const inherited = messages.slice(0, start)
    const work = mail.text.length < SHORT_TASK ? parentWork(inherited) : []
    const log = work.length ? sessionLog(work, NOTES_BYTES) : ''
    const text = log
      ? `${mailText(mail)}\n\nNotes from the main chat this task comes from, for reference. The other work in them is done there, not here.\n\n<notes>\n${log}\n</notes>`
      : mailText(mail)
    const between = start === task ? [] : messages.slice(start + 1, task)
    const head = [...inherited.filter(isSystem), ...setupOf(inherited), ...between]
    list = [...head, withText(messages[task], text), ...messages.slice(task + 1)]
    done = head.length
  }
  let changed = list !== messages
  const out = []
  let last
  list.forEach((m, i) => {
    const mail = i === done ? null : mailOf(m)
    if (mail) changed = true
    const said = mail ? withText(m, mailText(mail)) : m
    // What arrived as one message leaves as one, but for the opening of a fork.
    const from = i > done ? source.get(m) : undefined
    if (from !== undefined && from === last) out.at(-1).push(said)
    else out.push([said])
    last = from
  })
  return changed ? out.map(joined) : sent
}
