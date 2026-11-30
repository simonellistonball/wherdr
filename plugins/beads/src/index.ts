// Beads: the homelab fork's task board for wherdr v3, as a wherdr plugin
// (docs/plugins.md). Beads (`bd`) is the only task system and quartermaster the
// only dispatcher; this plugin shows the hub's beads and acts on them through
// the fork's server routes (/api/beads/*, server/utils/beads.ts), since bd and
// quartermaster run on the server, never in the page.
//
//  - A Beads button in every header opens a full-screen view with three tabs:
//    Board (columns by status), Tree (parents and children by bd's real parent,
//    folding, progress, closed children folded into one row, Ready / Blocked
//    marks from `bd ready`) and Graph (the blocks DAG of all open work or of one
//    epic or bead, in layers: layer 0 can start now).
//  - A bead opens its sheet: labels (add, remove), notes (append), comments,
//    close / reopen, the agent at work on it, and quartermaster's Dispatch,
//    Resume and Resolve (each asked first; Force resolve asked again).
//  - In conversations, a bead id the hub knows is marked (CSS Custom Highlight
//    API, so the conversation's DOM is never changed) and a click on it opens
//    the agent at work on it, else its sheet.
//
// Built with esbuild into ../index.js (npm run build:beads-plugin); the pure
// logic (tree, graph, mentions) is shared/beads.ts, tested in tests/beads.test.ts.
import {
  type Bead, type BeadsList, type BeadsShow, type TreeNode, QM_AGENTS, beadMentions, blockGraph, buildTree,
} from '../../../shared/beads'

interface Wherdr {
  apiVersion: number
  currentAgent: () => { id: string } | null
  onNavigate: (cb: (path: string) => void) => () => void
  mountHeaderAction: (render: (el: HTMLElement) => (() => void) | void) => () => void
}

const P = 'wb' // class prefix
const POLL_MS = 15_000
const MENTION_POLL_MS = 30_000

// ---------------------------------------------------------------- DOM helpers
type Child = Node | string | null | undefined | false
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener)
    else if (k === 'class') el.className = String(v)
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === 'string' ? document.createTextNode(c) : c)
  return el
}
const SVG = 'http://www.w3.org/2000/svg'
function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

// ---------------------------------------------------------------- API
// Same origin, JSON; a sign-in proxy's redirect (Authentik forward auth) reloads
// the page once a minute at most, as the app's own api() does.
async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, body === undefined
    ? { redirect: 'manual', signal: AbortSignal.timeout(45_000) }
    : { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (r.type === 'opaqueredirect') {
    try {
      const last = Number(sessionStorage.getItem('wherdr:auth-reload-at')) || 0
      if (Date.now() - last > 60_000) { sessionStorage.setItem('wherdr:auth-reload-at', String(Date.now())); location.reload() }
    } catch { location.reload() }
    throw new Error('Signed out by the sign-in proxy: reloading to sign in again')
  }
  const data = await r.json().catch(() => ({})) as T & { error?: string }
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return data
}

// ---------------------------------------------------------------- state
let api: Wherdr | null = null
let list: BeadsList | null = null
let listError = ''
let loading: Promise<void> | null = null
let overlay: HTMLElement | null = null
let view: 'board' | 'tree' | 'graph' = 'board'
let graphScope = ''
const folds = new Set<string>() // tree: folded parents; `closed:<id>` open closed-rows
let sheet: HTMLElement | null = null
let pollTimer: ReturnType<typeof setInterval> | undefined
let mentionTimer: ReturnType<typeof setInterval> | undefined
const cleanups: (() => void)[] = []

const byId = () => new Map((list?.beads || []).map(b => [b.id, b]))
function load(fresh = false): Promise<void> {
  return loading ||= call<BeadsList>(`/api/beads/list${fresh ? '?fresh=1' : ''}`)
    .then((l) => { list = l; listError = l.error || '' }, (e: Error) => { listError = e.message })
    .finally(() => { loading = null; render(); refreshMentions() })
}

function openAgent(pane: string) {
  closeSheet()
  closeOverlay()
  location.hash = `#/a/${encodeURIComponent(pane)}`
}

// ---------------------------------------------------------------- marks
const STATUS_MARK: Record<string, string> = { open: '○', in_progress: '◐', hooked: '◐', blocked: '●', needs_me: '◆', closed: '✓', deferred: '❄', pinned: '📌' }
function marks(b: Bead): HTMLElement {
  const ready = list?.ready.includes(b.id)
  const agent = list?.agents[b.id]
  return h('span', { class: `${P}-marks` },
    ready && h('span', { class: `${P}-tag ${P}-ready`, title: 'bd ready: nothing open blocks it' }, 'Ready'),
    b.waitsFor.length > 0 && h('span', { class: `${P}-tag ${P}-blocked`, title: `Waits for ${b.waitsFor.join(', ')}` }, 'Blocked'),
    b.status === 'needs_me' && h('span', { class: `${P}-tag ${P}-needs` }, 'Needs you'),
    agent && h('button', { class: `${P}-tag ${P}-agent`, type: 'button', title: 'Open the agent at work on it', onclick: (e: Event) => { e.stopPropagation(); openAgent(agent) } }, `Agent${onMachine(list?.agentMachines[b.id])}`),
  )
}
// The machine's name, shown once more than one machine is connected ('' is the hub's own core).
const multiMachine = () => (list?.machines.length || 0) > 1
const machineName = (m: string | null | undefined) => (m ? m : 'hub')
const onMachine = (m: string | null | undefined) => (multiMachine() && m !== null && m !== undefined ? ` · ${machineName(m)}` : '')
const statusMark = (b: Bead) => h('span', { class: `${P}-st ${P}-st-${b.group}`, title: b.status }, STATUS_MARK[b.status] || '○')

