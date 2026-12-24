// Anthropic Messages API -> OpenAI Chat Completions shim for the isolated
// test server, so a real Claude Code process can talk to it. In production the
// Magpie gateway does this translation before calling the plugin.
//
// Only what Claude Code sends is handled: text, tool_use and tool_result
// content blocks, streaming and non-streaming.
import crypto from 'node:crypto'

const blockText = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

export function toOpenAI(body) {
  const messages = []
  const sys = blockText(body.system)
  if (sys) messages.push({ role: 'system', content: sys })
  for (const m of body.messages ?? []) {
    const content = m.content
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: typeof content === 'string' ? content : '' }]
    // Claude Code also sends `system`-role messages in the middle of the
    // conversation: hook output, the instruction file, "You are powered by
    // the model …". They are the client's context, not something the user
    // said, and a session that came from another model carries all of them.
    // Passed on as `system`, the bridge puts them in the application
    // instruction channel; passed on as `user` (the old fallthrough), the
    // model read them as the user's own turns and answered the last one
    // instead of the request (live 2026-12-19: a session started on another
    // model and continued on aws-quick answered the Concord notice).
    if (m.role === 'system' || m.role === 'developer') {
      const text = blockText(blocks)
      if (text.trim()) messages.push({ role: 'system', content: text })
      continue
    }
    if (m.role === 'assistant') {
      const calls = blocks.filter((b) => b?.type === 'tool_use').map((b) => ({
        id: String(b.id || crypto.randomUUID()),
        type: 'function',
        function: { name: String(b.name || ''), arguments: JSON.stringify(b.input ?? {}) },
      }))
      const msg = { role: 'assistant', content: blockText(blocks) }
      if (calls.length) msg.tool_calls = calls
      // A thinking block is the model's own reasoning from an earlier turn. The
      // bridge sends reasoning as `reasoning_content` and Claude Code echoes it
      // back in the assistant message; dropped here, every later turn reads the
      // model's own thinking as missing and the history as somebody else's.
      const reasoning = blocks.filter((b) => b?.type === 'thinking' && typeof b.thinking === 'string').map((b) => b.thinking).join('')
      if (reasoning.trim()) msg.reasoning_content = reasoning
      messages.push(msg)
      continue
    }
    const results = blocks.filter((b) => b?.type === 'tool_result')
    for (const r of results) {
      const text = typeof r.content === 'string' ? r.content : blockText(r.content)
      messages.push({ role: 'tool', tool_call_id: String(r.tool_use_id || ''), content: r.is_error ? `Error: ${text}` : text })
    }
    const text = blockText(blocks)
    if (text || !results.length) messages.push({ role: 'user', content: text })
  }
  const out = { model: body.model, messages, stream: !!body.stream }
  // The thinking level travels in `output_config.effort` (Claude Code 2.1.x)
  // and must reach the bridge: without it the bridge runs the server default
  // and Quick streams no reasoning at all.
  if (body.output_config && typeof body.output_config === 'object') out.output_config = body.output_config
  if (body.thinking && typeof body.thinking === 'object') out.thinking = body.thinking
  if (body.reasoning_effort) out.reasoning_effort = body.reasoning_effort
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.filter((t) => typeof t?.name === 'string').map((t) => ({
      type: 'function',
      function: { name: t.name, description: typeof t.description === 'string' ? t.description : '', parameters: t.input_schema && typeof t.input_schema === 'object' ? t.input_schema : { type: 'object', properties: {} } },
    }))
    const tc = body.tool_choice?.type
    if (tc === 'any') out.tool_choice = 'required'
    else if (tc === 'tool' && body.tool_choice.name) out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } }
    else if (tc === 'none') out.tool_choice = 'none'
    else out.tool_choice = 'auto'
  }
  return out
}

const stopReason = (finish) => finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn'
const usageOf = (u) => ({ input_tokens: u?.prompt_tokens ?? 0, output_tokens: u?.completion_tokens ?? 0 })

/**
 * @param {object} body Anthropic Messages request
 * @param {(openaiBody: object, opts: object) => Promise<Response>} call
 */
