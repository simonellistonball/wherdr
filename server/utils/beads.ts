// beads on the wherdr server (homelab fork): the hub's beads for the Beads
// plugin (plugins/beads), and what the plugin does on one. bd and
// quartermaster run here, on the wherdr server's machine, never in the page.
//
//  - bd runs from HOME with the service's environment plus
//    `~/.config/wherdr/beads.env` (BEADS_* lines only), so BEADS_DIR and the
//    Dolt server settings can come from either.
//  - quartermaster (WHERDR_QUARTERMASTER: its command, `off` for none) is the
//    only dispatcher: Dispatch, Resume and Resolve are its commands; wherdr
//    never starts an agent on a bead itself. Single machine: it runs here.
//    Hub mode (WHERDR_BEADS_MACHINES_FILE set): wherdr's core has no agents,
//    each workspace is an hc machine, and quartermaster runs on the bead's
//    machine through herdr-core's machine.exec (shared/beads.ts qmPlace: its
//    agent's machine, else its repo's in the file, else the file's default).
//  - The agent at work on a bead is found among herdr-core's terminals of
//    every connected machine (terminal.list answers for all of them, with
//    `<machine>/tN` addresses) by their labels (WHERDR_BEADS_BEAD_LABELS,
//    _BRANCH_LABELS, _WORKTREE_LABELS), name or folder (shared/beads.ts).
//
// Reads are cached: one bd at a time, a list reused for REUSE_MS, the last
// list kept (with its error) when a read fails.
import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  type BeadEdit, type BeadsList, type BeadsShow, type LinkTerminal, type MachinesMap, type QmAction, DEFAULT_LABEL_KEYS, QM_AGENTS,
  beadAgentRefs, machineOfAddress, parseMachinesMap, qmPlace, cleanLabels, cleanText, closeArgs, closedArgs, commentArgs, commentsArgs, isBeadId, isQmAction, labelKeys,
  labelsArgs, listArgs, noteArgs, parseBeadDetails, parseBeadLists, parseReady, parseWhere, qmOffers, readyArgs, reopenArgs, showArgs,
} from '../../shared/beads'
import { HerdrError } from './herdr'

const REUSE_MS = 5000
const QM_PROBE_EVERY_MS = 60_000
const LIST_TIMEOUT_MS = 30_000
const ACTION_TIMEOUT_MS = 60_000
const QM_TIMEOUT_MS = 300_000
const OUTPUT_MAX = 16 * 1024 * 1024

export interface RunResult { code: number, stdout: string, stderr: string }
// `on`: the hc machine to run on (quartermaster in hub mode); undefined: here.
export type Runner = (cmd: 'bd' | 'quartermaster', args: string[], timeoutMs: number, on?: string) => Promise<RunResult>
// Every connected machine's terminals, and the machines' names ('' this core's).
export type Inventory = () => Promise<{ terminals: LinkTerminal[], machines: string[] }>

export const BEADS_ENV_FILE = '.config/wherdr/beads.env'
// KEY=VALUE lines (`export` and quotes allowed), BEADS_* keys only.
export function parseBeadsEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const m = /^\s*(?:export\s+)?(BEADS_[A-Z0-9_]+)=(.*)$/.exec(raw)
    if (!m) continue
    let v = m[2]!.trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith('\'') && v.endsWith('\''))) v = v.slice(1, -1)
    out[m[1]!] = v
  }
  return out
}
const home = () => process.env.HOME || os.homedir()
async function childEnv(): Promise<NodeJS.ProcessEnv> {
  let file: Record<string, string> = {}
  try { file = parseBeadsEnv(await fsp.readFile(path.join(home(), BEADS_ENV_FILE), 'utf8')) } catch { /* none */ }
  return { ...process.env, NO_COLOR: '1', ...file }
}
// quartermaster's command, or null when switched off.
export const qmCommand = (v = process.env.WHERDR_QUARTERMASTER) => (v?.trim().toLowerCase() === 'off' ? null : v?.trim() || 'quartermaster')

// On another machine: its profile and beads.env read (a non-interactive SSH
// shell has neither), the usual user bin folders on PATH, then the command.
export const REMOTE_SCRIPT = '[ -r "$HOME/.profile" ] && . "$HOME/.profile" >/dev/null 2>&1; '
  + `f="$HOME/${'.config/wherdr/beads.env'}"; if [ -r "$f" ]; then set -a; . "$f"; set +a; fi; `
  + 'PATH="$HOME/.local/bin:$HOME/bin:$HOME/go/bin:/usr/local/bin:$PATH"; NO_COLOR=1; export PATH NO_COLOR; cd "$HOME" || exit 1; exec "$@"'
