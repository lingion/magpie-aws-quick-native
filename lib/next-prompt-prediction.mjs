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

// Codex puts context of its own in front of a user message once a thread has a
// history (running commands, an environment block), and Magpie joins those
// neighbours into ONE message: each block in its tag, a blank line, then the
// words themselves. Without this the prompt is never at the start of a real
// sample. A block ends at its closing tag only when nothing follows on that
// line, so one that quotes its own closing tag mid-sentence is still taken
// whole. Only blocks at the very start go; anything a person wrote stays.
const LEADING_BLOCK = /^\s*<([a-z][a-z_-]*)>[\s\S]*?<\/\1>[ \t]*(?:\r?\n|$)/
export function withoutLeadingContext(text) {
  let rest = String(text ?? '')
  for (let m = LEADING_BLOCK.exec(rest); m; m = LEADING_BLOCK.exec(rest)) rest = rest.slice(m[0].length)
  return rest.trim()
}

// True only when the LAST message in the conversation that has any text
// (see lastTextIndex) starts with the constant above, once the context blocks
// joined in front of it are set aside. The same sentence sitting earlier in
// the history, inside such a block, or behind a person's own words in the
// same message does not count.
export function isNextPromptPrediction(messages) {
  const i = lastTextIndex(messages)
  if (i < 0) return false
  return withoutLeadingContext(textOf(messages[i]?.content)).startsWith(NEXT_PROMPT_PREDICTION_PREFIX)
}
