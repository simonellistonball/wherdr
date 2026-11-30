// beads on the wherdr server (homelab fork): the hub's beads for the Beads
// plugin (plugins/beads), and what the plugin does on one. bd and
// quartermaster run here, on the wherdr server's machine, never in the page.
//
//  - bd runs from HOME with the service's environment plus
//    `~/.config/wherdr/beads.env` (BEADS_* lines only), so BEADS_DIR and the
//    Dolt server settings can come from either.
//  - quartermaster (WHERDR_QUARTERMASTER: its command, `off` for none) is the
//    only dispatcher: Dispatch, Resume and Resolve are its commands; wherdr
//    never starts an agent on a bead itself.
//  - The agent at work on a bead is found among herdr-core's terminals by
//    their labels (WHERDR_BEADS_BEAD_LABELS, _BRANCH_LABELS, _WORKTREE_LABELS),
//    their name or their folder (shared/beads.ts beadAgents).
//
// Reads are cached: one bd at a time, a list reused for REUSE_MS, the last
// list kept (with its error) when a read fails.
import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  type BeadEdit, type BeadsList, type BeadsShow, type LinkTerminal, type QmAction, DEFAULT_LABEL_KEYS, QM_AGENTS,
  beadAgents, cleanLabels, cleanText, closeArgs, closedArgs, commentArgs, commentsArgs, isBeadId, isQmAction, labelKeys,
  labelsArgs, listArgs, noteArgs, parseBeadDetails, parseBeadLists, parseReady, parseWhere, qmOffers, readyArgs, reopenArgs, showArgs,
} from '../../shared/beads'
import { HerdrError } from './herdr'

const REUSE_MS = 5000
const QM_PROBE_EVERY_MS = 60_000
const LIST_TIMEOUT_MS = 30_000
const ACTION_TIMEOUT_MS = 60_000
const QM_TIMEOUT_MS = 180_000
const OUTPUT_MAX = 16 * 1024 * 1024

export interface RunResult { code: number, stdout: string, stderr: string }
export type Runner = (cmd: 'bd' | 'quartermaster', args: string[], timeoutMs: number) => Promise<RunResult>
export type TerminalSource = () => Promise<LinkTerminal[]>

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

const run: Runner = async (cmd, args, timeoutMs) => {
  const bin = cmd === 'bd' ? process.env.WHERDR_BD || 'bd' : qmCommand() || 'quartermaster'
  const env = await childEnv()
  return new Promise(resolve => execFile(bin, args, { cwd: home(), env, timeout: timeoutMs, maxBuffer: OUTPUT_MAX }, (err, stdout, stderr) => resolve({
    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
    stdout: String(stdout),
    stderr: String(stderr || (err ? (err.killed ? `${cmd} did not answer within ${Math.round(timeoutMs / 1000)} s` : err.message) : '')).trim(),
  })))
}

export interface BeadsDeps { run: Runner, terminals: TerminalSource, now: () => number }
let deps: BeadsDeps | null = null
// The real terminals: herdr-core's list, each mapped to the pane the app shows it in.
async function coreTerminals(): Promise<LinkTerminal[]> {
  const [{ coreCall }, { getState }] = await Promise.all([import('./core'), import('./state')])
  const list = await coreCall<{ terminals?: { address: string, name?: string | null, cwd?: string, labels?: Record<string, string> }[] }>(process.env.HC_SOCKET || '', 'terminal.list', {}, 4000)
  const panes = new Map(getState().panes.filter(p => p.coreAddress).map(p => [p.coreAddress!, p]))
  const out: LinkTerminal[] = []
  for (const t of list.terminals || []) {
    const p = panes.get(t.address)
    if (p) out.push({ pane: p.id, name: t.name || '', cwd: t.cwd || '', labels: t.labels || {}, agent: p.agent || null })
  }
  return out
}
const depsOf = (): BeadsDeps => deps ||= { run, terminals: coreTerminals, now: Date.now }
// Tests replace bd, quartermaster and herdr-core.
export function setBeadsDeps(d: Partial<BeadsDeps> | null) {
  deps = d ? { run, terminals: async () => [], now: Date.now, ...d } : null
  cache = null; reading = null; qmSeen = null; queue = Promise.resolve()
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

let qmSeen: { at: number, ok: boolean } | null = null
export async function hasQuartermaster(): Promise<boolean> {
  if (!qmCommand()) return false
  const now = depsOf().now()
  if (qmSeen && now - qmSeen.at < QM_PROBE_EVERY_MS) return qmSeen.ok
  const ok = await depsOf().run('quartermaster', ['version'], 10_000).then(r => r.code === 0, () => false)
  qmSeen = { at: now, ok }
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
  const terminals = await depsOf().terminals().catch(() => [])
  return {
    ok: true, prefix: where.prefix, beads, ready,
    agents: beadAgents(beads.map(b => b.id), terminals, keys()),
    quartermaster: await hasQuartermaster(), at: depsOf().now(),
  }
}
export function beadsList(fresh = false): Promise<BeadsList> {
  if (cache && !fresh && depsOf().now() - cache.at < REUSE_MS) return Promise.resolve(cache)
  return reading ||= readList()
    .catch((e: Error): BeadsList => ({ ...(cache || { ok: false, prefix: '', beads: [], ready: [], agents: {}, quartermaster: false }), at: depsOf().now(), error: e.message }))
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
  const list = await beadsList()
  const agent = list.agents[bead] ?? beadAgents([bead], await depsOf().terminals().catch(() => []), keys())[bead] ?? null
  return { ...d, agent, offers: qmOffers(d, agent, await hasQuartermaster()) }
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
  if (!await hasQuartermaster()) throw new HerdrError('no_quartermaster', 'quartermaster is not available on this server')
  const agent = action === 'dispatch' && typeof opts.agent === 'string' && opts.agent ? opts.agent : ''
  if (agent && !QM_AGENTS.includes(agent)) throw new HerdrError('bad_agent', `quartermaster starts ${QM_AGENTS.join(', ')}, not ${agent.slice(0, 40)}`)
  const args = [action, bead, ...(action === 'resolve' && opts.force === true ? ['--force'] : []), ...(agent ? ['--agent', agent] : [])]
  const r = await serial(() => depsOf().run('quartermaster', args, QM_TIMEOUT_MS))
  forget()
  if (r.code !== 0) throw new HerdrError(`${action}_failed`, firstLine(r.stderr).replace(/^Error:\s*/i, '') || firstLine(r.stdout) || `quartermaster ${action}: code ${r.code}`)
  console.log(new Date().toISOString(), `quartermaster ${args.join(' ')}`)
  return { ok: true, msg: firstLine(r.stdout) || `quartermaster: ${action} ${bead}` }
}
export type { QmAction }
