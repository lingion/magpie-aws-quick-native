// Which device belongs to which session.
//
// Quick puts the tools of every device of the account into one skill and names
// them after the device ("QuickWay ABCDEF" -> QuickWay_ABCDEF_<registered
// name>). The model picks a device by that name alone, so the name has to be
// the same for as long as the session lives: it used to be "QuickWay Client
// <lowest free slot>", which changed on every rebind, eviction and host
// restart while the loaded skill and the thread's history still carried the
// old number. Calls on the old name came back "no connector id", and the model
// spent minutes concluding that the computer was offline.
//
// One window, one device: the binding key is the session id the client sent,
// scoped to the agent (`<session>#<agent>`, see sessionKeyOf in index.mjs), so
// a subagent is a window of its own. A client that sends no session id is
// bound by its Quick thread, which lives exactly as long as its conversation.

import crypto from 'node:crypto'

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')

export const DEVICE_NAME_PREFIX = 'QuickWay '
/** Longest tag deviceTag returns; the registered tool names leave room for it. */
export const MAX_TAG = 8

const alnum = (s) => String(s ?? '').replace(/[^A-Za-z0-9]/g, '')
const upperTail = (s, n) => alnum(s).slice(-n).toUpperCase()

/** The key a conversation's device is bound to. */
export const bindingKey = (sessionKey, threadId) => (sessionKey ? `s:${sessionKey}` : `t:${threadId}`)

/**
 * The short name of a binding key, readable next to the session id it came
 * from: the last six characters of the id. The tail, because the ids of
 * common clients start with a timestamp (UUIDv7) and sessions opened close
 * together share their head. An id whose tail is not random (a word, a
 * counter) is hashed, so "project-a-main" and "project-b-main" stay apart. A
 * subagent, or a second conversation under one session id, keeps the last
 * four characters of the session and adds four of its own.
 */
export function deviceTag(key) {
  const raw = String(key ?? '').replace(/^[st]:/, '')
  const cut = raw.search(/[#~]/)
  if (cut > 0) return `${upperTail(raw.slice(0, cut), 4)}${sha(raw).slice(0, 4).toUpperCase()}`
  const plain = alnum(raw)
  if (plain && plain.length <= MAX_TAG) return plain.toUpperCase()
  const tail = /[A-Za-z0-9]{12,}$/.exec(raw)?.[0].slice(-12) ?? ''
  if (/\d/.test(tail) && (/[A-Za-z]/.test(tail) || /^[0-9a-f-]{36}$/i.test(raw))) return upperTail(raw, 6)
  return sha(raw).slice(0, 6).toUpperCase()
}

export const deviceNameOf = (key) => `${DEVICE_NAME_PREFIX}${deviceTag(key)}`

/** What the callable names of a device start with, or '' for a foreign name. */
export function callPrefix(deviceName) {
  const m = /^QuickWay ([A-Z0-9]{1,8})$/.exec(String(deviceName ?? ''))
  return m ? `QuickWay_${m[1]}_` : ''
}

/**
 * The device id of a binding key. Deterministic, so a restarted host registers
 * the same id again instead of leaving a second device of the same name on
 * the account; scoped to the account and the installation, so two machines on
 * one account never touch each other's devices. `epoch` gives the session a
 * fresh id under the same name, for the cases where the id itself is in doubt
 * (a restart after a bridge fault, an unregister that has not settled).
 */
export function deviceIdOf({ identity, hostId, key, epoch = 0 }) {
  const h = sha(`quickway-device|${identity}|${hostId}|${key}${epoch ? `|r${epoch}` : ''}`)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}
