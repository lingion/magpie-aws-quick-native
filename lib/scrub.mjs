// The event dump (AWS_QUICK_EVENT_DUMP) writes whole tool frames so a live
// failure can be read back. Those frames carry what the client's Bash command
// and Read tool touched: tokens, keys, credentials. Cut to a preview and strip
// the shapes that are always secrets before anything reaches the file.
const SECRET_SHAPES = [
  /\b(sk-[A-Za-z0-9_-]{16,})/g, /\b(AKIA[0-9A-Z]{16})\b/g, /\b(ASIA[0-9A-Z]{16})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,})/g, /\b(github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(Bearer\s+[A-Za-z0-9._~+/-]{12,})/g, /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})/g,
  /("?(?:token|api_?key|secret|password|passwd|authorization|refresh_token|access_token|id_token)"?\s*[:=]\s*"?)([^"\s,}]{6,})/gi,
]
export const scrub = (s) => {
  let out = String(s)
  // A one-group pattern has the secret as its whole match; the two-group one
  // keeps its field name and cuts the value. The second callback argument is a
  // string only in the latter — with one group it is the match offset, so it
  // has to be tested by type, not by being present.
  for (const re of SECRET_SHAPES) out = out.replace(re, (m, a, b) => (typeof b === 'string' ? `${a}<redacted>` : '<redacted>'))
  return out
}
export const dumpValue = (v) => {
  let text
  try { text = typeof v === 'string' ? v : JSON.stringify(v) } catch { text = String(v) }
  return scrub(text ?? '').slice(0, 2000)
}
export const dumpFrame = (threadId, evt) => dumpValue({ at: Date.now(), thread: threadId.slice(0, 8), type: evt?.type, text: String(evt?.payload?.delta ?? evt?.payload?.text ?? '').slice(0, 200), tid: evt?.thread_id ?? evt?.payload?.thread_id ?? '', keys: Object.keys(evt?.payload ?? {}).slice(0, 8), ...(['permission_request', 'error', 'tool_result', 'tool_start', 'tool_arguments'].includes(evt?.type) ? { event: evt?.payload } : {}) })