async function runOn(on: string, bin: string, args: string[], timeoutMs: number): Promise<RunResult> {
  const { coreCall } = await import('./core')
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  try {
    const r = await coreCall<{ code: number | null, stdout?: string, stderr?: string, timed_out?: boolean }>(process.env.HC_SOCKET || '', 'machine.exec',
      { argv: ['sh', '-c', REMOTE_SCRIPT, 'sh', bin, ...args], on, timeout: seconds }, seconds * 1000 + 5000)
    if (r.timed_out) return { code: 124, stdout: '', stderr: `${bin} did not answer within ${seconds} s on ${on}` }
    return { code: r.code ?? 1, stdout: Buffer.from(r.stdout || '', 'base64').toString('utf8'), stderr: Buffer.from(r.stderr || '', 'base64').toString('utf8').trim() }
  } catch (e) {
    return { code: 255, stdout: '', stderr: `${on}: herdr-core: ${(e as Error).message || 'unreachable'}` }
  }
}
const run: Runner = async (cmd, args, timeoutMs, on) => {
  if (on) return runOn(on, cmd === 'bd' ? process.env.WHERDR_BD || 'bd' : qmCommand() || 'quartermaster', args, timeoutMs)
  const bin = cmd === 'bd' ? process.env.WHERDR_BD || 'bd' : qmCommand() || 'quartermaster'
  const env = await childEnv()
  return new Promise(resolve => execFile(bin, args, { cwd: home(), env, timeout: timeoutMs, maxBuffer: OUTPUT_MAX }, (err, stdout, stderr) => resolve({
    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
    stdout: String(stdout),
    stderr: String(stderr || (err ? (err.killed ? `${cmd} did not answer within ${Math.round(timeoutMs / 1000)} s` : err.message) : '')).trim(),
  })))
}

export interface BeadsDeps { run: Runner, inventory: Inventory, now: () => number, readFile: (f: string) => Promise<{ text: string, mtime: number }> }
let deps: BeadsDeps | null = null
// The real terminals: herdr-core's list (as the app's own poller reads it: every
// connected machine's terminals, `<machine>/tN`), each mapped to the pane the app
// shows it in, so "Open agent" opens that pane's conversation.
async function coreInventory(): Promise<{ terminals: LinkTerminal[], machines: string[] }> {
  const [{ coreCall }, { getState }] = await Promise.all([import('./core'), import('./state')])
  const list = await coreCall<{ terminals?: { address: string, name?: string | null, cwd?: string, labels?: Record<string, string> }[], machines?: { name: string, state: string }[] }>(process.env.HC_SOCKET || '', 'terminal.list', {}, 4000)
  const panes = new Map(getState().panes.filter(p => p.coreAddress).map(p => [p.coreAddress!, p]))
  const terminals: LinkTerminal[] = []
  for (const t of list.terminals || []) {
    const p = panes.get(t.address)
    if (p) terminals.push({ pane: p.id, machine: machineOfAddress(t.address), name: t.name || '', cwd: t.cwd || '', labels: t.labels || {}, agent: p.agent || null })
  }
  return { terminals, machines: ['', ...(list.machines || []).filter(m => m.state === 'connected').map(m => m.name)] }
}
const readFileStat = async (f: string) => {
  const [text, st] = await Promise.all([fsp.readFile(f, 'utf8'), fsp.stat(f)])
  return { text, mtime: st.mtimeMs }
}
const depsOf = (): BeadsDeps => deps ||= { run, inventory: coreInventory, now: Date.now, readFile: readFileStat }
// Tests replace bd, quartermaster, herdr-core and the machines file.
export function setBeadsDeps(d: Partial<BeadsDeps> | null) {
  deps = d ? { run, inventory: async () => ({ terminals: [], machines: [''] }), now: Date.now, readFile: readFileStat, ...d } : null
  cache = null; reading = null; qmSeen.clear(); queue = Promise.resolve(); mapRead = null
}

// ---------------------------------------------------------------- the machines file
// WHERDR_BEADS_MACHINES_FILE: read again when its modification time changes.
// Unset: single machine (null). Set but unreadable: an empty map, so the
// buttons say why instead of running quartermaster here.
let mapRead: { mtime: number, map: MachinesMap, error?: string } | null = null
export async function machinesMap(file = process.env.WHERDR_BEADS_MACHINES_FILE): Promise<{ map: MachinesMap, error?: string } | null> {
  if (!file?.trim()) return null
  try {
    const { text, mtime } = await depsOf().readFile(file)
    if (!mapRead || mapRead.mtime !== mtime) {
      try { mapRead = { mtime, map: parseMachinesMap(text) } }
      catch (e) { mapRead = { mtime, map: { repos: {}, default: null }, error: (e as Error).message } }
    }
    return mapRead
  } catch (e) {
    return { map: { repos: {}, default: null }, error: `machines file: ${(e as NodeJS.ErrnoException).code || (e as Error).message}` }
  }
}

