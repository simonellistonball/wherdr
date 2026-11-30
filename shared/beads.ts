// beads (`bd`, github.com/steveyegge/beads) in wherdr v3 (homelab fork): the
// task system the Beads plugin (plugins/beads) shows instead of wherdr's own
// project management. The server reads the hub (the database BEADS_DIR names)
// with `bd list --json` / `bd show --json` and writes with `bd update`,
// `bd comment`, `bd close`, `bd reopen`; quartermaster dispatches, resumes and
// resolves (server/utils/beads.ts, /api/beads/*).
//
// Pure functions shared by the server and the plugin's bundle, tested in
// tests/beads.test.ts with output recorded from bd 1.3.2
// (tests/recordings/beads-1.3.2). Nothing here trusts bd's output: every
// field is checked and bounded.

// A bead's id: its database's prefix, a dash, a hash, `.n` per child level
// (`hub-ozxp.32`). Never a flag, never a path.
export const BEAD_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,30}-[A-Za-z0-9][A-Za-z0-9.]{0,40}$/
export const isBeadId = (v: unknown): v is string => typeof v === 'string' && BEAD_ID_RE.test(v) && !v.endsWith('.')

// The repo a hub issue belongs to: its `repo:<name>` label.
const REPO_NAME_RE = /^[A-Za-z0-9][\w.-]{0,79}$/
export const REPO_LABEL = 'repo:'
export function repoOfLabels(labels: readonly string[]): string {
  for (const l of labels) {
    if (!l.startsWith(REPO_LABEL)) continue
    const name = l.slice(REPO_LABEL.length).trim()
    if (REPO_NAME_RE.test(name)) return name
  }
  return ''
}

// Board columns. needs_me is the custom "waiting on the human" status.
export type BeadGroup = 'needs' | 'working' | 'todo' | 'done'
export const BEAD_GROUPS: readonly BeadGroup[] = ['needs', 'working', 'todo', 'done']
export function groupOfStatus(status: string): BeadGroup {
  switch (status) {
    case 'needs_me': case 'blocked': return 'needs'
    case 'in_progress': case 'hooked': return 'working'
    case 'closed': return 'done'
    default: return 'todo'
  }
}

// One bead as the plugin shows it.
export interface Bead {
  id: string
  title: string
  status: string
  group: BeadGroup
  priority: number
  type: string
  assignee: string
  labels: string[]
  repo: string
  // The real parent (bd's parent-child dependency, `parent` in list --json).
  parent: string
  // Its `blocks` dependencies (what it waits for), open or not.
  blockers: string[]
  // Open blockers, once the list is known (an open bead that waits).
  waitsFor: string[]
  // One line for the card: the close reason, who works on it, the last note line.
  msg: string
  pr: string
  created: number | null
  updated: number | null
  closed: number | null
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null)
const time = (v: unknown): number | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : null
}
const lastLine = (s: string) => s.split('\n').map(l => l.trim()).filter(Boolean).pop()?.slice(0, 300) || ''
const labelsOf = (v: unknown) => (Array.isArray(v) ? v.filter((l): l is string => typeof l === 'string').map(l => l.slice(0, 200)).slice(0, 50) : [])

