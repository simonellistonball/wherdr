// shared/beads.ts (homelab fork, plugins/beads): bd 1.3.2's output parsed
// (tests/recordings/beads-1.3.2), the tree by real parent, the blocks graph in
// layers, the agent at work on a bead from hc terminal labels, and mentions.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  type LinkTerminal, DEFAULT_LABEL_KEYS, beadAgents, beadMentions, blockGraph, buildTree, cleanLabels, groupOfStatus, labelKeys,
  beadAgentRefs, labelsArgs, noteArgs, onBeadBranch, parseMachinesMap, qmPlace, parseBeadDetails, parseBeadLists, parseReady, parseWhere, qmOffers,
} from '../shared/beads'

const rec = (f: string) => readFileSync(new URL(`./recordings/beads-1.3.2/${f}`, import.meta.url), 'utf8')

describe('parse', () => {
  it('reads the list: groups, repo label, open blockers, card line', () => {
    const beads = parseBeadLists(rec('list.json'), rec('list-closed.json'))
    expect(beads.map(b => [b.id, b.group])).toEqual([['demo-are', 'working'], ['demo-64h', 'needs'], ['demo-fha', 'todo'], ['demo-8tu', 'todo'], ['demo-acy', 'done']])
    const fha = beads.find(b => b.id === 'demo-fha')!
    expect(fha).toMatchObject({ repo: 'web', blockers: ['demo-8tu'], waitsFor: ['demo-8tu'], msg: 'Changelog drafted', parent: '' })
    expect(beads.find(b => b.id === 'demo-are')!.msg).toBe('claude is on it')
    expect(beads.find(b => b.id === 'demo-acy')).toMatchObject({ msg: 'Merged in https://github.com/example/demo/pull/7' })
  })
  it('reads the real parent from `parent` and parent-child dependencies', () => {
    const beads = parseBeadLists(rec('list-tree.json'), rec('list-tree-closed.json'))
    const parents = Object.fromEntries(beads.map(b => [b.id, b.parent]))
    expect(parents).toMatchObject({ 'demo-jbq': '', 'demo-jbq.1': 'demo-jbq', 'demo-jbq.2': 'demo-jbq', 'demo-jbq.3': 'demo-jbq', 'demo-jbq.1.1': 'demo-jbq.1', 'demo-fug': '' })
    // parent-child is not a blocker.
    expect(beads.find(b => b.id === 'demo-jbq.2')!.waitsFor).toEqual(['demo-jbq.1'])
    expect(beads.find(b => b.id === 'demo-jbq.1.1')!.blockers).toEqual([])
    const noParentField = JSON.parse(rec('list-tree.json')).map((b: Record<string, unknown>) => { const { parent: _p, ...rest } = b; return rest })
    expect(parseBeadLists(JSON.stringify(noParentField)).find(b => b.id === 'demo-jbq.1.1')!.parent).toBe('demo-jbq.1')
  })
  it('reads bd ready, show and comments, and where', () => {
    expect(parseReady(rec('ready.json'))).toEqual(['demo-jbq', 'demo-jbq.1', 'demo-jbq.1.1'])
    const d = parseBeadDetails(rec('show-child.json'), rec('comments-child.json'))
    expect(d).toMatchObject({ id: 'demo-jbq.2', parent: 'demo-jbq', notes: 'Changelog drafted', waitsFor: ['demo-jbq.1'] })
    expect(d.comments).toMatchObject([{ author: 'alice', text: 'Waiting on CI' }])
    expect(parseWhere(rec('where-tree.txt'))).toEqual({ db: '/home/user/demo-tree/.beads', prefix: 'demo' })
    expect(() => parseBeadLists('{"x":1}')).toThrow('not a list')
  })
  it('groups statuses', () => {
    expect(['needs_me', 'blocked', 'in_progress', 'hooked', 'open', 'deferred', 'closed'].map(groupOfStatus)).toEqual(['needs', 'needs', 'working', 'working', 'todo', 'todo', 'done'])
  })
})

