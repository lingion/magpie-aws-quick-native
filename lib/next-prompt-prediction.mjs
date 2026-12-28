// T3 Code's own "Suggest next prompt" feature: after every turn it samples
// the same thread again through Codex's `thread/sample` — same history, same
// tools, same session id — with this constant appended as the request's
// final message, asking the model to guess what the human will type next.
// Copied verbatim from that feature's source so a request carrying it is
// recognized character for character, not approximately.
import { textOf } from './translate.mjs'

export const NEXT_PROMPT_PREDICTION_PREFIX = "Predict the human user's next message in their own words"

// The index of the last message in the conversation that has any text, or -1
// when every message is empty (or `messages` is not an array). Both the
// recognizer below and the body it hands to the text path (index.mjs's
// predictionBody) have to agree on which message is "the last one": a
// trailing empty assistant message (e.g. a bare tool_calls message with no
// text) must be skipped by both, not just by the recognizer, or the body
// built from `.at(-1)` would carry the empty tail instead of the prompt the
// recognizer actually matched.
export function lastTextIndex(messages) {
  if (!Array.isArray(messages)) return -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = textOf(messages[i]?.content)
    if (typeof text === 'string' && text.trim()) return i
  }
  return -1
}

// True only when the LAST message in the conversation that has any text
// (see lastTextIndex) starts with the constant above, once its own
// leading/trailing whitespace is trimmed. The same sentence sitting earlier
// in the history, or a user's own words that merely quote it (something else
// first, in the same message), does not count — only the newest non-empty
// message, and only when it opens with exactly this.
export function isNextPromptPrediction(messages) {
  const i = lastTextIndex(messages)
  if (i < 0) return false
  const text = textOf(messages[i]?.content)
  return String(text).trim().startsWith(NEXT_PROMPT_PREDICTION_PREFIX)
}