// A pull request in `external_ref` (an https link only).
const prLink = (v: unknown) => {
  const u = str(v, 400)
  return /^https:\/\/[^\s"'<>]+$/i.test(u) && /\/pulls?\/\d+/.test(u) ? u : ''
}

// Dependencies of one type: `bd list` gives `depends_on_id` + `type`, `bd show`
// the dependency itself with `id` + `dependency_type`.
export function depsOfType(deps: unknown, self: string, type: string): string[] {
  if (!Array.isArray(deps)) return []
  const out: string[] = []
  for (const d of deps.slice(0, 200)) {
    const o = obj(d)
    if (!o) continue
    if ((str(o.type ?? o.dependency_type, 30) || 'blocks') !== type) continue
    const id = isBeadId(o.depends_on_id) ? o.depends_on_id : isBeadId(o.id) ? o.id : ''
    if (id && id !== self && !out.includes(id)) out.push(id)
  }
  return out
}

export function parseBead(v: unknown): Bead | null {
  const b = obj(v)
  if (!b || !isBeadId(b.id)) return null
  const id = b.id
  const status = str(b.status, 30)
  const group = groupOfStatus(status)
  const labels = labelsOf(b.labels)
  const parent = isBeadId(b.parent) && b.parent !== id ? b.parent : depsOfType(b.dependencies, id, 'parent-child')[0] || ''
  const assignee = str(b.assignee, 120)
  return {
    id, title: str(b.title, 300), status, group,
    priority: typeof b.priority === 'number' && Number.isInteger(b.priority) ? Math.max(0, Math.min(4, b.priority)) : 2,
    type: str(b.issue_type, 30), assignee, labels, repo: repoOfLabels(labels), parent,
    blockers: depsOfType(b.dependencies, id, 'blocks'), waitsFor: [],
    msg: group === 'done' ? str(b.close_reason, 300) : group === 'working' && assignee ? `${assignee} is on it` : lastLine(str(b.notes, 4000)),
    pr: prLink(b.external_ref),
    created: time(b.created_at), updated: time(b.updated_at), closed: time(b.closed_at),
  }
}

export const MAX_BEADS = 1000
// Done is history: the latest closed beads.
export const CLOSED_SHOWN = 50

function parseArray(text: string, what: string): unknown[] {
  let v: unknown
  try { v = JSON.parse(text || '[]') } catch { throw new Error(`${what}: not JSON`) }
  if (v === null) return []
  if (!Array.isArray(v)) throw new Error(`${what}: not a list`)
  return v.slice(0, MAX_BEADS)
}

// `bd list --json` (open) and the closed list: one list, open first, each
// open bead's open blockers filled in (a blocker not among the open beads is done).
export function parseBeadLists(open: string, closed = '[]'): Bead[] {
  const openRows = parseArray(open, 'bd list').map(parseBead).filter((r): r is Bead => r !== null && r.group !== 'done')
  const openIds = new Set(openRows.map(r => r.id))
  for (const r of openRows) r.waitsFor = r.blockers.filter(id => openIds.has(id))
  const closedRows = parseArray(closed, 'bd list').map(parseBead).filter((r): r is Bead => r !== null && r.group === 'done' && !openIds.has(r.id)).slice(0, CLOSED_SHOWN)
  return [...openRows, ...closedRows]
}

// `bd ready --json`: the ids bd itself calls ready (open, nothing open blocking it).
export function parseReady(text: string): string[] {
  try { return parseArray(text, 'bd ready').map(obj).filter(o => o && isBeadId(o.id)).map(o => o!.id as string) } catch { return [] }
}

// `bd show <id> --json` and `bd comments <id> --json`.
export interface BeadComment { author: string, text: string, at: number | null }
export interface BeadDetails extends Bead {
  description: string
  notes: string
  design: string
  acceptance: string
  closeReason: string
  comments: BeadComment[]
  // Blockers with their own title and status (from bd show).
  deps: { id: string, title: string, status: string, type: string }[]
}
export function parseBeadDetails(show: string, comments = ''): BeadDetails {
  let v: unknown
  try { v = JSON.parse(show) } catch { throw new Error('bd show: not JSON') }
  const raw = obj(Array.isArray(v) ? v[0] : v)
  const bead = parseBead(raw)
  if (!raw || !bead) throw new Error('bd show: unexpected reply')
  const deps = (Array.isArray(raw.dependencies) ? raw.dependencies.slice(0, 200) : []).map(obj).filter((d): d is Record<string, unknown> => d !== null && isBeadId(d.id))
    .map(d => ({ id: d.id as string, title: str(d.title, 300), status: str(d.status, 30), type: str(d.dependency_type ?? d.type, 30) || 'blocks' }))
  bead.waitsFor = deps.filter(d => d.type === 'blocks' && d.status !== 'closed').map(d => d.id)
  return {
    ...bead,
    description: str(raw.description, 20000), notes: str(raw.notes, 8000).trim(),
    design: str(raw.design, 8000).trim(), acceptance: str(raw.acceptance_criteria, 8000).trim(),
    closeReason: str(raw.close_reason, 4000).trim(),
    comments: parseComments(comments), deps,
  }
}
export function parseComments(text: string): BeadComment[] {
  if (!text.trim()) return []
  let v: unknown
  try { v = JSON.parse(text) } catch { return [] }
  if (!Array.isArray(v)) return []
  return v.slice(-100).map(obj).filter(Boolean).map(c => ({ author: str(c!.author, 80), text: str(c!.text, 4000).trim(), at: time(c!.created_at) })).filter(c => c.text)
}

// `bd where`: the database folder on its first line, then `prefix: <p>`.
export function parseWhere(stdout: string): { db: string, prefix: string } {
  const first = stdout.split('\n').map(l => l.trim()).find(Boolean) || ''
  return {
    db: first.startsWith('/') && !first.includes('\0') ? first : '',
    prefix: /^\s*prefix:\s*([A-Za-z][\w]{0,30})\s*$/m.exec(stdout)?.[1] || '',
  }
}

// ---------------------------------------------------------------- commands
// Every argument after its flag (`--flag=value`) or after `--`, so no text is read as a flag.
export const listArgs = () => ['list', '--json', '--flat', '--no-pager', `--limit=${MAX_BEADS}`]
export const closedArgs = () => ['list', '--json', '--flat', '--no-pager', '--status=closed', '--sort=closed', `--limit=${CLOSED_SHOWN}`]
export const readyArgs = () => ['ready', '--json', '--brief', '--limit', '0']
export const showArgs = (id: string) => ['show', '--json', '--', id]
export const commentsArgs = (id: string) => ['comments', '--json', '--', id]
export const closeArgs = (id: string) => ['close', '--reason=Closed from wherdr', '--', id]
export const reopenArgs = (id: string) => ['reopen', '--', id]
export const commentArgs = (id: string, text: string) => ['comment', '--', id, text]
export const labelsArgs = (id: string, add: readonly string[], remove: readonly string[]) =>
  ['update', ...add.map(l => `--add-label=${l}`), ...remove.map(l => `--remove-label=${l}`), '--', id]
export const noteArgs = (id: string, text: string) => ['update', `--append-notes=${text}`, '--', id]

// A label: bd reads `--add-label` as comma-separated values (quotes included),
// so no comma, quote or line break; trimmed, at most LABEL_MAX characters.
export const LABEL_MAX = 80
export function cleanLabel(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const l = v.trim()
  return l && l.length <= LABEL_MAX && !/[,"'\n\r\t\0]/.test(l) ? l : null
}
// Every one valid, no repeats, at most 20; null otherwise.
export function cleanLabels(v: unknown): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 20) return null
  const out: string[] = []
  for (const x of v) {
    const l = cleanLabel(x)
    if (l === null) return null
    if (!out.includes(l)) out.push(l)
  }
  return out
}
// A note or a comment: text, no NUL, at most 8000 characters.
export const cleanText = (v: unknown): string | null => (typeof v === 'string' && v.trim() && v.length <= 8000 && !v.includes('\0') ? v.trim() : null)

