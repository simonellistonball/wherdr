// server/utils/beads.ts (homelab fork): bd and quartermaster replaced by
// recorded output (tests/recordings/beads-1.3.2) and herdr-core's terminals by
// a list: what runs, what is cached, what the plugin is told.
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import type { LinkTerminal } from '../shared/beads'
import { type RunResult, beadEdit, beadQuartermaster, beadShow, beadsList, parseBeadsEnv, qmCommand, setBeadsDeps } from '../server/utils/beads'

const rec = (f: string) => readFileSync(new URL(`./recordings/beads-1.3.2/${f}`, import.meta.url), 'utf8')
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' })

let calls: string[][]
let qm: ((args: string[]) => RunResult) | null
let terminals: LinkTerminal[]
let now: number
beforeEach(() => {
  calls = []
  qm = null
  terminals = []
  now = 1_000_000
  setBeadsDeps({
    now: () => now,
    terminals: async () => terminals,
    run: async (cmd, args) => {
      calls.push([cmd, ...args])
      if (cmd === 'quartermaster') return qm ? qm(args) : { code: 127, stdout: '', stderr: 'quartermaster: not found' }
      if (args[0] === 'where') return ok(rec('where-tree.txt'))
      if (args[0] === 'ready') return ok(rec('ready.json'))
      if (args[0] === 'list') return ok(rec(args.includes('--status=closed') ? 'list-tree-closed.json' : 'list-tree.json'))
      if (args[0] === 'show') return ok(rec(args.at(-1) === 'demo-jbq' ? 'show-epic.json' : 'show-child.json'))
      if (args[0] === 'comments') return ok(rec('comments-child.json'))
      if (args[0] === 'update' || args[0] === 'comment' || args[0] === 'close' || args[0] === 'reopen') return ok(`✓ ${args[0]}`)
      return { code: 1, stdout: '', stderr: `unknown ${args[0]}` }
    },
  })
})

describe('the list', () => {
  it('reads the hub, ready, agents, and caches it', async () => {
    terminals = [{ pane: 'w1:p3', name: 'demo-jbq-1', cwd: '/w', labels: {}, agent: 'claude' }]
    const l = await beadsList()
    expect(l).toMatchObject({ ok: true, prefix: 'demo', ready: ['demo-jbq', 'demo-jbq.1', 'demo-jbq.1.1'], agents: { 'demo-jbq.1': 'w1:p3' }, quartermaster: false })
    expect(l.beads).toHaveLength(6)
    const n = calls.length
    await beadsList()
    expect(calls.length).toBe(n)
    await beadsList(true)
    expect(calls.length).toBeGreaterThan(n)
  })
  it('keeps the last list, with the error, when bd fails', async () => {
    await beadsList()
    setBeadsDeps({ now: () => now, run: async () => ({ code: 1, stdout: '', stderr: 'Error: dolt server unreachable' }) })
    const l = await beadsList(true)
    expect(l.error).toBe('Error: dolt server unreachable')
  })
})

describe('one bead', () => {
  it('shows it with its agent and quartermaster\'s offers', async () => {
    qm = () => ok('quartermaster 0.7.0')
    const d = await beadShow('demo-jbq.2')
    expect(d).toMatchObject({ id: 'demo-jbq.2', parent: 'demo-jbq', agent: null, offers: { dispatch: true, resume: false, resolve: false } })
    expect(d.comments).toHaveLength(1)
    await expect(beadShow('--help')).rejects.toThrow('Invalid bead id')
  })
  it('edits labels, notes, comments, close and reopen through bd', async () => {
    await beadEdit('demo-jbq.2', { action: 'labels', add: ['ui'], remove: ['old'] })
    await beadEdit('demo-jbq.2', { action: 'note', text: 'hi' })
    await beadEdit('demo-jbq.2', { action: 'comment', text: '--x' })
    await beadEdit('demo-jbq.2', { action: 'close' })
    expect(calls).toEqual([
      ['bd', 'update', '--add-label=ui', '--remove-label=old', '--', 'demo-jbq.2'],
      ['bd', 'update', '--append-notes=hi', '--', 'demo-jbq.2'],
      ['bd', 'comment', '--', 'demo-jbq.2', '--x'],
      ['bd', 'close', '--reason=Closed from wherdr', '--', 'demo-jbq.2'],
    ])
    await expect(beadEdit('demo-jbq.2', { action: 'labels', add: ['a,b'] })).rejects.toThrow('Invalid label')
    await expect(beadEdit('demo-jbq.2', { action: 'drop' })).rejects.toThrow('Unknown action')
  })
})

describe('quartermaster', () => {
  it('dispatches, resumes and resolves; its refusal is the answer', async () => {
    qm = args => (args[0] === 'version' ? ok('0.7.0') : args[0] === 'resolve' && !args.includes('--force') ? { code: 1, stdout: '', stderr: 'Error: worktree has changes' } : ok(`${args[0]} done`))
    expect((await beadQuartermaster('demo-jbq.2', 'dispatch', { agent: 'codex' })).msg).toBe('dispatch done')
    await beadQuartermaster('demo-jbq.2', 'resume')
    await expect(beadQuartermaster('demo-jbq.3', 'resolve')).rejects.toThrow('worktree has changes')
    await beadQuartermaster('demo-jbq.3', 'resolve', { force: true })
    expect(calls.filter(c => c[1] !== 'version')).toEqual([
      ['quartermaster', 'dispatch', 'demo-jbq.2', '--agent', 'codex'],
      ['quartermaster', 'resume', 'demo-jbq.2'],
      ['quartermaster', 'resolve', 'demo-jbq.3'],
      ['quartermaster', 'resolve', 'demo-jbq.3', '--force'],
    ])
    await expect(beadQuartermaster('demo-jbq.2', 'dispatch', { agent: 'gemini' })).rejects.toThrow('not gemini')
  })
  it('refuses without quartermaster, and WHERDR_QUARTERMASTER=off turns it off', async () => {
    await expect(beadQuartermaster('demo-jbq.2', 'dispatch')).rejects.toThrow('not available')
    expect(qmCommand('off')).toBeNull()
    expect(qmCommand('/opt/qm/bin/quartermaster')).toBe('/opt/qm/bin/quartermaster')
  })
})

it('reads BEADS_* lines of beads.env only', () => {
  expect(parseBeadsEnv('export BEADS_DIR="/h/.beads"\nPATH=/x\nBEADS_ACTOR=a/b\n')).toEqual({ BEADS_DIR: '/h/.beads', BEADS_ACTOR: 'a/b' })
})