// ---------------------------------------------------------------- overlay
function openOverlay(v?: typeof view) {
  if (v) view = v
  if (!overlay) {
    overlay = h('div', { class: `${P}-overlay`, role: 'dialog', 'aria-label': 'Beads' })
    document.body.append(overlay)
    document.addEventListener('keydown', onKey)
    pollTimer = setInterval(() => { if (document.visibilityState === 'visible' && !loading) void load() }, POLL_MS)
  }
  render()
  void load(true)
}
function closeOverlay() {
  overlay?.remove()
  overlay = null
  clearInterval(pollTimer)
  if (!sheet) document.removeEventListener('keydown', onKey)
}
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (sheet) closeSheet()
  else closeOverlay()
}

function render() {
  if (!overlay) return
  const scroll = overlay.querySelector(`.${P}-body`)?.scrollTop ?? 0
  const tab = (id: typeof view, label: string) => h('button', { type: 'button', class: `${P}-tab${view === id ? ' on' : ''}`, 'aria-pressed': String(view === id), onclick: () => { view = id; render() } }, label)
  const head = h('header', { class: `${P}-head` },
    h('strong', {}, 'Beads'),
    list?.prefix && h('span', { class: `${P}-dim` }, list.prefix),
    h('nav', { class: `${P}-tabs` }, tab('board', 'Board'), tab('tree', 'Tree'), tab('graph', 'Graph')),
    h('span', { class: `${P}-grow` }),
    loading ? h('span', { class: `${P}-dim` }, 'Reading…') : list?.at ? h('span', { class: `${P}-dim`, title: new Date(list.at).toLocaleString() }, new Date(list.at).toLocaleTimeString()) : null,
    h('button', { type: 'button', class: `${P}-btn`, onclick: () => void load(true) }, 'Refresh'),
    h('button', { type: 'button', class: `${P}-btn`, 'aria-label': 'Close', onclick: closeOverlay }, '✕'),
  )
  const body = h('div', { class: `${P}-body` })
  if (listError) body.append(h('p', { class: `${P}-error` }, listError))
  if (!list) body.append(h('p', { class: `${P}-dim` }, listError ? '' : 'Reading the beads…'))
  else if (view === 'board') body.append(renderBoard())
  else if (view === 'tree') body.append(renderTree())
  else body.append(renderGraph())
  overlay.replaceChildren(head, body)
  body.scrollTop = scroll
}

// ---------------------------------------------------------------- board
const COLUMNS: [Bead['group'], string][] = [['needs', 'Needs you'], ['working', 'Working'], ['todo', 'To do'], ['done', 'Done']]
function card(b: Bead): HTMLElement {
  return h('button', { type: 'button', class: `${P}-card ${P}-g-${b.group}`, onclick: () => openSheet(b.id) },
    h('span', { class: `${P}-card-top` }, statusMark(b), h('code', {}, b.id), h('span', { class: `${P}-dim` }, `P${b.priority}`), b.type && b.type !== 'task' && h('span', { class: `${P}-dim` }, b.type), b.repo && h('span', { class: `${P}-repo` }, b.repo)),
    h('span', { class: `${P}-title` }, b.title),
    b.msg && h('span', { class: `${P}-msg` }, b.msg),
    marks(b),
  )
}
function renderBoard(): HTMLElement {
  const beads = list!.beads
  return h('div', { class: `${P}-board` }, ...COLUMNS.map(([g, label]) => {
    const items = beads.filter(b => b.group === g && b.type !== 'epic').sort((a, b) => a.priority - b.priority || (b.updated || 0) - (a.updated || 0))
    return h('section', { class: `${P}-col` }, h('h3', {}, label, h('span', { class: `${P}-count` }, String(items.length))), ...items.map(card))
  }))
}