// ---------------------------------------------------------------- agents on a bead
// quartermaster names a worker after its bead (`hub-ozxp.32` → `hub-ozxp-32`)
// and its branch `<prefix><name>-<slug>`.
export const beadAgentName = (id: string) => id.toLowerCase().replace(/\./g, '-')
// Whether a branch (or a worktree folder's name) is the bead's, whatever its
// prefix: `<name>`, or `<name>-<slug>` where the slug does not start with a
// number (`hub-ab-7-…` is the child hub-ab.7's, not hub-ab's).
export function onBeadBranch(branch: string, id: string): boolean {
  const name = beadAgentName(id)
  const last = (branch.split('/').pop() || '').toLowerCase()
  if (last === name) return true
  if (!last.startsWith(`${name}-`)) return false
  const seg = last.slice(name.length + 1).split('-')[0] || ''
  return !/^\d+$/.test(seg)
}

// The hc terminal labels that tie a terminal to a bead. Each a comma-separated
// list of label keys (the first present wins), set by env on the server
// (WHERDR_BEADS_BEAD_LABELS…). quartermaster's hc backend sets qm.bead (the
// exact bd id), qm.branch and qm.worktree.
export interface BeadLabelKeys { bead: string[], branch: string[], worktree: string[] }
export const DEFAULT_LABEL_KEYS: BeadLabelKeys = {
  bead: ['qm.bead', 'bead', 'quartermaster.bead'],
  branch: ['qm.branch', 'branch', 'quartermaster.branch'],
  worktree: ['qm.worktree', 'worktree', 'quartermaster.worktree'],
}
export function labelKeys(v: string | undefined, fallback: string[]): string[] {
  const keys = (v || '').split(',').map(s => s.trim()).filter(k => /^[\w.:/-]{1,100}$/.test(k))
  return keys.length ? keys : fallback
}
// `machine`: the hc machine the terminal runs on ('' for the hub's own core),
// the part before the `/` of its core address (`basis/t7`).
export interface LinkTerminal { pane: string, machine?: string, name: string, cwd: string, labels: Record<string, string>, agent: string | null }
export const machineOfAddress = (address: string) => (address.includes('/') ? address.split('/')[0]! : '')
const first = (labels: Record<string, string>, keys: string[]) => keys.map(k => labels[k]).find(v => typeof v === 'string' && v.trim()) || ''
const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() || ''
// How strongly a terminal is a bead's: 3 its bead label names it, 2 its
// branch or worktree label is the bead's, 1 its name is the worker name,
// 0 its folder's name is the bead's branch (a quartermaster worktree), -1 not.
export function terminalMatch(t: LinkTerminal, id: string, keys: BeadLabelKeys): number {
  const labelled = first(t.labels, keys.bead)
  if (labelled) return labelled === id ? 3 : -1
  const branch = first(t.labels, keys.branch)
  if (branch && onBeadBranch(branch, id)) return 2
  const wt = first(t.labels, keys.worktree)
  if (wt && onBeadBranch(baseName(wt), id)) return 2
  if (t.name && t.name.toLowerCase() === beadAgentName(id)) return 1
  if (t.cwd && onBeadBranch(baseName(t.cwd), id)) return 0
  return -1
}
// The agent at work on each bead: the best match, an agent before a plain shell.
// Terminals of every machine count: one bead's agent may run on any workspace.
export interface AgentRef { pane: string, machine: string }
export function beadAgentRefs(ids: readonly string[], terminals: readonly LinkTerminal[], keys: BeadLabelKeys = DEFAULT_LABEL_KEYS): Record<string, AgentRef> {
  const out: Record<string, AgentRef> = {}
  for (const id of ids) {
    let best: { t: LinkTerminal, score: number } | null = null
    for (const t of terminals) {
      const m = terminalMatch(t, id, keys)
      if (m < 0) continue
      const score = m * 2 + (t.agent ? 1 : 0)
      if (!best || score > best.score) best = { t, score }
    }
    if (best) out[id] = { pane: best.t.pane, machine: best.t.machine || '' }
  }
  return out
}
export const beadAgents = (ids: readonly string[], terminals: readonly LinkTerminal[], keys: BeadLabelKeys = DEFAULT_LABEL_KEYS): Record<string, string> =>
  Object.fromEntries(Object.entries(beadAgentRefs(ids, terminals, keys)).map(([id, r]) => [id, r.pane]))

