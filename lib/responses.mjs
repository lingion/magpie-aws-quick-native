// OpenAI Responses API -> OpenAI Chat Completions shim for the isolated test
// server, so a real Codex process can talk to it. In production the Magpie
// gateway does this translation before calling the plugin.
//
// Codex only speaks the Responses wire API, so this covers what it sends:
// message / function_call / custom_tool_call / local_shell_call items on the
// way in, and a streaming Responses event sequence on the way out.
import crypto from 'node:crypto'

const rid = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
const parse = (s) => { try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } }

const textOfParts = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c) => {
    if (typeof c === 'string') return c
    if (!c || typeof c !== 'object') return ''
    for (const k of ['text', 'input_text', 'output_text']) if (typeof c[k] === 'string') return c[k]
    return ''
  }).filter(Boolean).join('')
}

const urlOfImage = (c) => (c?.type === 'input_image' ? (typeof c.image_url === 'string' ? c.image_url : c.image_url?.url) : undefined)
const hasImage = (content) => Array.isArray(content) && content.some((c) => urlOfImage(c))

/** A plain string, or Chat Completions parts when there are pictures. */
const contentOf = (content) => {
  if (!hasImage(content)) return textOfParts(content)
  return content.flatMap((c) => {
    const url = urlOfImage(c)
    if (url) return [{ type: 'image_url', image_url: { url } }]
    const text = textOfParts([c])
    return text ? [{ type: 'text', text }] : []
  })
}

const CUSTOM_SCHEMA = {
  type: 'object',
  properties: { input: { type: 'string', description: 'The complete raw text for this tool, verbatim.' } },
  required: ['input'],
  additionalProperties: false,
}
const LOCAL_SHELL_SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'array', items: { type: 'string' }, description: 'The command and its arguments as an argv array.' },
    workdir: { type: 'string', description: 'Working directory for the command.' },
  },
  required: ['command'],
}

// The Magpie gateway expands a `namespace` tool entry into one flat function
// per subtool, named `namespace__name` (first 55 characters plus "_" plus four
// bytes of sha256(namespace NUL name) in hex when that is longer than 64), and
// gives a call its namespace back on the way out. This shim does the same so
// the isolated test hands the plugin the tool list production hands it.
const flatName = (namespace, name) => {
  const flat = `${namespace}__${name}`
  if (flat.length <= 64) return flat
  const sum = crypto.createHash('sha256').update(`${namespace}\u0000${name}`).digest('hex')
  return `${flat.slice(0, 55)}_${sum.slice(0, 8)}`
}
const unsealed = (schema) => {
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip)
    if (v && typeof v === 'object') {
      const out = {}
      for (const [k, x] of Object.entries(v)) if (!(k === 'encrypted' && typeof x === 'boolean')) out[k] = strip(x)
      return out
    }
    return v
  }
  return schema && typeof schema === 'object' ? strip(schema) : schema
}
const customDescription = (t) => {
  let d = String(t?.description ?? '').trim()
  if (d) d += '\n\n'
  d += "Put the tool's whole free-form input, as it is to be run, in the `input` string; it is passed on as written, so it is not itself JSON."
  if (t?.format?.type === 'grammar' && String(t.format.definition ?? '').trim()) {
    d += `\n\nThe input follows this ${t.format.syntax || 'the'} grammar:\n${String(t.format.definition).trim()}`
  }
  return d
}

