#!/usr/bin/env node
// End-to-end check of the native device-tool bridge through the isolated
// proxy's OpenAI-compatible endpoint.
//
// A scripted client plays the agent loop: it sends a Chat Completions request
// with real tool schemas, executes whatever tool_calls come back on this
// machine (shell / file read / file write), sends the results back as role
// 'tool' messages, and repeats until the model answers in plain text.
//
// Nothing printed here contains credential values. Only tool names, short
// argument heads, statuses and text heads are shown.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { CORE_TOOLS } from './real-tools-core.mjs'

const BASE = process.env.BASE || 'http://127.0.0.1:8742/v1'
const MODEL = process.env.MODEL || 'smart'
const WORK = process.env.WORK || '/tmp/aws-quick-native-e2e'
const SCRIPT = process.env.SCRIPT || 'shell'

fs.rmSync(WORK, { recursive: true, force: true })
fs.mkdirSync(WORK, { recursive: true })

const byName = new Map(CORE_TOOLS.map((t) => [t.name, t]))
const tools = CORE_TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }))

function execute(name, args) {
  // File tools may only touch plain names inside the scratch directory.
  const filePath = (v) => {
    const base = path.basename(String(v || ''))
    if (!base || base === '.' || base === '..' || base.includes('..') || base.startsWith('.')) return null
    return path.join(WORK, base)
  }
  const target = filePath(args.file_path)
  try {
    switch (name) {
      case 'Bash':
        return { out: execFileSync('/bin/bash', ['-lc', String(args.command || '')], { cwd: WORK, encoding: 'utf8', timeout: 20_000 }).slice(0, 4000) }
      case 'Read':
        if (!target) return { error: 'path outside the scratch directory' }
        return { out: fs.readFileSync(target, 'utf8').slice(0, 4000) }
      case 'Write':
        if (!target) return { error: 'path outside the scratch directory' }
        fs.writeFileSync(target, String(args.content ?? ''))
        return { out: `wrote ${path.basename(target)}` }
      case 'Edit': {
        if (!target) return { error: 'path outside the scratch directory' }
        const cur = fs.readFileSync(target, 'utf8')
        if (!cur.includes(args.old_string)) return { error: 'old_string not found' }
        fs.writeFileSync(target, cur.replace(args.old_string, args.new_string))
        return { out: 'edited' }
      }
      case 'Glob':
        return { out: fs.readdirSync(WORK).join('\n') }
      case 'Grep': {
        const re = new RegExp(String(args.pattern || '.'), 'g')
        const hits = []
        for (const f of fs.readdirSync(WORK)) {
          const lines = fs.readFileSync(path.join(WORK, f), 'utf8').split('\n')
          lines.forEach((l, i) => { if (re.test(l)) hits.push(`${f}:${i + 1}:${l}`) })
          re.lastIndex = 0
        }
        return { out: hits.join('\n').slice(0, 4000) }
      }
      default:
        return { error: `client cannot execute ${name}` }
    }
  } catch (e) {
    return { error: String(e?.message ?? e).slice(0, 300) }
  }
}

const SCRIPTS = {
  shell: 'Use the Bash tool to run the command `echo NATIVE_OK_$((6*7))` in the working directory, then tell me exactly what it printed.',
  write: `In the working directory ${WORK}: use the Write tool to create a file named answer.txt containing the single line "first draft". Then use the Edit tool to change "first draft" to "final answer" in that same file. Then use the Read tool to read answer.txt and tell me its exact contents. Use the client tools for every step; do not paste the contents without reading the file.`,
  multi: `In the working directory ${WORK}: use the Write tool to create notes.txt with the lines "alpha" and "beta" on separate lines. Then use the Grep tool to search notes.txt for the pattern "beta". Then use the Bash tool to run \`wc -l notes.txt\`. Finally tell me the grep hit and the line count.`,
}

const messages = [
  { role: 'system', content: 'You are a coding agent running on the user\'s machine. You have file and shell tools that execute on that machine. Use them to do the work; never claim to have run something you did not run.' },
  { role: 'user', content: SCRIPTS[SCRIPT] },
]

const maxSteps = Number(process.env.MAX_STEPS || 8)
let step = 0
let finalText = ''
const usedTools = []
for (; step < maxSteps; step++) {
  const t0 = Date.now()
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, tools, tool_choice: 'auto', stream: false }),
    signal: AbortSignal.timeout(400_000),
  })
  const raw = await res.text()
  let data
  try { data = JSON.parse(raw) } catch {
    console.log(`step ${step} HTTP ${res.status} non-JSON body head:`, raw.slice(0, 200))
    break
  }
  if (!res.ok) {
    console.log(`step ${step} HTTP ${res.status} error:`, String(data?.error?.message ?? '').slice(0, 200))
    break
  }
  const msg = data.choices?.[0]?.message ?? {}
  const calls = msg.tool_calls ?? []
  console.log(`step ${step} HTTP ${res.status} ${Date.now() - t0} ms finish=${data.choices?.[0]?.finish_reason} text="${String(msg.content ?? '').replace(/\s+/g, ' ').slice(0, 200)}" calls=${calls.length}`)
  messages.push({ role: 'assistant', content: msg.content ?? '', ...(calls.length ? { tool_calls: calls } : {}) })
  if (!calls.length) { finalText = String(msg.content ?? ''); break }
  for (const c of calls) {
    const name = c.function?.name
    let args = {}
    try { args = JSON.parse(c.function?.arguments || '{}') } catch {}
    const r = execute(name, args)
    usedTools.push(name)
    console.log(`  tool ${name} args=${JSON.stringify(args).slice(0, 140)} -> ${JSON.stringify(r).slice(0, 160)}`)
    messages.push({ role: 'tool', tool_call_id: c.id, content: r.error ? `Error: ${r.error}` : r.out })
  }
}

const files = fs.readdirSync(WORK)
console.log('RESULT', JSON.stringify({ script: SCRIPT, steps: step + 1, usedTools, files, finalText: finalText.replace(/\s+/g, ' ').slice(0, 400) }))
for (const f of files) console.log(`FILE ${f}:`, JSON.stringify(fs.readFileSync(path.join(WORK, f), 'utf8').slice(0, 200)))
void byName