// ---------------------------------------------------------------- where quartermaster runs
// Hub mode (WHERDR_BEADS_MACHINES_FILE): wherdr runs on a hub whose core has no
// agents, each workspace an hc machine, and quartermaster runs on the machine
// that owns the bead's repo. The file, written by the hub from each machine's
// quartermaster `repos`: { "repos": { "<repo>": "<machine>" }, "default": "<machine>" | null }.
export interface MachinesMap { repos: Record<string, string>, default: string | null }
const MACHINE_NAME_RE = /^[\w.-]{1,64}$/
export function parseMachinesMap(text: string): MachinesMap {
  let v: unknown
  try { v = JSON.parse(text) } catch { throw new Error('machines file: not JSON') }
  const o = obj(v)
  if (!o) throw new Error('machines file: not an object')
  const repos: Record<string, string> = {}
  for (const [repo, m] of Object.entries(obj(o.repos) || {})) if (REPO_NAME_RE.test(repo) && typeof m === 'string' && MACHINE_NAME_RE.test(m)) repos[repo] = m
  return { repos, default: typeof o.default === 'string' && MACHINE_NAME_RE.test(o.default) ? o.default : null }
}
// The machine quartermaster runs on for a bead: its agent's machine, else its
// repo's in the map, else the map's default. `machine: null`: nowhere, with why.
// Without a map (single machine), the hub's own: ''.
export type QmPlace = { machine: string, via: 'local' | 'agent' | 'repo' | 'default' } | { machine: null, reason: string }
export function qmPlace(b: Pick<Bead, 'repo'>, agentMachine: string | null, map: MachinesMap | null): QmPlace {
  if (!map) return { machine: '', via: 'local' }
  if (agentMachine) return { machine: agentMachine, via: 'agent' }
  const m = b.repo ? map.repos[b.repo] : undefined
  if (m) return { machine: m, via: 'repo' }
  if (map.default) return { machine: map.default, via: 'default' }
  return { machine: null, reason: b.repo ? `No machine runs quartermaster for repo ${b.repo}` : 'This bead has no repo: label, and there is no default machine' }
}

