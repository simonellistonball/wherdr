// A tool call opened in the conversation (GET /api/chat/tool): what the agent
// asked for and what came back, read again from the transcript only when a
// tool line is expanded (the conversation's own reads carry one line each).
//
// Claude Code: a `tool_use` part (`input`) and, on a later line, its
// `tool_result` (`content`, `is_error`). Codex: a `function_call` (JSON
// `arguments`) or `custom_tool_call` (`input`, apply_patch's patch), then its
// `*_output`. Every text is bounded (DETAIL_MAX): `clipped` says one was cut.
// Pure functions, tested in tests/toolDetail.test.ts.

export interface ToolEdit { old: string, new: string }
export interface ToolDetail {
  name: string
  // A shell command, and the agent's words for it (Bash `description`).
  command?: string
  description?: string
  // The file an edit, a write or a read is about.
  path?: string
  // Edit / MultiEdit / NotebookEdit: each replacement.
  edits?: ToolEdit[]
  // Write: the whole new content. Codex apply_patch: its patch text.
  content?: string
  patch?: string
  // Any other tool: its input, as indented JSON.
  input?: string
  // What came back; null while the tool still runs (no result yet).
  output: string | null
  error: boolean
  clipped: boolean
}

// Where to read a tool call again: its line ("start:length") and its id.
export interface ToolCallRef { line: string, id: string }

export const DETAIL_MAX = 20_000
type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

function bounded() {
  let clipped = false
  const cut = (v: unknown, max = DETAIL_MAX): string => {
    const s = typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)
    if (s.length <= max) return s
    clipped = true
    return `${s.slice(0, max)}\n…`
  }
  return { cut, clipped: () => clipped }
}
const pretty = (v: unknown) => { try { return JSON.stringify(v, null, 2) } catch { return String(v) } }
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g // eslint-disable-line no-control-regex

// A tool_result's content: a string, or text parts (images are shown apart).
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(p => (p && p.type === 'text' && typeof p.text === 'string' ? p.text : p && p.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n')
}

// Claude Code's tool_use `input`, and its tool_result (null: still running).
export function claudeToolDetail(name: string, input: unknown, result: { content: unknown, is_error?: unknown } | null): ToolDetail {
  const i: Json = input && typeof input === 'object' ? input as Json : {}
  const b = bounded()
  const d: ToolDetail = { name, output: null, error: false, clipped: false }
  switch (name) {
    case 'Bash':
      d.command = b.cut(i.command)
      if (typeof i.description === 'string' && i.description) d.description = b.cut(i.description, 300)
      break
    case 'Edit':
      d.path = b.cut(i.file_path, 500)
      d.edits = [{ old: b.cut(i.old_string), new: b.cut(i.new_string) }]
      break
    case 'MultiEdit':
      d.path = b.cut(i.file_path, 500)
      d.edits = (Array.isArray(i.edits) ? i.edits : []).slice(0, 50).map((e: Json) => ({ old: b.cut(e?.old_string), new: b.cut(e?.new_string) }))
      break
    case 'NotebookEdit':
      d.path = b.cut(i.notebook_path, 500)
      d.edits = [{ old: '', new: b.cut(i.new_source) }]
      break
    case 'Write':
      d.path = b.cut(i.file_path, 500)
      d.content = b.cut(i.content)
      break
    case 'Read':
      d.path = b.cut(i.file_path, 500)
      break
    default:
      d.input = b.cut(pretty(i))
  }
  if (result) {
    d.output = b.cut(resultText(result.content).replace(ANSI, ''))
    d.error = result.is_error === true
  }
  d.clipped = b.clipped()
  return d
}

// A Codex call (`function_call`, `custom_tool_call`, `local_shell_call`) and
// its output item (null: still running).
export function codexToolDetail(call: Json, output: Json | null): ToolDetail {
  const b = bounded()
  const name = typeof call.name === 'string' && call.name ? call.name : 'shell'
  const d: ToolDetail = { name, output: null, error: false, clipped: false }
  if (call.type === 'custom_tool_call') {
    const s = String(call.input ?? '')
    if (name === 'apply_patch' || /^\*\*\* Begin Patch/m.test(s)) d.patch = b.cut(s)
    else d.input = b.cut(s)
  } else {
    let a: Json | null = null
    if (typeof call.arguments === 'string') { try { a = JSON.parse(call.arguments) } catch { a = null } }
    else if (call.action && typeof call.action === 'object') a = call.action
    const cmd = a ? (Array.isArray(a.command) ? a.command.join(' ') : a.cmd || a.command) : null
    if (typeof cmd === 'string' && cmd) d.command = b.cut(cmd)
    else if (a) d.input = b.cut(pretty(a))
    else d.input = b.cut(String(call.arguments ?? ''))
  }
  if (output) {
    const o = output.output
    let text = typeof o === 'string' ? o : Array.isArray(o) ? o.map((p: Json) => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n') : ''
    // function_call_output's `output` is often JSON: {"output": "...", "metadata": {"exit_code": 1}}.
    try {
      const v = JSON.parse(text)
      if (v && typeof v === 'object' && typeof v.output === 'string') {
        text = v.output
        if (typeof v.metadata?.exit_code === 'number' && v.metadata.exit_code !== 0) d.error = true
      }
    } catch { /* plain text */ }
    d.output = b.cut(text.replace(ANSI, ''))
  }
  d.clipped = b.clipped()
  return d
}

// ---------------------------------------------------------------- an edit's lines
// A replacement as lines: the lines both sides share at the start and end
// stay as context, the rest is removed then added. Enough for an edit's
// old/new strings, without a full diff algorithm.
export type DiffLine = { k: ' ' | '-' | '+', text: string }
export function editLines(e: ToolEdit, context = 2): DiffLine[] {
  const a = e.old ? e.old.split('\n') : []
  const b = e.new ? e.new.split('\n') : []
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const out: DiffLine[] = []
  for (const text of a.slice(Math.max(0, head - context), head)) out.push({ k: ' ', text })
  for (const text of a.slice(head, a.length - tail)) out.push({ k: '-', text })
  for (const text of b.slice(head, b.length - tail)) out.push({ k: '+', text })
  for (const text of a.slice(a.length - tail, Math.min(a.length, a.length - tail + context))) out.push({ k: ' ', text })
  return out
}
