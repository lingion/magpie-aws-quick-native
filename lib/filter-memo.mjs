/**
 * Remembers conversations that Amazon Quick's content filter has stopped.
 *
 * The Magpie gateway retries a failed call on every aws-quick account, and it
 * does so for 400 as well, so the plugin cannot stop the retries by picking a
 * status code. The filter stops the same conversation on every account, so
 * each retry used to run the model for ~20 s only to be stopped again (16
 * tries, close to 9 minutes, nothing reached the client). Once one account
 * has been stopped, the same messages fail at once on every other account,
 * without opening a socket or running the model.
 *
 * Keyed by a hash of `messages` only, so a rephrased or extended conversation
 * is tried again normally. Shared through globalThis so every account's
 * plugin instance in the host process sees the same memo.
 */
import { createHash } from 'node:crypto'

export const FILTER_MEMO_TTL_MS = 30 * 60 * 1000
export const FILTER_MEMO_MAX = 500

/** Hash of the conversation's messages, or null when there are none. */
export function conversationKey(body) {
  const msgs = body?.messages
  if (!Array.isArray(msgs) || msgs.length === 0) return null
  return createHash('sha256').update(JSON.stringify(msgs)).digest('hex')
}

export function createFilterMemo({ ttlMs = FILTER_MEMO_TTL_MS, max = FILTER_MEMO_MAX, now = Date.now } = {}) {
  const seenAt = new Map() // insertion order = age order
  return {
    seen(key) {
      if (!key) return false
      const t = seenAt.get(key)
      if (t == null) return false
      if (now() - t > ttlMs) { seenAt.delete(key); return false }
      return true
    },
    remember(key) {
      if (!key) return
      seenAt.delete(key)
      seenAt.set(key, now())
      while (seenAt.size > max) seenAt.delete(seenAt.keys().next().value)
    },
    get size() { return seenAt.size },
  }
}

const SHARED = Symbol.for('magpie-aws-quick-native.filterMemo')
export const sharedFilterMemo = globalThis[SHARED] ??= createFilterMemo()

/** True when `res` is the plugin's 400 content_filter answer. Reads a clone, never `res` itself. */
export async function isContentFilterResponse(res) {
  if (!res || res.status !== 400) return false
  try {
    const j = await res.clone().json()
    return j?.error?.code === 'content_filter'
  } catch {
    return false
  }
}

/** The immediate answer for a conversation another account was already stopped on. */
export function filterMemoResponse() {
  return new Response(JSON.stringify({
    error: {
      type: 'invalid_request_error',
      code: 'content_filter',
      message: 'Amazon Quick content filter stopped this reply: 本对话刚在其他账号上被内容过滤拦截，'
        + '换号不会有不同结果，所以没有再跑模型。请改写或删掉最新内容，或换一个不走 aws-quick 的模型，或开新对话。',
    },
  }), { status: 400, headers: { 'content-type': 'application/json' } })
}