// ---------------------------------------------------------------- the tree
// Beads nested by their real parent. A parent missing from the list (closed
// and past CLOSED_SHOWN) makes its children roots. Children: open first (by
// priority, then id), closed after (folded into one "N closed" row by the plugin).
export interface TreeNode { bead: Bead, children: TreeNode[], open: number, closed: number }
const idOrder = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })
const nodeOrder = (a: TreeNode, b: TreeNode) =>
  Number(a.bead.group === 'done') - Number(b.bead.group === 'done') || a.bead.priority - b.bead.priority || idOrder(a.bead.id, b.bead.id)
export function buildTree(beads: readonly Bead[]): TreeNode[] {
  const nodes = new Map(beads.map(b => [b.id, { bead: b, children: [] as TreeNode[], open: 0, closed: 0 }]))
  const roots: TreeNode[] = []
  for (const n of nodes.values()) {
    // A loop in bad data (a parent of its own ancestor) becomes a root.
    const parent = n.bead.parent ? nodes.get(n.bead.parent) : undefined
    let loop = false
    const seen = new Set<string>()
    for (let p = n.bead.parent; p && nodes.has(p) && !seen.has(p); p = nodes.get(p)!.bead.parent) {
      if (p === n.bead.id) { loop = true; break }
      seen.add(p)
    }
    if (parent && !loop) parent.children.push(n)
    else roots.push(n)
  }
  const count = (n: TreeNode) => {
    n.children.sort(nodeOrder)
    for (const c of n.children) count(c)
    n.closed = n.children.filter(c => c.bead.group === 'done').length
    n.open = n.children.length - n.closed
  }
  for (const r of roots) count(r)
  return roots.sort(nodeOrder)
}

// ---------------------------------------------------------------- the graph
// The dependency DAG of open work: nodes are open beads, an edge goes from a
// blocker to the bead it blocks. Layer 0 can start now; a bead's layer is one
// more than its highest open blocker's. `scope`: one bead — an epic or parent
// gives its open descendants, any bead adds what it waits for and what waits
// for it, transitively; empty: every open bead.
export interface GraphNode { id: string, layer: number }
export interface Graph { nodes: GraphNode[], edges: { from: string, to: string }[], layers: number }
export function blockGraph(beads: readonly Bead[], scope = ''): Graph {
  const open = new Map(beads.filter(b => b.group !== 'done').map(b => [b.id, b]))
  let ids: Set<string>
  // Epics are frames, not work: drawn only when something blocks on them.
  const blocking = new Set([...open.values()].flatMap(b => b.blockers))
  if (!scope) ids = new Set([...open.values()].filter(b => b.type !== 'epic' || b.blockers.length || blocking.has(b.id)).map(b => b.id))
  else {
    ids = new Set()
    const children = new Map<string, string[]>()
    for (const b of beads) if (b.parent) children.set(b.parent, [...(children.get(b.parent) || []), b.id])
    // A parent: its open descendants (not itself, the frame they are drawn in),
    // through closed sub-parents too.
    const stack = [...(children.get(scope) || [])]
    const visited = new Set<string>([scope])
    while (stack.length) {
      const id = stack.pop()!
      if (visited.has(id)) continue
      visited.add(id)
      if (open.has(id)) ids.add(id)
      stack.push(...(children.get(id) || []))
    }
    if (open.has(scope) && !ids.size) {
      ids.add(scope)
      // A leaf: its blockers and its dependents, transitively.
      const dependents = new Map<string, string[]>()
      for (const b of open.values()) for (const d of b.blockers) dependents.set(d, [...(dependents.get(d) || []), b.id])
      for (const next of [(id: string) => open.get(id)?.blockers || [], (id: string) => dependents.get(id) || []]) {
        const walk = [scope]
        while (walk.length) for (const n of next(walk.pop()!)) if (open.has(n) && !ids.has(n)) { ids.add(n); walk.push(n) }
      }
    }
  }
  const edges: { from: string, to: string }[] = []
  for (const id of ids) for (const d of open.get(id)!.blockers) if (ids.has(d)) edges.push({ from: d, to: id })
  const layer = new Map<string, number>()
  const visiting = new Set<string>()
  const layerOf = (id: string): number => {
    if (layer.has(id)) return layer.get(id)!
    if (visiting.has(id)) return 0 // a cycle: cut here
    visiting.add(id)
    const l = Math.max(-1, ...open.get(id)!.blockers.filter(d => ids.has(d)).map(layerOf)) + 1
    visiting.delete(id)
    layer.set(id, l)
    return l
  }
  const nodes = [...ids].map(id => ({ id, layer: layerOf(id) }))
    .sort((a, b) => a.layer - b.layer || open.get(a.id)!.priority - open.get(b.id)!.priority || idOrder(a.id, b.id))
  return { nodes, edges, layers: nodes.reduce((m, n) => Math.max(m, n.layer + 1), 0) }
}

