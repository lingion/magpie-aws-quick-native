// An answer that is only the outline of one.
//
// The model sometimes opens a code block for a tool call and closes it with
// nothing inside: the whole answer was "```json <br> ```" (live 2026-12-23,
// Codex). Delivered as text it is a finished reply, so the client stops there.
// In a request with tools such an answer counts as empty (see emptyReplyError).

const BR = '<br\\s*/?>'
const SHELL = new RegExp(`^\\s*(?:(?:\`{3,}|~{3,})(?:[\\w+-]*[ \\t]*(?:\\r?\\n|$)|(?=\\s*<br)))?\\s*(?:${BR}\\s*)*(?:(?:\`{3,}|~{3,})\\s*)?$`, 'i')
// What the next piece could still turn into a fence or a line break.
const CUT = /(?:<(?:b(?:r\s*\/?)?)?|`{1,2}|~{1,2})$/i

/** Only fences, a language word, line breaks and blank space; blank text is not a shell. */
export const isEmptyShell = (text) => {
  const s = String(text ?? '')
  return !!s.trim() && SHELL.test(s)
}

/** Whether text still arriving can end up as an empty shell. */
export const mayBeEmptyShell = (text) => {
  const s = String(text ?? '')
  return SHELL.test(s) || SHELL.test(s.replace(CUT, ''))
}

/**
 * Pass a turn's items through, keeping the text back while it can still be an
 * empty shell. A tool call or real text releases it in order; a turn that ends
 * first never shows it.
 */
export async function* holdEmptyShell(source) {
  let held = []
  let text = ''
  let open = true
  for await (const o of source) {
    if (open && o.type === 'text') {
      held.push(o)
      text += o.text ?? ''
      if (mayBeEmptyShell(text)) continue
      open = false
      yield* held
      held = []
      continue
    }
    if (open && o.type === 'tool_call') {
      open = false
      yield* held
      held = []
    }
    yield o
  }
}