describe('commands', () => {
  it('passes every value after its flag or after --', () => {
    expect(labelsArgs('demo-a', ['x'], ['y'])).toEqual(['update', '--add-label=x', '--remove-label=y', '--', 'demo-a'])
    expect(noteArgs('demo-a', '--force')).toEqual(['update', '--append-notes=--force', '--', 'demo-a'])
    expect(cleanLabels(['a', 'a', ' b '])).toEqual(['a', 'b'])
    expect(cleanLabels(['a,b'])).toBeNull()
  })
})

describe('tree', () => {
  it('nests by real parent, counts progress, closed children last', () => {
    const roots = buildTree(parseBeadLists(rec('list-tree.json'), rec('list-tree-closed.json')))
    expect(roots.map(r => r.bead.id)).toEqual(['demo-fug', 'demo-jbq'])
    const epic = roots[1]!
    expect(epic.children.map(c => c.bead.id)).toEqual(['demo-jbq.1', 'demo-jbq.2', 'demo-jbq.3'])
    expect([epic.open, epic.closed]).toEqual([2, 1])
    expect(epic.children[0]!.children.map(c => c.bead.id)).toEqual(['demo-jbq.1.1'])
  })
  it('makes roots of orphans and of parent loops', () => {
    const beads = parseBeadLists(JSON.stringify([
      { id: 'x-a', status: 'open', parent: 'x-b' }, { id: 'x-b', status: 'open', parent: 'x-a' }, { id: 'x-c', status: 'open', parent: 'x-gone' },
    ]))
    expect(buildTree(beads).map(r => r.bead.id).sort()).toEqual(['x-a', 'x-b', 'x-c'])
  })
})

describe('graph', () => {
  const beads = parseBeadLists(rec('list-tree.json'), rec('list-tree-closed.json'))
  it('layers all open work by blocks: layer 0 can start', () => {
    const g = blockGraph(beads)
    const layer = Object.fromEntries(g.nodes.map(n => [n.id, n.layer]))
    expect(layer).toMatchObject({ 'demo-jbq.1': 0, 'demo-jbq.2': 1, 'demo-fug': 0 })
    expect(layer['demo-jbq.3']).toBeUndefined() // closed
    expect(g.edges).toEqual([{ from: 'demo-jbq.1', to: 'demo-jbq.2' }])
    expect(g.layers).toBe(2)
  })
  it('scopes to an epic\'s open descendants, or a leaf\'s chain', () => {
    expect(blockGraph(beads, 'demo-jbq').nodes.map(n => n.id).sort()).toEqual(['demo-jbq.1', 'demo-jbq.1.1', 'demo-jbq.2'])
    expect(blockGraph(beads, 'demo-jbq.2').nodes.map(n => n.id).sort()).toEqual(['demo-jbq.1', 'demo-jbq.2'])
  })
  it('survives a cycle', () => {
    const cyc = parseBeadLists(JSON.stringify([
      { id: 'x-a', status: 'open', dependencies: [{ depends_on_id: 'x-b', type: 'blocks' }] },
      { id: 'x-b', status: 'open', dependencies: [{ depends_on_id: 'x-a', type: 'blocks' }] },
    ]))
    expect(blockGraph(cyc).nodes).toHaveLength(2)
  })
})