/** Responses request -> { oa: Chat Completions body, kinds: flat tool name -> { kind, name?, namespace? } } */
export function toOpenAI(body) {
  const kinds = new Map()
  const tools = []
  const params = (p) => (p && typeof p === 'object' ? p : { type: 'object', properties: {} })
  for (const t of body.tools ?? []) {
    const type = t?.type
    if (type === 'function' && typeof t.name === 'string') {
      kinds.set(t.name, { kind: 'function' })
      tools.push({ type: 'function', function: { name: t.name, description: typeof t.description === 'string' ? t.description : '', parameters: params(t.parameters) } })
    } else if (type === 'custom' && typeof t.name === 'string') {
      kinds.set(t.name, { kind: 'custom' })
      tools.push({ type: 'function', function: { name: t.name, description: customDescription(t), parameters: CUSTOM_SCHEMA } })
    } else if (type === 'namespace' && typeof t.name === 'string' && Array.isArray(t.tools)) {
      for (const nt of t.tools) {
        if (!nt || typeof nt.name !== 'string') continue
        const flat = flatName(t.name, nt.name)
        if (nt.type === 'function') {
          kinds.set(flat, { kind: 'function', name: nt.name, namespace: t.name })
          tools.push({ type: 'function', function: { name: flat, description: typeof nt.description === 'string' ? nt.description : '', parameters: params(unsealed(nt.parameters)) } })
        } else if (nt.type === 'custom') {
          kinds.set(flat, { kind: 'custom', name: nt.name, namespace: t.name })
          tools.push({ type: 'function', function: { name: flat, description: customDescription(nt), parameters: CUSTOM_SCHEMA } })
        }
      }
    } else if (type === 'local_shell') {
      kinds.set('local_shell', { kind: 'local_shell' })
      tools.push({ type: 'function', function: { name: 'local_shell', description: 'Run a shell command on the local machine and return its output.', parameters: LOCAL_SHELL_SCHEMA } })
    }
  }

  const sys = [typeof body.instructions === 'string' ? body.instructions : '']
  const messages = []
  const input = Array.isArray(body.input) ? body.input : typeof body.input === 'string' ? [{ type: 'message', role: 'user', content: body.input }] : []
  // Codex sends a turn as an assistant message, then the turn's function_call
  // items, then their function_call_output items. The bridge stores one
  // assistant message per turn (text first, then the calls), so the items of a
  // turn are regrouped into that shape here; otherwise the continuation lookup
  // cannot match the stored reply and the next request starts a new thread.
  // Codex order per turn: assistant message, its function_call items, then the
  // function_call_output items. The message text is held until the turn's shape
  // is known: with calls it becomes the single assistant message (text plus
  // calls) the bridge stored, without calls it stays a plain assistant message.
  let text = null
  let turn = null // { text, calls: [] } while calls are being collected
  const flushText = () => { if (text !== null) { messages.push({ role: 'assistant', content: text }); text = null } }
  const flushTurn = () => { if (turn) { messages.push({ role: 'assistant', content: turn.text, tool_calls: turn.calls }); turn = null } }
  const addCall = (id, name, args) => {
    if (!turn) turn = { text: text ?? '', calls: [] }
    text = null
    turn.calls.push({ id, type: 'function', function: { name, arguments: args } })
  }
  for (const it of input) {
    if (!it || typeof it !== 'object') continue
    const type = it.type ?? (it.role ? 'message' : '')
    const callId = String(it.call_id ?? it.id ?? '')
    if (type === 'message') {
      const body = textOfParts(it.content)
      if (it.role === 'system' || it.role === 'developer') { flushTurn(); flushText(); sys.push(body); continue }
      if (it.role === 'assistant') { flushTurn(); flushText(); text = body; continue }
      flushTurn()
      flushText()
      if (body || hasImage(it.content) || !messages.length) messages.push({ role: 'user', content: contentOf(it.content) })
    } else if (type === 'function_call') {
      const name = typeof it.namespace === 'string' && it.namespace ? flatName(it.namespace, String(it.name ?? '')) : String(it.name ?? '')
      addCall(callId, name, typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments ?? {}))
    } else if (type === 'custom_tool_call') {
      const name = typeof it.namespace === 'string' && it.namespace ? flatName(it.namespace, String(it.name ?? '')) : String(it.name ?? '')
      addCall(callId, name, JSON.stringify({ input: typeof it.input === 'string' ? it.input : JSON.stringify(it.input ?? '') }))
    } else if (type === 'local_shell_call') {
      const a = it.action ?? {}
      addCall(callId, 'local_shell', JSON.stringify({ command: Array.isArray(a.command) ? a.command : [], ...(a.workdir ? { workdir: a.workdir } : {}) }))
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output' || type === 'local_shell_call_output') {
      flushTurn()
      flushText()
      const out = it.output
      messages.push({ role: 'tool', tool_call_id: callId, content: typeof out === 'string' ? out : hasImage(out) ? contentOf(out) : JSON.stringify(out ?? '') })
    }
  }
  flushTurn()
  flushText()
  const systemText = sys.filter(Boolean).join('\n\n')
  if (systemText) messages.unshift({ role: 'system', content: systemText })

  const oa = { model: body.model, messages, stream: !!body.stream }
  if (tools.length) {
    oa.tools = tools
    oa.tool_choice = 'auto'
  }
  return { oa, kinds }
}

/** A finished tool call as a Responses output item, in the shape the client declared. */
function callItem(spec, name, args, callId) {
  const kind = spec?.kind ?? 'function'
  const real = spec?.name ?? name
  const ns = spec?.namespace ? { namespace: spec.namespace } : {}
  if (kind === 'custom') {
    const a = parse(args)
    return { id: rid('ctc'), type: 'custom_tool_call', call_id: callId, name: real, ...ns, input: typeof a.input === 'string' ? a.input : String(args ?? '') }
  }
  if (kind === 'local_shell') {
    const a = parse(args)
    return {
      id: rid('lsh'), type: 'local_shell_call', call_id: callId, status: 'completed',
      action: { type: 'exec', command: (Array.isArray(a.command) ? a.command : [a.command ?? '']).map(String), ...(a.workdir ? { workdir: String(a.workdir) } : {}) },
    }
  }
  // Codex reads a namespaced call without this list as sealed (#613 in the gateway)
  return { id: rid('fc'), type: 'function_call', call_id: callId, name: real, ...ns, ...(spec?.namespace ? { encrypted_function_args: [] } : {}), arguments: String(args ?? '{}') }
}