export async function handleMessages(body, call, { signal } = {}) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'messages is required' } }), { status: 400, headers: { 'content-type': 'application/json' } })
  }
  const oa = toOpenAI(body)
  const upstream = await call(oa, { signal })
  const id = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
  const model = String(body.model || oa.model || '')
  const ct = upstream.headers.get('content-type') || ''

  if (!oa.stream) {
    let data
    try { data = JSON.parse(await upstream.text()) } catch {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream returned a non-JSON body' } }), { status: 502, headers: { 'content-type': 'application/json' } })
    }
    if (!upstream.ok) {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(data?.error?.message ?? 'upstream error') } }), { status: upstream.status, headers: { 'content-type': 'application/json' } })
    }
    const choice = data.choices?.[0] ?? {}
    const msg = choice.message ?? {}
    const content = []
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) {
      content.push({ type: 'thinking', thinking: msg.reasoning_content, signature: '' })
    }
    if (msg.content) content.push({ type: 'text', text: msg.content })
    for (const c of msg.tool_calls ?? []) {
      let input = {}
      try { input = JSON.parse(c.function?.arguments || '{}') } catch {}
      content.push({ type: 'tool_use', id: c.id, name: c.function?.name, input })
    }
    return new Response(JSON.stringify({
      id, type: 'message', role: 'assistant', model, content,
      stop_reason: stopReason(choice.finish_reason), stop_sequence: null, usage: usageOf(data.usage),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const enc = new TextEncoder()
  let reader
  let cancelled = false
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event, data) => controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      send('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
      let index = -1
      let open = null // 'text' | 'tool' | 'thinking'
      let finish = 'stop'
      let usage
      const closeBlock = () => { if (open) { send('content_block_stop', { type: 'content_block_stop', index }); open = null } }
      const openThinking = () => { if (open === 'thinking') return; closeBlock(); index++; open = 'thinking'; send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }) }
      const openText = () => { if (open === 'text') return; closeBlock(); index++; open = 'text'; send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }) }
      const openTool = (c) => { closeBlock(); index++; open = 'tool'; send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: c.id, name: c.function?.name, input: {} } }) }
      try {
        if (!upstream.ok || !ct.includes('text/event-stream')) {
          const text = await upstream.text()
          throw new Error(text.slice(0, 300) || `upstream HTTP ${upstream.status}`)
        }
        reader = upstream.body.getReader()
        const dec = new TextDecoder()
        let buf = ''
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let nl
          while ((nl = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, nl)
            buf = buf.slice(nl + 2)
            const line = frame.split('\n').find((l) => l.startsWith('data: '))
            if (!line) continue
            const payload = line.slice(6)
            if (payload === '[DONE]') continue
            let chunk
            try { chunk = JSON.parse(payload) } catch { continue }
            if (chunk.error) throw new Error(String(chunk.error.message ?? 'upstream error'))
            if (chunk.usage) usage = chunk.usage
            const choice = chunk.choices?.[0]
            if (!choice) continue
            const d = choice.delta ?? {}
            // Reasoning the bridge captured from Quick's thinking_delta events.
            // Left unforwarded, Claude Code saw zero thinking blocks even with
            // --effort max (live 2026-12-20).
            if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
              openThinking()
              send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: d.reasoning_content } })
            }
            if (typeof d.content === 'string' && d.content) {
              openText()
              send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: d.content } })
            }
            for (const c of d.tool_calls ?? []) {
              openTool(c)
              send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: c.function?.arguments ?? '{}' } })
            }
            if (choice.finish_reason) finish = choice.finish_reason
          }
        }
        closeBlock()
        send('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason(finish), stop_sequence: null }, usage: { output_tokens: usage?.completion_tokens ?? 0 } })
        send('message_stop', { type: 'message_stop' })
      } catch (e) {
        if (cancelled) return
        send('error', { type: 'error', error: { type: 'api_error', message: String(e?.message ?? e).slice(0, 300) } })
      } finally {
        if (!cancelled) controller.close()
      }
    },
    cancel(reason) {
      cancelled = true
      return reader?.cancel(reason)
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' } })
}