describe('agents and mentions', () => {
  const t = (pane: string, o: Partial<LinkTerminal>): LinkTerminal => ({ pane, name: '', cwd: '/home/u', labels: {}, agent: 'claude', ...o })
  it('finds the agent by bead label first, then branch/worktree label, name, folder', () => {
    const terms = [
      t('p1', { cwd: '/w/tj/hub-ab-7-fix' }),
      t('p2', { name: 'hub-ab' }),
      t('p3', { labels: { bead: 'hub-cd' } }),
      t('p4', { labels: { worktree: '/w/hub-cd-x' } }),
      t('p5', { labels: { branch: 'tj/hub-ef-thing' } }),
      t('p6', { labels: { bead: 'hub-zz' }, cwd: '/w/hub-ef' }),
    ]
    expect(beadAgents(['hub-ab', 'hub-ab.7', 'hub-cd', 'hub-ef', 'hub-none'], terms)).toEqual({ 'hub-ab': 'p2', 'hub-ab.7': 'p1', 'hub-cd': 'p3', 'hub-ef': 'p5' })
    expect(beadAgents(['hub-cd'], [t('p9', { labels: { 'qm.issue': 'hub-cd' } })], { ...DEFAULT_LABEL_KEYS, bead: labelKeys('qm.issue', []) })).toEqual({ 'hub-cd': 'p9' })
    expect(onBeadBranch('hub-ab-7-x', 'hub-ab')).toBe(false)
  })
  it('names known ids only, not inside paths or branches', () => {
    const known = new Set(['hub-ab.7', 'hub-cd'])
    expect(beadMentions('Done hub-ab.7. Next: hub-cd, tj/hub-cd-x, hub-cd/x, self-hosted', known).map(m => m.id)).toEqual(['hub-ab.7', 'hub-cd'])
  })
  it('offers quartermaster\'s actions by state', () => {
    expect(qmOffers({ group: 'todo', status: 'open', type: 'task' }, null, true)).toEqual({ dispatch: true, resume: false, resolve: false })
    expect(qmOffers({ group: 'working', status: 'in_progress', type: 'task' }, null, true)).toEqual({ dispatch: false, resume: true, resolve: false })
    expect(qmOffers({ group: 'working', status: 'in_progress', type: 'task' }, 'p1', true).resume).toBe(false)
    expect(qmOffers({ group: 'done', status: 'closed', type: 'task' }, null, true).resolve).toBe(true)
    expect(qmOffers({ group: 'todo', status: 'open', type: 'task' }, null, false).dispatch).toBe(false)
  })
})

describe('hub mode', () => {
  it('links agents across machines by qm.* labels', () => {
    const terms: LinkTerminal[] = [
      { pane: 'basis~s1:p1', machine: 'basis', name: '', cwd: '/w', labels: { 'qm.bead': 'hub-ab.7', 'qm.branch': 'qm/hub-ab-7-x' }, agent: 'claude' },
      { pane: 'steak~s2:p4', machine: 'steak', name: '', cwd: '/w', labels: { 'qm.worktree': '/home/dev/wt/hub-cd-fix' }, agent: 'codex' },
    ]
    expect(beadAgentRefs(['hub-ab.7', 'hub-ab', 'hub-cd'], terms)).toEqual({ 'hub-ab.7': { pane: 'basis~s1:p1', machine: 'basis' }, 'hub-cd': { pane: 'steak~s2:p4', machine: 'steak' } })
  })
  it('reads the machines file, dropping bad entries', () => {
    expect(parseMachinesMap('{"repos":{"web":"basis","bad name":"x","api":"no/slash"},"default":"radar"}')).toEqual({ repos: { web: 'basis' }, default: 'radar' })
    expect(parseMachinesMap('{"repos":{}}').default).toBeNull()
    expect(() => parseMachinesMap('[')).toThrow('not JSON')
  })
  it('routes: agent machine, repo, default, none; local without a map', () => {
    const map = { repos: { web: 'basis' }, default: 'radar' }
    expect(qmPlace({ repo: 'web' }, null, null)).toEqual({ machine: '', via: 'local' })
    expect(qmPlace({ repo: 'web' }, 'steak', map)).toEqual({ machine: 'steak', via: 'agent' })
    expect(qmPlace({ repo: 'web' }, null, map)).toEqual({ machine: 'basis', via: 'repo' })
    expect(qmPlace({ repo: 'maps' }, null, map)).toEqual({ machine: 'radar', via: 'default' })
    expect(qmPlace({ repo: 'maps' }, null, { repos: {}, default: null })).toEqual({ machine: null, reason: 'No machine runs quartermaster for repo maps' })
  })
})