let queue: Promise<unknown> = Promise.resolve()
function serial<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => {}).then(job)
  queue = next.catch(() => {})
  return next
}
const firstLine = (s: string) => s.split('\n').map(l => l.trim()).find(Boolean)?.slice(0, 300) || ''
async function bd(args: string[], timeoutMs = ACTION_TIMEOUT_MS): Promise<string> {
  const r = await serial(() => depsOf().run('bd', args, timeoutMs))
  if (r.code !== 0) throw new HerdrError('beads_failed', firstLine(r.stderr) || firstLine(r.stdout) || `bd ${args[0]}: code ${r.code}`)
  return r.stdout
}

// Whether quartermaster answers `version` on a machine ('' here), asked again after a minute.
const qmSeen = new Map<string, { at: number, ok: boolean }>()
export async function hasQuartermaster(machine = ''): Promise<boolean> {
  if (!qmCommand()) return false
  const now = depsOf().now()
  const seen = qmSeen.get(machine)
  if (seen && now - seen.at < QM_PROBE_EVERY_MS) return seen.ok
  const ok = await depsOf().run('quartermaster', ['version'], 10_000, machine || undefined).then(r => r.code === 0, () => false)
  qmSeen.set(machine, { at: now, ok })
  return ok
}

const keys = () => ({
  bead: labelKeys(process.env.WHERDR_BEADS_BEAD_LABELS, DEFAULT_LABEL_KEYS.bead),
  branch: labelKeys(process.env.WHERDR_BEADS_BRANCH_LABELS, DEFAULT_LABEL_KEYS.branch),
  worktree: labelKeys(process.env.WHERDR_BEADS_WORKTREE_LABELS, DEFAULT_LABEL_KEYS.worktree),
})

// ---------------------------------------------------------------- the list
let cache: BeadsList | null = null
let reading: Promise<BeadsList> | null = null
async function readList(): Promise<BeadsList> {
  const where = parseWhere(await bd(['where'], LIST_TIMEOUT_MS).catch(() => ''))
  const open = await bd(listArgs(), LIST_TIMEOUT_MS)
  const closed = await bd(closedArgs(), LIST_TIMEOUT_MS).catch(() => '[]')
  const ready = parseReady(await bd(readyArgs(), LIST_TIMEOUT_MS).catch(() => '[]'))
  const beads = parseBeadLists(open, closed)
  const inv = await depsOf().inventory().catch(() => ({ terminals: [], machines: [''] }))
  const refs = beadAgentRefs(beads.map(b => b.id), inv.terminals, keys())
  const hub = await machinesMap()
  return {
    ok: true, prefix: where.prefix, beads, ready,
    agents: Object.fromEntries(Object.entries(refs).map(([id, r]) => [id, r.pane])),
    agentMachines: Object.fromEntries(Object.entries(refs).map(([id, r]) => [id, r.machine])),
    machines: inv.machines,
    // Hub mode: per bead (its sheet asks its machine); here: whether it answers.
    quartermaster: hub ? Boolean(qmCommand()) : await hasQuartermaster(), at: depsOf().now(),
    ...(hub?.error ? { error: hub.error } : {}),
  }
}
export function beadsList(fresh = false): Promise<BeadsList> {
  if (cache && !fresh && depsOf().now() - cache.at < REUSE_MS) return Promise.resolve(cache)
  return reading ||= readList()
    .catch((e: Error): BeadsList => ({ ...(cache || { ok: false, prefix: '', beads: [], ready: [], agents: {}, agentMachines: {}, machines: [''], quartermaster: false }), at: depsOf().now(), error: e.message }))
    .then((l) => { cache = l; return l })
    .finally(() => { reading = null })
}
const forget = () => { cache = null }

function beadId(v: unknown): string {
  if (!isBeadId(v)) throw new HerdrError('bad_bead', 'Invalid bead id')
  return v
}

