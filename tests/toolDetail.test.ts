// A tool call expanded in the conversation: shared/toolDetail.ts, and its
// re-read from a transcript (server/utils/transcripts.ts toolCall).
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DETAIL_MAX, claudeToolDetail, codexToolDetail, editLines } from '../shared/toolDetail'
import { createTranscripts, parseLines } from '../server/utils/transcripts'
import { signInAgain } from '../app/utils/requestGuards'

const j = (o: unknown) => JSON.stringify(o)

describe('claudeToolDetail', () => {
  it('reads a command, its description and its output', () => {
    const d = claudeToolDetail('Bash', { command: 'ls -la', description: 'List files' }, { content: [{ type: 'text', text: '\x1b[1mtotal 0\x1b[0m' }] })
    expect(d).toMatchObject({ name: 'Bash', command: 'ls -la', description: 'List files', output: 'total 0', error: false, clipped: false })
  })
  it('reads edits, writes and failures', () => {
    expect(claudeToolDetail('Edit', { file_path: '/a.ts', old_string: 'a', new_string: 'b' }, { content: 'ok' }).edits).toEqual([{ old: 'a', new: 'b' }])
    expect(claudeToolDetail('MultiEdit', { file_path: '/a.ts', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q' }] }, null).edits).toHaveLength(2)
    expect(claudeToolDetail('Write', { file_path: '/b.md', content: '# Hi' }, null)).toMatchObject({ path: '/b.md', content: '# Hi', output: null })
    expect(claudeToolDetail('Bash', { command: 'false' }, { content: 'Exit code 1', is_error: true }).error).toBe(true)
  })
  it('shows any other tool’s input as JSON, and bounds every text', () => {
    expect(claudeToolDetail('WebFetch', { url: 'https://example.com' }, null).input).toContain('"url": "https://example.com"')
    const d = claudeToolDetail('Bash', { command: 'x' }, { content: 'y'.repeat(DETAIL_MAX + 10) })
    expect(d.clipped).toBe(true)
    expect(d.output!.length).toBeLessThan(DETAIL_MAX + 5)
  })
})

describe('codexToolDetail', () => {
  it('reads a shell call and its exit code', () => {
    const d = codexToolDetail({ type: 'function_call', name: 'shell', arguments: '{"command":["bash","-lc","ls"]}' }, { output: '{"output":"boom","metadata":{"exit_code":2}}' })
    expect(d).toMatchObject({ command: 'bash -lc ls', output: 'boom', error: true })
  })
  it('reads an apply_patch as a patch', () => {
    expect(codexToolDetail({ type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' }, null).patch).toContain('Begin Patch')
  })
})

describe('editLines', () => {
  it('keeps shared lines as context around what changed', () => {
    expect(editLines({ old: 'a\nb\nc\nd', new: 'a\nB\nc\nd' }, 1)).toEqual([
      { k: ' ', text: 'a' }, { k: '-', text: 'b' }, { k: '+', text: 'B' }, { k: ' ', text: 'c' },
    ])
    expect(editLines({ old: '', new: 'new' })).toEqual([{ k: '+', text: 'new' }])
  })
})

describe('tool calls in a transcript', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'hw-tools-'))
  const dir = path.join(home, '.claude/projects/-home-x')
  mkdirSync(dir, { recursive: true })
  const lines = [
    j({ type: 'assistant', timestamp: 't', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi', description: 'Say hi' } }] } }),
    j({ type: 'user', timestamp: 't', message: { content: [{ type: 'text', text: 'noise' }] } }),
    j({ type: 'user', timestamp: 't', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi' }] } }),
    j({ type: 'assistant', timestamp: 't', message: { content: [{ type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: '/a', old_string: '1', new_string: '2' } }] } }),
  ]
  writeFileSync(path.join(dir, 'sess-1.jsonl'), lines.join('\n') + '\n')
  const t = createTranscripts({ home, herdr: async () => { throw new Error('no Herdr') } })
  const pane = { id: 'w1:p1', agent: 'claude', cwd: '/home/x', agentSession: 'sess-1' }

  it('gives each tool item where to read it again', () => {
    const items = parseLines(lines.join('\n'), 'claude', 0).filter(i => i.role === 'tool')
    expect(items.map(i => i.call?.id)).toEqual(['toolu_1', 'toolu_2'])
    expect(items[0]!.call!.line).toBe(`0:${Buffer.byteLength(lines[0]!)}`)
  })
  it('re-reads the call and finds its result further down; a running one has none yet', async () => {
    const r = await t.chat(pane, {})
    const [bash, edit] = r.items!.filter(i => i.role === 'tool')
    expect(await t.toolCall(pane, r.file!, bash!.call!.line, bash!.call!.id)).toMatchObject({ command: 'echo hi', description: 'Say hi', output: 'hi' })
    expect(await t.toolCall(pane, r.file!, edit!.call!.line, edit!.call!.id)).toMatchObject({ edits: [{ old: '1', new: '2' }], output: null })
  })
  it('refuses another file, a wrong id or a bad position', async () => {
    const r = await t.chat(pane, {})
    const bash = r.items!.find(i => i.role === 'tool')!
    expect(await t.toolCall(pane, 'other.jsonl', bash.call!.line, bash.call!.id)).toBeNull()
    expect(await t.toolCall(pane, r.file!, bash.call!.line, 'toolu_9')).toBeNull()
    expect(await t.toolCall(pane, r.file!, '../x', bash.call!.id)).toBeNull()
  })
})

describe('signInAgain', () => {
  it('reloads at most once a minute', () => {
    let reloads = 0
    const reload = () => { reloads++ }
    sessionStorage.removeItem('wherdr:auth-reload-at')
    expect(signInAgain(1_000_000, reload)).toBe(true)
    expect(signInAgain(1_030_000, reload)).toBe(false)
    expect(signInAgain(1_061_000, reload)).toBe(true)
    expect(reloads).toBe(2)
  })
})