// ---------------------------------------------------------------- mentions
// Bead ids named in a text, with their offsets: only ids in `known`, not
// inside a word, a path or a branch (`tj/hub-ab-fix`, `hub-ab/x`).
export function beadMentions(text: string, known: ReadonlySet<string>): { id: string, start: number, end: number }[] {
  const out: { id: string, start: number, end: number }[] = []
  const re = /[A-Za-z][A-Za-z0-9_]{0,30}-[A-Za-z0-9][A-Za-z0-9.]{0,40}/g
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let id = m[0]
    while (id.endsWith('.')) id = id.slice(0, -1)
    const start = m.index
    const end = start + id.length
    const before = text[start - 1] || ''
    const after = text[end] || ''
    if (/[\w/.-]/.test(before) || /[\w/-]/.test(after)) continue
    if (known.has(id)) out.push({ id, start, end })
  }
  return out
}

// ---------------------------------------------------------------- API shapes
export interface BeadsList {
  ok: boolean
  prefix: string
  beads: Bead[]
  // bd ready's ids.
  ready: string[]
  // bead id → pane id of the agent at work on it, and its hc machine ('' the hub's own).
  agents: Record<string, string>
  agentMachines: Record<string, string>
  // The machines connected now (the hub's own first, as ''): names shown when more than one.
  machines: string[]
  quartermaster: boolean
  at: number
  error?: string
}
export interface BeadsShow extends BeadDetails {
  agent: string | null
  agentMachine: string | null
  // Where quartermaster's actions run: the machine ('' the hub's own), or why none.
  qm: { machine: string | null, via?: string, reason?: string }
  // quartermaster's actions on this bead.
  offers: { dispatch: boolean, resume: boolean, resolve: boolean }
}
export type BeadEdit = 'labels' | 'note' | 'comment' | 'close' | 'reopen'
export type QmAction = 'dispatch' | 'resume' | 'resolve'
export const isQmAction = (v: unknown): v is QmAction => v === 'dispatch' || v === 'resume' || v === 'resolve'
// quartermaster starts these agents (`--agent`).
export const QM_AGENTS = ['claude', 'codex', 'muse']
// What quartermaster offers on a bead, from what the list says: Dispatch on an
// open bead nobody works on, Resume on a started one whose agent is gone,
// Resolve on a closed one (quartermaster refuses when there is no worktree,
// and the sheet shows its words).
export function qmOffers(b: Pick<Bead, 'group' | 'status' | 'type'>, agent: string | null, qm: boolean) {
  if (!qm || b.type === 'epic') return { dispatch: false, resume: false, resolve: false }
  return {
    dispatch: !agent && b.group === 'todo',
    resume: !agent && (b.group === 'working' || b.group === 'needs'),
    resolve: b.group === 'done',
  }
}