// ---------------------------------------------------------------- tree
function renderTree(): HTMLElement {
  const roots = buildTree(list!.beads)
  const out = h('div', { class: `${P}-tree`, role: 'tree' })
  const rows = (nodes: TreeNode[], depth: number, parentKey: string) => {
    const open = nodes.filter(n => n.bead.group !== 'done')
    const closed = nodes.filter(n => n.bead.group === 'done')
    for (const n of open) row(n, depth)
    if (!closed.length) return
    const key = `closed:${parentKey}`
    const shown = folds.has(key)
    out.append(h('button', { type: 'button', class: `${P}-row ${P}-closed-row`, style: `--depth:${depth}`, 'aria-expanded': String(shown), onclick: () => { if (shown) folds.delete(key); else folds.add(key); render() } },
      h('span', { class: `${P}-chev` }, shown ? '▾' : '▸'), h('span', { class: `${P}-st ${P}-st-done` }, '✓'), `${closed.length} closed`))
    if (shown) for (const n of closed) row(n, depth)
  }
  const row = (n: TreeNode, depth: number) => {
    const b = n.bead
    const total = n.open + n.closed
    const folded = folds.has(b.id)
    out.append(h('div', { class: `${P}-row${b.group === 'done' ? ' done' : ''}`, role: 'treeitem', style: `--depth:${depth}`, 'aria-expanded': total ? String(!folded) : undefined },
      total
        ? h('button', { type: 'button', class: `${P}-chev`, 'aria-label': folded ? 'Unfold' : 'Fold', onclick: () => { if (folded) folds.delete(b.id); else folds.add(b.id); render() } }, folded ? '▸' : '▾')
        : h('span', { class: `${P}-chev` }),
      statusMark(b),
      h('button', { type: 'button', class: `${P}-row-main`, onclick: () => openSheet(b.id) },
        h('code', {}, b.id), h('span', { class: `${P}-title` }, b.title),
        b.type === 'epic' && h('span', { class: `${P}-tag` }, 'epic')),
      total > 0 && h('span', { class: `${P}-progress`, title: `${n.closed} of ${total} sub-issues closed` },
        h('span', { class: `${P}-bar` }, h('i', { style: `width:${Math.round(100 * n.closed / total)}%` })), `${n.closed}/${total}`),
      marks(b),
      total > 0 && n.open > 0 && h('button', { type: 'button', class: `${P}-btn ${P}-small`, title: 'Its dependency graph', onclick: () => { graphScope = b.id; view = 'graph'; render() } }, 'Graph'),
    ))
    if (total && !folded) rows(n.children, depth + 1, b.id)
  }
  rows(roots, 0, '')
  if (!roots.length) out.append(h('p', { class: `${P}-dim` }, 'No beads.'))
  return out
}

