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
let qm: ((args: string[], on?: string) => RunResult) | null
let terminals: LinkTerminal[]
let machines: string[]
let mapText: string | null
let mapMtime: number
let now: number
beforeEach(() => {
  calls = []
  qm = null
  terminals = []
  machines = ['']
  mapText = null
  mapMtime = 1
  delete process.env.WHERDR_BEADS_MACHINES_FILE
  now = 1_000_000
  setBeadsDeps({
    now: () => now,
    inventory: async () => ({ terminals, machines }),
    readFile: async () => { if (mapText === null) throw Object.assign(new Error('no file'), { code: 'ENOENT' }); return { text: mapText, mtime: mapMtime } },
    run: async (cmd, args, _t, on) => {
      calls.push(on ? [`${cmd}@${on}`, ...args] : [cmd, ...args])
      if (cmd === 'quartermaster') return qm ? qm(args, on) : { code: 127, stdout: '', stderr: 'quartermaster: not found' }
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
    expect(calls.filter(c => c[0] === 'quartermaster' && c[1] !== 'version')).toEqual([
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

describe('hub mode (WHERDR_BEADS_MACHINES_FILE)', () => {
  const MAP = JSON.stringify({ repos: { web: 'basis', api: 'steak' }, default: 'radar' })
  beforeEach(() => {
    process.env.WHERDR_BEADS_MACHINES_FILE = '/hub/machines.json'
    mapText = MAP
    machines = ['', 'basis', 'steak']
    qm = (args, on) => (args[0] === 'version' ? (on ? ok('0.7.0') : { code: 127, stdout: '', stderr: 'not here' }) : ok(`${args[0]} ok on ${on}`))
  })

  it('links agents on every machine, with their machine', async () => {
    terminals = [{ pane: 'steak~s1:p2', machine: 'steak', name: 'x', cwd: '/w', labels: { 'qm.bead': 'demo-jbq.2', 'qm.branch': 'qm/demo-jbq-2-ship' }, agent: 'claude' }]
    const l = await beadsList()
    expect(l.agents).toEqual({ 'demo-jbq.2': 'steak~s1:p2' })
    expect(l.agentMachines).toEqual({ 'demo-jbq.2': 'steak' })
    expect(l.machines).toEqual(['', 'basis', 'steak'])
  })

  it('runs quartermaster on the agent\'s machine first, then the repo\'s, then the default', async () => {
    terminals = [{ pane: 'steak~s1:p2', machine: 'steak', name: '', cwd: '/w', labels: { 'qm.bead': 'demo-jbq.2' }, agent: 'claude' }]
    await beadQuartermaster('demo-jbq.2', 'resume') // agent on steak, repo web (basis)
    await beadQuartermaster('demo-jbq.1', 'dispatch') // repo:web -> basis
    await beadQuartermaster('demo-fug', 'dispatch') // no repo -> default radar
    expect(calls.filter(c => c[0]!.startsWith('quartermaster') && c[1] !== 'version')).toEqual([
      ['quartermaster@steak', 'resume', 'demo-jbq.2'],
      ['quartermaster@basis', 'dispatch', 'demo-jbq.1'],
      ['quartermaster@radar', 'dispatch', 'demo-fug'],
    ])
    expect(calls.some(c => c[0] === 'quartermaster')).toBe(false) // never on the hub
  })

  it('says where in the sheet, or why nowhere', async () => {
    expect((await beadShow('demo-jbq.2')).qm).toEqual({ machine: 'basis', via: 'repo' })
    mapText = JSON.stringify({ repos: { web: 'basis' }, default: null })
    mapMtime = 2
    const d = await beadShow('demo-jbq')
    expect(d.qm).toEqual({ machine: 'basis', via: 'repo' })
    // A bead with no repo and no default: hidden, with why.
    setBeadsDeps({ now: () => now, inventory: async () => ({ terminals: [], machines }), readFile: async () => ({ text: JSON.stringify({ repos: {}, default: null }), mtime: 3 }),
      run: async (cmd, args, _t, on) => (cmd === 'quartermaster' ? ok('0.7.0') : args[0] === 'show' ? ok(rec('show-child.json').replace('"repo:web"', '"area:x"')) : args[0] === 'list' ? ok('[]') : ok('')) })
    const none = await beadShow('demo-jbq.2')
    expect(none.qm).toEqual({ machine: null, reason: 'This bead has no repo: label, and there is no default machine' })
    expect(none.offers).toEqual({ dispatch: false, resume: false, resolve: false })
    await expect(beadQuartermaster('demo-jbq.2', 'dispatch')).rejects.toThrow('no default machine')
  })

  it('a machine where quartermaster does not answer gets no buttons', async () => {
    qm = () => ({ code: 255, stdout: '', stderr: 'basis: herdr-core: unavailable' })
    const d = await beadShow('demo-jbq.2')
    expect(d.qm).toEqual({ machine: null, reason: 'quartermaster does not answer on basis' })
    expect(d.offers.dispatch).toBe(false)
  })

  it('an unreadable file shows its error and routes nowhere', async () => {
    mapText = null
    const l = await beadsList(true)
    expect(l.error).toBe('machines file: ENOENT')
    expect((await beadShow('demo-jbq.2')).qm.machine).toBeNull()
  })
})