const usageOf = (u) => ({
  input_tokens: u?.prompt_tokens ?? 0,
  cached_input_tokens: 0,
  output_tokens: u?.completion_tokens ?? 0,
  reasoning_output_tokens: 0,
  total_tokens: u?.total_tokens ?? 0,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 0 },
})

const errorResponse = (status, type, message) => new Response(JSON.stringify({ error: { type, message } }), { status, headers: { 'content-type': 'application/json' } })

/**
 * @param {object} body Responses API request
 * @param {(openaiBody: object, opts: object) => Promise<Response>} call
 */
export async function handleResponses(body, call, { signal } = {}) {
  if (!body || typeof body !== 'object') return errorResponse(400, 'invalid_request_error', 'request body must be an object')
  const { oa, kinds } = toOpenAI(body)
  if (!oa.messages.length) return errorResponse(400, 'invalid_request_error', 'input is required')
  const upstream = await call(oa, { signal })
  const id = rid('resp')
  const model = String(body.model ?? oa.model ?? '')
  const createdAt = Math.floor(Date.now() / 1000)
  const ct = upstream.headers.get('content-type') || ''
  const shell = (status, output, usage, error) => ({
    id, object: 'response', created_at: createdAt, status, model, output,
    parallel_tool_calls: true, usage: usage ?? null, ...(error ? { error } : {}),
  })

  if (!oa.stream) {
    let data
    try { data = JSON.parse(await upstream.text()) } catch { return errorResponse(502, 'server_error', 'upstream returned a non-JSON body') }
    if (!upstream.ok) return errorResponse(upstream.status, 'server_error', String(data?.error?.message ?? 'upstream error').slice(0, 300))
    const msg = data.choices?.[0]?.message ?? {}
    const output = []
    if (msg.content) output.push({ id: rid('msg'), type: 'message', role: 'assistant', content: [{ type: 'output_text', text: msg.content }] })
    for (const c of msg.tool_calls ?? []) output.push(callItem(kinds.get(c.function?.name) ?? { kind: 'function' }, c.function?.name, c.function?.arguments, String(c.id || rid('call'))))
    return new Response(JSON.stringify(shell('completed', output, usageOf(data.usage))), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  const enc = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      let seq = 0
      const send = (event, data) => controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data, sequence_number: seq++ })}\n\n`))
      const output = []
      let index = -1
      let msg = null
      let usage = null
      send('response.created', { response: shell('in_progress', []) })
      const closeMsg = () => {
        if (!msg) return
        const item = { id: msg.id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: msg.text }] }
        output.push(item)
        send('response.output_item.done', { output_index: msg.index, item })
        msg = null
      }
      try {
        if (!upstream.ok || !ct.includes('text/event-stream')) {
          const text = await upstream.text()
          throw new Error(text.slice(0, 300) || `upstream HTTP ${upstream.status}`)
        }
        const reader = upstream.body.getReader()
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
            if (typeof d.content === 'string' && d.content) {
              if (!msg) {
                index++
                msg = { id: rid('msg'), index, text: '' }
                send('response.output_item.added', { output_index: index, item: { id: msg.id, type: 'message', role: 'assistant', content: [] } })
              }
              msg.text += d.content
              send('response.output_text.delta', { item_id: msg.id, output_index: index, content_index: 0, delta: d.content })
            }
            for (const c of d.tool_calls ?? []) {
              closeMsg()
              index++
              const name = String(c.function?.name ?? '')
              const item = callItem(kinds.get(name) ?? { kind: 'function' }, name, c.function?.arguments, String(c.id || rid('call')))
              const started = item.type === 'local_shell_call'
                ? { ...item, status: 'in_progress', action: { type: 'exec', command: [] } }
                : item.type === 'function_call' ? { ...item, arguments: '' } : { ...item, input: '' }
              send('response.output_item.added', { output_index: index, item: started })
              if (item.type === 'function_call') send('response.function_call_arguments.delta', { item_id: item.id, output_index: index, delta: item.arguments })
              else if (item.type === 'custom_tool_call') send('response.custom_tool_call_input.delta', { item_id: item.id, output_index: index, delta: item.input })
              send('response.output_item.done', { output_index: index, item })
              output.push(item)
            }
          }
        }
        closeMsg()
        send('response.completed', { response: shell('completed', output, usageOf(usage)) })
      } catch (e) {
        send('response.failed', { response: shell('failed', output, null, { code: 'server_error', message: String(e?.message ?? e).slice(0, 300) }) })
      } finally {
        controller.close()
      }
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' } })
}