// ---------------------------------------------------------------- one bead
export async function beadShow(id: unknown): Promise<BeadsShow> {
  const bead = beadId(id)
  const show = await bd(showArgs(bead), LIST_TIMEOUT_MS)
  const comments = await bd(commentsArgs(bead), LIST_TIMEOUT_MS).catch(() => '')
  const d = parseBeadDetails(show, comments)
  const { agent, machine } = await agentOf(bead)
  const place = await placeOf(d, machine)
  const qm = place.machine !== null && await hasQuartermaster(place.machine)
  return {
    ...d, agent, agentMachine: machine, offers: qmOffers(d, agent, qm),
    qm: place.machine === null ? { machine: null, reason: place.reason }
      : qm ? { machine: place.machine, via: place.via }
        : { machine: null, reason: `quartermaster does not answer${place.machine ? ` on ${place.machine}` : ''}` },
  }
}
async function agentOf(bead: string): Promise<{ agent: string | null, machine: string | null }> {
  const list = await beadsList()
  if (list.agents[bead]) return { agent: list.agents[bead]!, machine: list.agentMachines[bead] ?? '' }
  const inv = await depsOf().inventory().catch(() => ({ terminals: [], machines: [''] }))
  const ref = beadAgentRefs([bead], inv.terminals, keys())[bead]
  return ref ? { agent: ref.pane, machine: ref.machine } : { agent: null, machine: null }
}
async function placeOf(b: { repo: string }, agentMachine: string | null) {
  const hub = await machinesMap()
  return qmPlace(b, agentMachine, hub ? hub.map : null)
}

// Labels (added, removed), a note, a comment, close or reopen. A hub bead's
// `repo:` label places it: changed here only when asked by name.
export async function beadEdit(id: unknown, b: { action?: unknown, add?: unknown, remove?: unknown, text?: unknown }): Promise<{ ok: true, msg: string }> {
  const bead = beadId(id)
  const action = b.action as BeadEdit
  let args: string[]
  if (action === 'labels') {
    const add = cleanLabels(b.add)
    const remove = cleanLabels(b.remove)
    if (add === null || remove === null) throw new HerdrError('bad_label', 'Invalid label: no commas, quotes or line breaks, at most 80 characters')
    if (!add.length && !remove.length) throw new HerdrError('bad_label', 'No label to change')
    args = labelsArgs(bead, add, remove)
  } else if (action === 'note' || action === 'comment') {
    const text = cleanText(b.text)
    if (text === null) throw new HerdrError('bad_text', 'Empty or too long (8000 characters at most)')
    args = action === 'note' ? noteArgs(bead, text) : commentArgs(bead, text)
  } else if (action === 'close') args = closeArgs(bead)
  else if (action === 'reopen') args = reopenArgs(bead)
  else throw new HerdrError('bad_action', 'Unknown action')
  const out = await bd(args)
  forget()
  return { ok: true, msg: firstLine(out) }
}

// quartermaster dispatch|resume|resolve <id> (resolve --force; dispatch --agent K).
// Its refusal is the answer, as it says it: wherdr does nothing around it.
export async function beadQuartermaster(id: unknown, action: unknown, opts: { force?: unknown, agent?: unknown } = {}): Promise<{ ok: true, msg: string }> {
  const bead = beadId(id)
  if (!isQmAction(action)) throw new HerdrError('bad_action', 'Unknown action')
  // Where: the bead's agent's machine, its repo's, the default (hub mode), or here.
  const row = (await beadsList()).beads.find(b => b.id === bead) ?? parseBeadDetails(await bd(showArgs(bead), LIST_TIMEOUT_MS))
  const place = await placeOf(row, (await agentOf(bead)).machine)
  if (place.machine === null) throw new HerdrError('no_quartermaster', place.reason)
  const on = place.machine
  if (!await hasQuartermaster(on)) throw new HerdrError('no_quartermaster', `quartermaster is not available ${on ? `on ${on}` : 'on this server'}`)
  const agent = action === 'dispatch' && typeof opts.agent === 'string' && opts.agent ? opts.agent : ''
  if (agent && !QM_AGENTS.includes(agent)) throw new HerdrError('bad_agent', `quartermaster starts ${QM_AGENTS.join(', ')}, not ${agent.slice(0, 40)}`)
  const args = [action, bead, ...(action === 'resolve' && opts.force === true ? ['--force'] : []), ...(agent ? ['--agent', agent] : [])]
  const r = await serial(() => depsOf().run('quartermaster', args, QM_TIMEOUT_MS, on || undefined))
  forget()
  if (r.code !== 0) throw new HerdrError(`${action}_failed`, firstLine(r.stderr).replace(/^Error:\s*/i, '') || firstLine(r.stdout) || `quartermaster ${action}: code ${r.code}`)
  console.log(new Date().toISOString(), `quartermaster ${args.join(' ')}${on ? ` on ${on}` : ''}`)
  return { ok: true, msg: firstLine(r.stdout) || `quartermaster: ${action} ${bead}${on ? ` on ${on}` : ''}` }
}
export type { QmAction }
