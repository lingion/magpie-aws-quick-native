// An answer that is only the outline of one.
//
// The model sometimes opens a code block for a tool call and closes it with
// nothing inside: the whole answer was "```json <br> ```" (live 2026-12-23,
// Codex). Delivered as text it is a finished reply, so the client stops there.
// In a request with tools such an answer counts as empty (see emptyReplyError).

// The closing tags of a call written as text come the same way.
const SCRAP = '(?:<br\\s*/?>|</(?:\\w+:)?(?:parameter|invoke|function_calls?|tool_calls?|tool_use)>)'
const FENCE = '(?:`{3,}|~{3,})'
const SHELL = new RegExp(`^(?:${FENCE}(?:[ \\t]*[\\w+-]*[ \\t]*(?:\\r?\\n|$|(?=<))|(?=\\s*<)))?\\s*(?:${SCRAP}\\s*)*(?:${FENCE}\\s*)?$`, 'i')
// What the next piece could still turn into a fence, a line break or a tag.
const CUT = /(?:<(?:b(?:r\s*\/?)?|\/[\w:]*)?|`{1,2}|~{1,2})$/i

/** Only fences, a language word, line breaks, closing call tags and blank space; blank text is not a shell. */
export const isEmptyShell = (text) => {
  const s = String(text ?? '').trim()
  return !!s && SHELL.test(s)
}

/** Whether text still arriving can end up as an empty shell. */
export const mayBeEmptyShell = (text) => {
  const s = String(text ?? '').trimStart()
  return SHELL.test(s) || SHELL.test(s.replace(CUT, ''))
}

/**
 * Pass a turn's items through, keeping the text back while it can still be an
 * empty shell. Real text releases it in order; a shell is dropped, whether a
 * tool call follows it or the turn ends there.
 */
export async function* holdEmptyShell(source) {
  let held = []
  let text = ''
  let open = true
  const settle = function* () {
    if (text.trim() && !isEmptyShell(text)) {
      open = false
      yield* held
    }
    held = []
    text = ''
  }
  for await (const o of source) {
    if (open && o.type === 'text') {
      held.push(o)
      text += o.text ?? ''
      if (!mayBeEmptyShell(text)) yield* settle()
      continue
    }
    if (open && (o.type === 'tool_call' || o.type === 'done')) yield* settle()
    yield o
  }
  yield* settle()
}

/** The text of a turn as the client got it from holdEmptyShell. */
export const shownText = (text) => (!text?.trim() || isEmptyShell(text) ? '' : text)
