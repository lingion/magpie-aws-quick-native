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

const FORK_NOTICE = 'You are now a newly spawned child agent.'
const REMINDER_OPEN = /^\s*<system-reminder>\s*/
const MAIL = /^\s*Message Type: (NEW_TASK|MESSAGE|FINAL_ANSWER)\r?\nTask name: (\/\S+)\r?\nSender: (\/\S+)\r?\nPayload:(?:\r?\n|$)/
// Tools an agent runs its sub-agents with, under any namespace prefix. Seen as
// steps of its own they are what makes a sub-agent wait for its siblings.
const TEAM_TOOL = /(?:^|__|\.)(?:spawn_agent|wait_agent|list_agents|list_agent_models|send_message|followup_task|interrupt_agent|close_agent)$/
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

/** Message content with its text replaced; pictures and files stay. */
const withText = (m, text) => {
  const rest = Array.isArray(m.content) ? m.content.filter((p) => p && typeof p === 'object' && !['text', 'input_text', 'output_text'].includes(p.type)) : []
  return { ...m, content: rest.length ? [{ type: 'text', text }, ...rest] : text }
}

const SETUP = /^\s*(?:# (AGENTS\.md) instructions[\s\S]*?<\/INSTRUCTIONS>|<(environment_context|developer_instructions)>[\s\S]*?<\/\2>)/
/** The setup that holds for the whole session, from the part a fork inherits. */
function setupOf(inherited) {
  const found = new Map()
  for (const m of inherited) {
    if (!isUser(m)) continue
    for (const part of Array.isArray(m.content) ? m.content.map((p) => textOf([p])) : [textOf(m.content)]) {
      // The gateway joins several blocks into one part.
      let body = part.replace(REMINDER_OPEN, '')
      for (let hit = SETUP.exec(body); hit; hit = SETUP.exec(body)) {
        body = body.slice(hit[0].length)
        found.set(hit[1] ?? hit[2], hit[2] === 'developer_instructions' ? `<system-reminder>\n${hit[0].trim()}\n</system-reminder>` : hit[0].trim())
      }
    }
  }
  return [...found.values()].map((content) => ({ role: 'user', content }))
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
export function adoptSubagent(messages) {
  if (!Array.isArray(messages)) return messages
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
  const out = list.map((m, i) => {
    const mail = i === done ? null : mailOf(m)
    if (!mail) return m
    changed = true
    return withText(m, mailText(mail))
  })
  return changed ? out : messages
}