// ---------------------------------------------------------------- graph
const NODE_W = 210, NODE_H = 46, COL_GAP = 70, ROW_GAP = 14, PAD = 16
function renderGraph(): HTMLElement {
  const beads = byId()
  // Scopes: all open work, and every bead with open children (epics, parents).
  const parents = buildTree(list!.beads)
  const scopes: Bead[] = []
  const walk = (ns: TreeNode[]) => { for (const n of ns) { if (n.open) scopes.push(n.bead); walk(n.children) } }
  walk(parents)
  if (graphScope && !scopes.some(b => b.id === graphScope) && beads.has(graphScope)) scopes.unshift(beads.get(graphScope)!)
  const select = h('select', { class: `${P}-select`, 'aria-label': 'Graph of', onchange: (e: Event) => { graphScope = (e.target as HTMLSelectElement).value; render() } },
    h('option', { value: '' }, 'All open work'),
    ...scopes.map(b => h('option', { value: b.id, selected: b.id === graphScope }, `${b.id} · ${b.title.slice(0, 60)}`)))
  const g = blockGraph(list!.beads, graphScope)
  const wrap = h('div', { class: `${P}-graph` },
    h('div', { class: `${P}-graph-bar` }, select, h('span', { class: `${P}-dim` }, `${g.nodes.length} open · ${g.edges.length} blocks · layer 0 can start now`)))
  if (!g.nodes.length) { wrap.append(h('p', { class: `${P}-dim` }, 'No open beads here.')); return wrap }
  const perLayer: string[][] = Array.from({ length: g.layers }, () => [])
  for (const n of g.nodes) perLayer[n.layer]!.push(n.id)
  const pos = new Map<string, { x: number, y: number }>()
  perLayer.forEach((ids, l) => ids.forEach((id, i) => pos.set(id, { x: PAD + l * (NODE_W + COL_GAP), y: PAD + 22 + i * (NODE_H + ROW_GAP) })))
  const width = PAD * 2 + g.layers * (NODE_W + COL_GAP) - COL_GAP
  const height = PAD * 2 + 22 + Math.max(...perLayer.map(c => c.length)) * (NODE_H + ROW_GAP)
  const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, class: `${P}-svg`, role: 'img', 'aria-label': 'Dependency graph' })
  const defs = s('defs')
  const marker = s('marker', { id: `${P}-arrow`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' })
  marker.append(s('path', { d: 'M0,0 L10,5 L0,10 z', class: `${P}-arrowhead` }))
  defs.append(marker)
  svg.append(defs)
  perLayer.forEach((_ids, l) => {
    const t = s('text', { x: PAD + l * (NODE_W + COL_GAP), y: PAD + 10, class: `${P}-layer` })
    t.textContent = l === 0 ? 'Layer 0 · can start' : `Layer ${l}`
    svg.append(t)
  })
  for (const e of g.edges) {
    const a = pos.get(e.from)!, b = pos.get(e.to)!
    const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2, x2 = b.x - 2, y2 = b.y + NODE_H / 2
    const dx = Math.max(30, (x2 - x1) / 2)
    svg.append(s('path', { d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`, class: `${P}-edge`, 'marker-end': `url(#${P}-arrow)` }))
  }
  for (const n of g.nodes) {
    const b = beads.get(n.id)!
    const p = pos.get(n.id)!
    const ready = list!.ready.includes(n.id)
    const node = s('g', { class: `${P}-node ${P}-g-${b.group}${ready ? ' ready' : ''}${b.waitsFor.length ? ' waiting' : ''}`, transform: `translate(${p.x},${p.y})`, tabindex: 0, role: 'button' })
    const title = s('title')
    title.textContent = `${b.id} · ${b.title}\n${b.status}${ready ? ' · ready' : ''}${b.waitsFor.length ? ` · waits for ${b.waitsFor.join(', ')}` : ''}`
    node.append(title, s('rect', { width: NODE_W, height: NODE_H, rx: 3 }))
    const id = s('text', { x: 8, y: 17, class: `${P}-node-id` })
    id.textContent = `${STATUS_MARK[b.status] || '○'} ${b.id}${list!.agents[b.id] ? `  ▶ agent${onMachine(list!.agentMachines[b.id])}` : ''}`
    const name = s('text', { x: 8, y: 35, class: `${P}-node-title` })
    name.textContent = b.title.length > 30 ? `${b.title.slice(0, 29)}…` : b.title
    node.append(id, name)
    node.addEventListener('click', () => openSheet(b.id))
    node.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') openSheet(b.id) })
    svg.append(node)
  }
  wrap.append(h('div', { class: `${P}-svg-wrap` }, svg))
  return wrap
}

// ---------------------------------------------------------------- the sheet
function closeSheet() {
  sheet?.remove()
  sheet = null
  if (!overlay) document.removeEventListener('keydown', onKey)
}
async function openSheet(id: string) {
  if (!sheet) {
    sheet = h('aside', { class: `${P}-sheet`, role: 'dialog', 'aria-label': `Bead ${id}` })
    document.body.append(sheet)
    document.addEventListener('keydown', onKey)
  }
  const el = sheet
  el.replaceChildren(h('header', { class: `${P}-head` }, h('code', {}, id), h('span', { class: `${P}-grow` }), h('button', { type: 'button', class: `${P}-btn`, 'aria-label': 'Close', onclick: closeSheet }, '✕')), h('p', { class: `${P}-dim ${P}-pad` }, 'Reading…'))
  let d: BeadsShow
  try { d = await call<BeadsShow>(`/api/beads/show?id=${encodeURIComponent(id)}`) }
  catch (e) { if (sheet === el) el.append(h('p', { class: `${P}-error ${P}-pad` }, (e as Error).message)); return }
  if (sheet === el) fillSheet(el, d)
}

function fillSheet(el: HTMLElement, d: BeadsShow) {
  const status = h('p', { class: `${P}-pad ${P}-msgline`, role: 'status' })
  const say = (msg: string, err = false) => { status.textContent = msg; status.className = `${P}-pad ${P}-msgline${err ? ` ${P}-error` : ''}` }
  const act = async (fn: () => Promise<{ msg?: string }>, done: string) => {
    for (const b of el.querySelectorAll('button')) (b as HTMLButtonElement).disabled = true
    say('Working…')
    try {
      const r = await fn()
      void load(true)
      await openSheet(d.id)
      sheet?.querySelector(`.${P}-msgline`)?.replaceChildren(r.msg || done)
    } catch (e) {
      for (const b of el.querySelectorAll('button')) (b as HTMLButtonElement).disabled = false
      say((e as Error).message, true)
    }
  }
  const edit = (body: Record<string, unknown>, done: string) => act(() => call('/api/beads/edit', { id: d.id, ...body }), done)
  // Asked first: what it does, then the one button that does it.
  const confirmBox = h('div', { class: `${P}-confirm`, hidden: true })
  const ask = (text: string, label: string, run: () => void, danger = false) => {
    confirmBox.hidden = false
    confirmBox.replaceChildren(h('p', {}, text),
      h('div', { class: `${P}-row-btns` },
        h('button', { type: 'button', class: `${P}-btn`, onclick: () => { confirmBox.hidden = true } }, 'Cancel'),
        h('button', { type: 'button', class: `${P}-btn ${danger ? `${P}-danger` : `${P}-primary`}`, onclick: () => { confirmBox.hidden = true; run() } }, label)))
  }
  const qm = (action: 'dispatch' | 'resume' | 'resolve', extra: Record<string, unknown> = {}) =>
    act(() => call('/api/beads/quartermaster', { id: d.id, action, ...extra }), `quartermaster: ${action} ${d.id}`)
    .then(() => {
      const msg = sheet?.querySelector(`.${P}-msgline`)
      if (action === 'resolve' && !extra.force && msg?.classList.contains(`${P}-error`)) {
        msg.append(' ', h('button', { type: 'button', class: `${P}-btn ${P}-danger ${P}-small`, onclick: () => ask(`Force resolve ${d.id}${where}? quartermaster removes its worktree and branch even with changes or an agent there: whatever was not committed and merged is lost.`, 'Force resolve', () => void qm('resolve', { force: true }), true) }, 'Force resolve…'))
      }
    })
  // Where quartermaster runs: named in every confirmation.
  const where = d.qm.machine === null ? '' : d.qm.machine ? ` on ${d.qm.machine}` : multiMachine() ? ' on the hub' : ''
  const agentPick = h('select', { class: `${P}-select`, 'aria-label': 'Agent' }, h('option', { value: '' }, 'quartermaster’s agent'), ...QM_AGENTS.map(a => h('option', { value: a }, a)))

  const actions = h('div', { class: `${P}-row-btns ${P}-pad` },
    d.agent && h('button', { type: 'button', class: `${P}-btn ${P}-primary`, onclick: () => openAgent(d.agent!) }, `Open agent${onMachine(d.agentMachine)}`),
    d.offers.dispatch && agentPick,
    d.offers.dispatch && h('button', { type: 'button', class: `${P}-btn ${P}-primary`, onclick: () => ask(`Dispatch ${d.id} through quartermaster${where}? It claims the bead, opens a worktree and starts an agent on it.`, 'Dispatch', () => void qm('dispatch', agentPick.value ? { agent: agentPick.value } : {})) }, 'Dispatch…'),
    d.offers.resume && h('button', { type: 'button', class: `${P}-btn`, onclick: () => ask(`Resume ${d.id}${where}? quartermaster restarts its agent in its worktree, continuing its last conversation.`, 'Resume', () => void qm('resume')) }, 'Resume…'),
    d.offers.resolve && h('button', { type: 'button', class: `${P}-btn`, onclick: () => ask(`Resolve ${d.id}${where}? quartermaster removes its worktree and its merged branch.`, 'Resolve', () => void qm('resolve')) }, 'Resolve…'),
    d.group === 'done'
      ? h('button', { type: 'button', class: `${P}-btn`, onclick: () => void edit({ action: 'reopen' }, 'Reopened') }, 'Reopen')
      : h('button', { type: 'button', class: `${P}-btn`, onclick: () => ask(`Close ${d.id}?`, 'Close', () => void edit({ action: 'close' }, 'Closed')) }, 'Close'),
    h('button', { type: 'button', class: `${P}-btn`, onclick: () => { graphScope = d.id; closeSheet(); openOverlay('graph') } }, 'Graph'),
  )

  // Labels: × removes one; the field adds some (comma-separated). A hub
  // bead's repo: label places it: kept here (bd changes it).
  const labelInput = h('input', { class: `${P}-input`, placeholder: 'Add labels (comma-separated)', 'aria-label': 'Add labels' })
  const labels = h('div', { class: `${P}-labels ${P}-pad` },
    ...d.labels.map(l => h('span', { class: `${P}-label` }, l,
      !l.startsWith('repo:') && h('button', { type: 'button', 'aria-label': `Remove ${l}`, onclick: () => void edit({ action: 'labels', remove: [l] }, `Removed ${l}`) }, '×'))),
    h('form', { class: `${P}-inline`, onsubmit: (e: Event) => {
      e.preventDefault()
      const add = labelInput.value.split(',').map(x => x.trim()).filter(Boolean)
      if (add.length) void edit({ action: 'labels', add }, 'Labels added')
    } }, labelInput, h('button', { type: 'submit', class: `${P}-btn` }, 'Add')),
  )
  const textForm = (action: 'note' | 'comment', label: string) => {
    const ta = h('textarea', { class: `${P}-input`, rows: 2, placeholder: label, 'aria-label': label })
    return h('form', { class: `${P}-inline ${P}-pad`, onsubmit: (e: Event) => { e.preventDefault(); if (ta.value.trim()) void edit({ action, text: ta.value }, action === 'note' ? 'Note added' : 'Comment added') } },
      ta, h('button', { type: 'submit', class: `${P}-btn` }, action === 'note' ? 'Add note' : 'Comment'))
  }
  const section = (title: string, ...body: Child[]) => h('section', { class: `${P}-sec` }, h('h4', { class: `${P}-pad` }, title), ...body)
  const text = (t: string) => h('div', { class: `${P}-text ${P}-pad` }, t)
  const beads = byId()
  const children = (list?.beads || []).filter(b => b.parent === d.id)
  const depLink = (id: string, title: string, st: string) => h('li', {}, h('button', { type: 'button', class: `${P}-link`, onclick: () => void openSheet(id) }, h('code', {}, id), ` ${title}`), h('span', { class: `${P}-dim` }, ` ${st}`))
  el.replaceChildren(...([
    h('header', { class: `${P}-head` }, statusMark(d), h('code', {}, d.id), h('span', { class: `${P}-dim` }, `${d.status} · P${d.priority}${d.type ? ` · ${d.type}` : ''}${d.assignee ? ` · ${d.assignee}` : ''}`), h('span', { class: `${P}-grow` }),
      h('button', { type: 'button', class: `${P}-btn`, 'aria-label': 'Close', onclick: closeSheet }, '✕')),
    h('h2', { class: `${P}-pad ${P}-sheet-title` }, d.title),
    d.pr && h('p', { class: `${P}-pad` }, h('a', { href: d.pr, target: '_blank', rel: 'noopener noreferrer' }, d.pr)),
    actions,
    d.qm.machine === null && d.type !== 'epic' && h('p', { class: `${P}-pad ${P}-dim` }, `No quartermaster actions: ${d.qm.reason || 'unavailable'}`),
    confirmBox, status,
    d.parent && section('Parent', h('ul', { class: `${P}-pad` }, depLink(d.parent, beads.get(d.parent)?.title || '', beads.get(d.parent)?.status || ''))),
    d.deps.some(x => x.type === 'blocks') && section('Waits for', h('ul', { class: `${P}-pad` }, ...d.deps.filter(x => x.type === 'blocks').map(x => depLink(x.id, x.title, x.status)))),
    children.length > 0 && section(`Children (${children.filter(c => c.group === 'done').length}/${children.length} closed)`, h('ul', { class: `${P}-pad` }, ...children.map(c => depLink(c.id, c.title, c.status)))),
    section('Labels', labels),
    d.description && section('Description', text(d.description)),
    section('Notes', d.notes ? text(d.notes) : null, textForm('note', 'Append a note')),
    d.design && section('Design', text(d.design)),
    d.acceptance && section('Acceptance criteria', text(d.acceptance)),
    d.closeReason && section('Close reason', text(d.closeReason)),
    section(`Comments (${d.comments.length})`, ...d.comments.map(c => h('div', { class: `${P}-comment ${P}-pad` }, h('b', {}, c.author || '?'), c.at ? h('span', { class: `${P}-dim` }, ` ${new Date(c.at).toLocaleString()}`) : null, h('div', { class: `${P}-text` }, c.text))), textForm('comment', 'Add a comment')),
  ] as Child[]).filter((c): c is Node => c instanceof Node))
}

// ---------------------------------------------------------------- mentions
// Bead ids in the open conversation, marked without touching its DOM: Ranges
// in two CSS highlights (an agent at work: solid underline; else dotted).
// A click whose caret falls in one opens the agent (when it is not this
// conversation) or the sheet.
type Spot = { node: Text, start: number, end: number, id: string }
let spots: Spot[] = []
let observer: MutationObserver | null = null
let watched: Element | null = null
let scanTimer: ReturnType<typeof setTimeout> | undefined
const highlights = () => (globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
const HighlightCtor = () => (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight
const SKIP = 'pre, a, button, textarea, input, [contenteditable], .tool-row, .tool, script, style'

function scan() {
  const root = document.querySelector('[data-wherdr="conversation"]')
  if (root !== watched) {
    observer?.disconnect()
    watched = root
    if (root) {
      observer = new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(scan, 300) })
      observer.observe(root, { childList: true, subtree: true, characterData: true })
    }
  }
  spots = []
  const known = new Set((list?.beads || []).map(b => b.id))
  if (root && known.size) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const parent = n.parentElement
      if (!parent || parent.closest(SKIP)) continue
      // Inline code counts only when it is the id alone (`hub-ab.7`).
      const code = parent.closest('code')
      if (code && !known.has((code.textContent || '').trim())) continue
      for (const m of beadMentions(n.data, known)) spots.push({ node: n, start: m.start, end: m.end, id: m.id })
    }
  }
  const reg = highlights()
  const Ctor = HighlightCtor()
  if (!reg || !Ctor) return
  const me = api?.currentAgent()?.id
  const ranges = (agent: boolean) => spots.filter(sp => Boolean(list?.agents[sp.id] && list.agents[sp.id] !== me) === agent).map((sp) => {
    const r = document.createRange()
    r.setStart(sp.node, sp.start)
    r.setEnd(sp.node, sp.end)
    return r
  })
  reg.set(`${P}-bead-agent`, new Ctor(...ranges(true)))
  reg.set(`${P}-bead`, new Ctor(...ranges(false)))
}
function refreshMentions() { clearTimeout(scanTimer); scanTimer = setTimeout(scan, 50) }
function spotAt(x: number, y: number): Spot | null {
  const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node, offset: number } | null, caretRangeFromPoint?: (x: number, y: number) => Range | null }
  let node: Node | null = null, offset = 0
  const pos = d.caretPositionFromPoint?.(x, y)
  if (pos) { node = pos.offsetNode; offset = pos.offset }
  else { const r = d.caretRangeFromPoint?.(x, y); if (r) { node = r.startContainer; offset = r.startOffset } }
  if (!node) return null
  return spots.find(sp => sp.node === node && offset >= sp.start && offset <= sp.end) || null
}
function onClick(e: MouseEvent) {
  if (!spots.length || e.defaultPrevented || e.button !== 0 || !(e.target as Element)?.closest?.('[data-wherdr="conversation"]')) return
  if (window.getSelection()?.toString()) return
  const sp = spotAt(e.clientX, e.clientY)
  if (!sp) return
  e.preventDefault()
  e.stopPropagation()
  const pane = list?.agents[sp.id]
  if (pane && pane !== api?.currentAgent()?.id) openAgent(pane)
  else void openSheet(sp.id)
}
function onMove(e: MouseEvent) {
  const root = watched as HTMLElement | null
  if (!root || !spots.length) return
  const on = Boolean(spotAt(e.clientX, e.clientY))
  if (on !== (root.style.cursor === 'pointer')) root.style.cursor = on ? 'pointer' : ''
}

// ---------------------------------------------------------------- styles
const CSS = `
.${P}-hbtn{display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 9px;border:1px solid var(--line);background:var(--bg-2,transparent);color:var(--text,inherit);font:500 10.5px/1 var(--mono,monospace);letter-spacing:.08em;text-transform:uppercase;cursor:pointer}
.${P}-hbtn:hover,.${P}-hbtn:focus-visible{border-color:var(--accent);outline:none}
@media (pointer:coarse){.${P}-hbtn{min-height:44px;min-width:44px}}
.${P}-overlay{position:fixed;inset:0;z-index:60;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:14px/1.4 var(--font-sans,system-ui)}
.${P}-sheet{position:fixed;top:0;right:0;bottom:0;z-index:70;width:min(560px,100vw);overflow:auto;background:var(--bg-2,var(--bg));color:var(--text);border-left:1px solid var(--line);box-shadow:-8px 0 24px rgba(0,0,0,.35);font:14px/1.45 var(--font-sans,system-ui);padding-bottom:24px}
.${P}-head{display:flex;align-items:center;gap:10px;padding:10px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap;position:sticky;top:0;background:inherit;z-index:1}
.${P}-overlay>.${P}-head{padding-top:max(10px,env(safe-area-inset-top))}
.${P}-grow{flex:1}
.${P}-dim{color:var(--dim);font-size:12px}
.${P}-error{color:var(--rose,var(--danger))}
.${P}-pad{padding-left:16px;padding-right:16px}
.${P}-tabs{display:flex;gap:2px}
.${P}-tab,.${P}-btn{border:1px solid var(--line);background:transparent;color:var(--text);padding:5px 10px;font:inherit;font-size:13px;cursor:pointer;border-radius:3px}
.${P}-tab.on{background:var(--accent);color:var(--on-accent,#000);border-color:var(--accent)}
.${P}-btn:hover{border-color:var(--accent)}
.${P}-btn:disabled{opacity:.5;cursor:default}
.${P}-primary{border-color:var(--accent);color:var(--accent)}
.${P}-danger{border-color:var(--rose,red);color:var(--rose,red)}
.${P}-small{padding:2px 7px;font-size:11px}
.${P}-body{flex:1;overflow:auto;padding:12px 16px}
.${P}-board{display:grid;grid-template-columns:repeat(4,minmax(240px,1fr));gap:12px;align-items:start}
@media (max-width:900px){.${P}-board{grid-template-columns:1fr}}
.${P}-col h3{display:flex;gap:8px;align-items:center;margin:0 0 8px;font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim)}
.${P}-count{color:var(--text)}
.${P}-card{display:flex;flex-direction:column;gap:4px;width:100%;text-align:left;margin-bottom:8px;padding:9px 10px;border:1px solid var(--line);border-left:3px solid var(--line);background:var(--bg-2,transparent);color:var(--text);font:inherit;cursor:pointer;border-radius:3px}
.${P}-card:hover{border-color:var(--accent)}
.${P}-g-needs{border-left-color:var(--ochre)}.${P}-g-working{border-left-color:var(--blue)}.${P}-g-todo{border-left-color:var(--dim)}.${P}-g-done{border-left-color:var(--green);opacity:.8}
.${P}-card-top{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px}
.${P}-card code,.${P}-row code,.${P}-sheet code{font:12px var(--mono,monospace);color:var(--dim)}
.${P}-title{font-weight:500}
.${P}-msg{font-size:12px;color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.${P}-repo{font-size:11px;padding:0 5px;border:1px solid var(--line);border-radius:3px}
.${P}-marks{display:inline-flex;gap:4px;flex-wrap:wrap}
.${P}-tag{font-size:10.5px;padding:1px 6px;border-radius:3px;border:1px solid var(--line);color:var(--dim);background:transparent;font-family:inherit}
.${P}-ready{color:var(--green);border-color:var(--green)}.${P}-blocked{color:var(--ochre);border-color:var(--ochre)}.${P}-needs{color:var(--coral,var(--ochre));border-color:currentColor}
.${P}-agent{color:var(--accent);border-color:var(--accent);cursor:pointer}
.${P}-st{display:inline-block;width:1.1em;text-align:center}
.${P}-st-done{color:var(--green)}.${P}-st-working{color:var(--blue)}.${P}-st-needs{color:var(--ochre)}.${P}-st-todo{color:var(--dim)}
.${P}-tree{display:flex;flex-direction:column}
.${P}-row{display:flex;align-items:center;gap:8px;min-height:34px;padding-left:calc(var(--depth,0)*22px);border-bottom:1px solid var(--line-soft,var(--line));flex-wrap:wrap}
.${P}-row.done{opacity:.7}
.${P}-closed-row{background:none;border:0;border-bottom:1px solid var(--line-soft,var(--line));color:var(--dim);font:inherit;font-size:12px;cursor:pointer;text-align:left}
.${P}-chev{width:20px;flex:none;background:none;border:0;color:var(--dim);cursor:pointer;font:inherit}
.${P}-row-main{display:flex;gap:8px;align-items:center;background:none;border:0;color:var(--text);font:inherit;cursor:pointer;text-align:left;min-width:0;flex:1 1 220px}
.${P}-row-main:hover .${P}-title{text-decoration:underline}
.${P}-progress{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dim)}
.${P}-bar{display:inline-block;width:60px;height:5px;background:var(--line);border-radius:3px;overflow:hidden}
.${P}-bar i{display:block;height:100%;background:var(--green)}
.${P}-graph-bar{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.${P}-select,.${P}-input{background:var(--bg);color:var(--text);border:1px solid var(--line);padding:5px 8px;font:inherit;font-size:13px;border-radius:3px;max-width:100%}
.${P}-svg-wrap{overflow:auto;border:1px solid var(--line-soft,var(--line))}
.${P}-svg{display:block}
.${P}-layer{fill:var(--dim);font:11px var(--mono,monospace)}
.${P}-edge{fill:none;stroke:var(--dim);stroke-width:1.3}
.${P}-arrowhead{fill:var(--dim)}
.${P}-node{cursor:pointer}
.${P}-node rect{fill:var(--bg-2,var(--bg));stroke:var(--line);stroke-width:1.2}
.${P}-node.ready rect{stroke:var(--green);stroke-width:2}
.${P}-node.${P}-g-working rect{stroke:var(--blue);stroke-width:2}
.${P}-node.${P}-g-needs rect{stroke:var(--ochre);stroke-width:2}
.${P}-node:hover rect,.${P}-node:focus rect{stroke:var(--accent)}
.${P}-node:focus{outline:none}
.${P}-node-id{fill:var(--dim);font:11px var(--mono,monospace)}
.${P}-node-title{fill:var(--text);font:12.5px var(--font-sans,system-ui)}
.${P}-sheet-title{font-size:18px;margin:12px 0 6px}
.${P}-row-btns{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
.${P}-confirm{margin:6px 16px;padding:10px 12px;border:1px solid var(--accent);border-radius:3px}
.${P}-confirm p{margin:0 0 6px}
.${P}-msgline{min-height:1em;font-size:13px;margin:4px 0}
.${P}-sec h4{margin:16px 0 6px;font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:var(--dim)}
.${P}-sec ul{margin:0;list-style:none}
.${P}-text{white-space:pre-wrap;overflow-wrap:anywhere}
.${P}-labels{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.${P}-label{display:inline-flex;gap:4px;align-items:center;font-size:12px;padding:1px 6px;border:1px solid var(--line);border-radius:3px}
.${P}-label button{background:none;border:0;color:var(--dim);cursor:pointer;font:inherit;padding:0 2px}
.${P}-inline{display:flex;gap:6px;align-items:flex-start;margin-top:6px;width:100%}
.${P}-inline .${P}-input{flex:1}
.${P}-comment{margin:6px 0}
.${P}-link{background:none;border:0;color:var(--text);cursor:pointer;font:inherit;text-align:left;padding:2px 0}
.${P}-link:hover{text-decoration:underline}
::highlight(${P}-bead-agent){text-decoration:underline solid var(--accent);text-underline-offset:3px;color:var(--accent)}
::highlight(${P}-bead){text-decoration:underline dotted var(--accent);text-underline-offset:3px}
`

// ---------------------------------------------------------------- lifecycle
const ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="5" cy="12" r="2.5"/><circle cx="12" cy="12" r="2.5"/><circle cx="19" cy="12" r="2.5"/><path d="M7.5 12h2M14.5 12h2"/></svg>'

export default {
  activate(wherdr: Wherdr) {
    api = wherdr
    const style = h('style', { id: `${P}-style` }, CSS)
    document.head.append(style)
    cleanups.push(() => style.remove())
    wherdr.mountHeaderAction((el) => {
      const b = h('button', { type: 'button', class: `${P}-hbtn`, title: 'Beads: board, tree and graph', 'aria-label': 'Beads' })
      b.innerHTML = `${ICON}<span>Beads</span>`
      b.addEventListener('click', () => openOverlay())
      el.append(b)
    })
    wherdr.onNavigate(() => { refreshMentions() })
    document.addEventListener('click', onClick, true)
    document.addEventListener('mousemove', onMove, { passive: true })
    cleanups.push(() => { document.removeEventListener('click', onClick, true); document.removeEventListener('mousemove', onMove) })
    // The list for mentions: read now, then every MENTION_POLL_MS while visible.
    void load()
    mentionTimer = setInterval(() => { if (document.visibilityState === 'visible' && !loading && watched) void load() }, MENTION_POLL_MS)
  },
  deactivate() {
    clearInterval(mentionTimer)
    clearTimeout(scanTimer)
    observer?.disconnect()
    observer = null
    watched = null
    highlights()?.delete(`${P}-bead-agent`)
    highlights()?.delete(`${P}-bead`)
    closeSheet()
    closeOverlay()
    for (const c of cleanups.splice(0)) c()
    api = null
  },
}
