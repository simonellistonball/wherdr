// Conversation files of herdr-core agents. v2's transcript reader (transcripts.ts) finds a
// Claude Code or Codex conversation from the agent's process, folder and start time; here
// core supplies those (terminal.get) and, for a remote core machine, the machine's disk
// (machine.exec through createShellFs), so the same reader, parsers, search and queue apply.
import { createShellFs, localFs, type ExecResult, type MachineFs, type ShellExec } from './fsx'
import { createTranscripts, type Loc, type TranscriptPane, type Transcripts } from './transcripts'
import { CoreError } from './core'
import type { ChatResponse, Pane } from '../../shared/types'
import { DEVIN_PROCESS_SCRIPT, devinProcesses } from './devinProcesses'
import { createCmdCore } from './commandCodeCore'
import type { CodexHistory } from './codexDaemon'

type Call = <T>(method: string, params: object, timeout: number) => Promise<T>
export interface CoreTranscriptDeps {
  call: Call
  pane: (id: string) => Pane | undefined
  localHome: string
  now?: () => number // injected clock for the Command Code evidence TTL (tests)
  // This machine's shared Codex app-server (codexDaemon.ts): paginated history read first.
  codexHistory?: CodexHistory
}

interface CoreProcess { pid?: number, name?: string, argv?: string[], cwd?: string, startedAt?: number, argvExact?: boolean, childPids?: number[] }
interface CoreDetail { state?: string, pid?: number, argv?: string[], created_ms?: number, foreground?: CoreProcess | null }

// The machine part of a core address (`mac/t7` -> `mac`; local ones have none).
export const machineOfAddress = (address: string | undefined) => (address && address.includes('/') ? address.split('/')[0]! : '')

// Same shape as Herdr's `pane.process_info`, from core's `terminal.get`: the foreground
// program first, then the terminal's own process (an agent started by a shell is the former).
export function processInfo(d: CoreDetail) {
  const procs: CoreProcess[] = []
  if (d.foreground && typeof d.foreground.pid === 'number') procs.push({ pid: d.foreground.pid, name: d.foreground.name, argv: d.foreground.argv, argvExact: true })
  if (typeof d.pid === 'number' && d.pid !== d.foreground?.pid) procs.push({ pid: d.pid, name: d.argv?.[0], argv: d.argv, argvExact: true })
  return { process_info: { foreground_processes: procs } }
}

const AGENT_PROGRAMS = new Set(['claude', 'codex', 'omp', 'devin', 'agy', 'antigravity', 'antigravity-cli', 'hermes'])
const baseName = (s: string | undefined) => (s || '').split('/').pop() || ''
// Programs under the terminal's process, from `ps -e -o pid=,ppid=,args=`: an agent started by a
// shell, or hosted by a helper, is not the foreground process of the terminal.
const psRows = (ps: string) => ps.split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
  .map(m => ({ pid: Number(m![1]), ppid: Number(m![2]), argv: m![3]!.split(/\s+/) }))
const agentRow = (r: { pid: number, argv: string[] }): CoreProcess | null => {
  const name = [baseName(r.argv[0]), baseName(r.argv[1])].find(n => AGENT_PROGRAMS.has(n)) || ''
  return name ? { pid: r.pid, name, argv: r.argv, argvExact: false } : null
}

export function agentDescendants(ps: string, root: number): CoreProcess[] {
  const rows = psRows(ps)
  const seen = new Set([root])
  const out: CoreProcess[] = []
  for (let grew = true; grew;) {
    grew = false
    for (const r of rows) {
      if (seen.has(r.pid) || !seen.has(r.ppid)) continue
      seen.add(r.pid)
      grew = true
      const agent = agentRow(r)
      if (agent) out.push(agent)
    }
  }
  return out
}

// Agent processes whose parent is `root` itself, one level only.
export const agentChildren = (ps: string, root: number): CoreProcess[] =>
  psRows(ps).filter(r => r.ppid === root && r.pid !== root).map(agentRow).filter((p): p is CoreProcess => p !== null)

// "herdr-core: <kind>" for a failed core call (the last stderr line becomes the FsError reason).
export const coreFailure = (e: unknown) => `herdr-core: ${e instanceof CoreError && /^[a-z_]{1,40}$/.test(e.kind) ? e.kind : 'unreachable'}`
// The core's error kind of a failed remote read, from its reason, else null.
export const coreFailureKind = (e: unknown) => /^herdr-core: ([a-z_]+)$/.exec(String((e as { message?: unknown } | null)?.message ?? ''))?.[1] ?? null

// `on`: the core machine to run on, always named, so an empty name fails instead of running
// on this core; null: herdr-core's own machine, on purpose (a local terminal's commands).
export function coreShell(call: Call, on: string | null): ShellExec {
  return async (script, args = [], opts = {}): Promise<ExecResult> => {
    const seconds = Math.max(1, Math.ceil((opts.timeoutMs ?? 15000) / 1000))
    try {
      const r = await call<{ code: number | null, stdout?: string, stderr?: string, timed_out?: boolean, truncated?: boolean }>('machine.exec', {
        argv: ['sh', '-c', script, 'sh', ...args], ...(on === null ? {} : { on }), timeout: seconds,
        ...(opts.input ? { input: opts.input.toString('base64') } : {}),
      }, seconds * 1000 + 5000)
      // A timed-out reply is a failure: its partial stdout is discarded,
      // never decoded into a buffer.
      if (r.timed_out) return { code: 124, stdout: Buffer.alloc(0), stderr: 'timed out' }
      // base64 emits exactly 4*ceil(n/3) chars for n bytes: more than that for
      // the bound means over-budget or cut output — reject before decoding.
      const enc = r.stdout || ''
      if (r.truncated || (opts.maxBytes && enc.length > Math.ceil(opts.maxBytes / 3) * 4)) {
        return { code: 125, stdout: Buffer.alloc(0), stderr: 'output too large' }
      }
      const stdout = Buffer.from(enc, 'base64')
      if (opts.maxBytes && stdout.length > opts.maxBytes) return { code: 125, stdout: Buffer.alloc(0), stderr: 'output too large' }
      return { code: r.code, stdout, stderr: Buffer.from(r.stderr || '', 'base64').toString('utf8') }
    } catch (e) {
      // An unreachable machine reads as the SSH failure code (the file's state is unknown).
      // Core's error kind ("unavailable", "timeout"…) is kept: its message alone is generic.
      return { code: 255, stdout: Buffer.alloc(0), stderr: coreFailure(e) }
    }
  }
}

// The home folder of a remote machine, exactly as the shell printed it: a
// timed-out partial (/home/al) or a mangled path would point the remote
// Claude and Codex readers at another directory, so anything less than a
// clean absolute path is refused (never trimmed into shape).
export async function machineHome(shell: ShellExec): Promise<string> {
  const r = await shell('printf %s "$HOME"', [], { maxBytes: 4096 })
  const s = r.code === 0 && r.stdout.length <= 4096 ? r.stdout.toString('utf8') : ''
  // Roundtrip: bytes that are not valid UTF-8 would silently decode into
  // another directory, so they are refused like any other failed lookup.
  if (!s.startsWith('/') || /[\r\n\0]/.test(s) || !Buffer.from(s, 'utf8').equals(r.stdout)) {
    throw new CoreError('unreachable', 'machine home unknown')
  }
  return s
}

const PS_TTL_MS = 10_000

export function createCoreTranscripts(deps: CoreTranscriptDeps) {
  const details = new Map<string, { at: number, d: CoreDetail }>()
  // One process table per machine at a time, reused for 10 s: the panes of a
  // machine are looked up within the same poll, and an SSH `ps` is not cheap.
  const psCache = new Map<string, { at: number, busy: boolean, p: Promise<string> }>()
  const cachedPs = (machine: string): Promise<string> => {
    const hit = psCache.get(machine)
    if (hit && (hit.busy || Date.now() - hit.at < PS_TTL_MS)) return hit.p
    const rec = {
      at: 0,
      busy: true,
      p: deps.call<{ stdout?: string }>('machine.exec', {
        argv: ['ps', '-e', '-o', 'pid=,ppid=,args='], ...(machine ? { on: machine } : {}), timeout: 5,
      }, 8000)
        .catch(() => null)
        .then(ps => Buffer.from(ps?.stdout || '', 'base64').toString('utf8'))
        .finally(() => { rec.busy = false; rec.at = Date.now() }),
    }
    psCache.set(machine, rec)
    return rec.p
  }
  async function detail(address: string): Promise<CoreDetail> {
    const hit = details.get(address)
    if (hit && Date.now() - hit.at < 1500) return hit.d
    const d = await deps.call<CoreDetail>('terminal.get', { terminal: address }, 4000)
    details.set(address, { at: Date.now(), d })
    if (details.size > 200) details.delete(details.keys().next().value!)
    return d
  }
  const herdr = async (method: string, params: Record<string, unknown> = {}) => {
    const address = deps.pane(String(params.pane_id || ''))?.coreAddress
    if (method === 'pane.screen' && address) return { text: String((await deps.call<{ text?: string }>('terminal.read', { terminal: address, lines: 0 }, 4000)).text || '') }
    if (method !== 'pane.process_info' || !address) throw new CoreError('unsupported', 'unsupported')
    const d = await detail(address)
    const info = processInfo(d)
    const procs = info.process_info.foreground_processes
    const psTable = () => cachedPs(machineOfAddress(address))
    if (!procs.some(p => AGENT_PROGRAMS.has(baseName(p.argv?.[0] || p.name))) && typeof d.pid === 'number') {
      procs.unshift(...agentDescendants(await psTable(), d.pid))
    }
    const names = (p: CoreProcess) => [baseName(p.name), ...(p.argv?.slice(0, 2).map(baseName) || [])]
    const isDevin = (p: CoreProcess) => names(p).includes('devin')
    const devin = procs.filter(p => isDevin(p) && Number.isSafeInteger(p.pid) && p.pid! > 0)
    // Devin 3000.12 runs a launcher (the foreground) and its engine `devin acp`
    // as a direct child; the session lock names the engine, so a launcher
    // carries the PIDs of its direct Devin children. A Devin started further
    // down (from the engine's shell) holds its own lock and must not count.
    for (const p of devin) {
      const kids = agentChildren(await psTable(), p.pid!).filter(isDevin).map(k => k.pid!)
      if (kids.length) p.childPids = kids
    }
    const snapshotNames = new Set(['devin', 'agy', 'antigravity', 'antigravity-cli'])
    const snapshotted = procs.filter(p => names(p).some(n => snapshotNames.has(n)) && Number.isSafeInteger(p.pid) && p.pid! > 0)
    if (snapshotted.length) {
      // Exact argv and a conservative birth bound for Devin and Antigravity
      // processes, read together on the agent's machine.
      const on = machineOfAddress(address)
      const r = await deps.call<{ stdout?: string }>('machine.exec', {
        argv: ['sh', '-c', DEVIN_PROCESS_SCRIPT, 'sh', ...snapshotted.map(p => String(p.pid))],
        ...(on ? { on } : {}), timeout: 5,
      }, 8000).catch(() => null)
      const snapshot = devinProcesses(Buffer.from(r?.stdout || '', 'base64').toString('utf8'))
      for (const p of snapshotted) Object.assign(p, snapshot.get(p.pid!))
    }
    return info
  }

  // Controlling terminal of a process on the machine (`ps` prints `pts/3`, `ttys003`).
  // Through the machine's own shell (coreShell), so the machine is always named.
  const ttyOf = (shell: ShellExec) => async (pid: number) => {
    const r = await shell('ps -o tty= -p "$1"', [String(pid)], { timeoutMs: 5000, maxBytes: 256 }).catch(() => null)
    return (r?.code === 0 && r.stdout.toString('utf8').trim()) || null
  }

  const machines = new Map<string, Promise<Transcripts>>()
  // Warm instances by machine name: the synchronous final predicate
  // (live below) reaches the reader that produced a reply without a new
  // dispatch. A superseded entry is still the owning reader for replies
  // it bound; a new instance overwrites it when its promise resolves.
  const resolved = new Map<string, Transcripts>()
  function forMachine(name: string): Promise<Transcripts> {
    let t = machines.get(name)
    if (!t) {
      t = (async () => {
        // Census/discovery/header work goes through machine.exec, on this core
        // for a local pane (null: no `on` field, by intent, never an empty
        // name); only transcript file reads use localFs directly.
        const shell = coreShell(deps.call, name || null)
        const home = name ? await machineHome(shell) : deps.localHome
        if (!home.startsWith('/') || home.includes('\0')) throw new CoreError('unreachable', 'machine home unknown')
        const fs: MachineFs = name ? createShellFs(shell) : localFs
        // Command Code: the census-backed locator decides what this pane's
        // terminal really shows. Only THIS machine's terminal.get detail of
        // the pane's exact coreAddress feeds it — state is passed unchanged
        // (only an exact 'live' resolves), never defaulted.
        const cmd = createCmdCore(shell, home, deps.now ? { now: deps.now } : {})
        const locateCommandCode = async (p: TranscriptPane): Promise<Loc | null> => {
          const address = deps.pane(p.id)?.coreAddress
          if (!address || machineOfAddress(address) !== name) return null
          const d = await detail(address).catch(() => null)
          if (!d) return null
          const r = await cmd.locate({ state: d.state, pid: d.pid, argv: d.argv, foreground: d.foreground ? { pid: d.foreground.pid } : null })
          return 'file' in r ? { file: r.file, session: r.session, guessed: true } : null
        }
        return createTranscripts({ home, herdr, fs, locateCommandCode, codexHistory: name ? undefined : deps.codexHistory, ttyOf: ttyOf(shell) })
      })()
      machines.set(name, t)
      // One derived promise, both branches handled — a failed build is
      // not remembered (the machine may come back) and never unhandled.
      void t.then(x => { if (machines.get(name) === t) resolved.set(name, x) },
        () => { if (machines.get(name) === t) machines.delete(name) })
    }
    return t
  }

  // Start time of the terminal (Codex's conversation is claimed by it), once per address.
  const born = new Map<string, number>()
  async function withBirth(p: TranscriptPane): Promise<TranscriptPane> {
    if (p.bornAt) return p
    const address = deps.pane(p.id)?.coreAddress
    if (!address) return p
    let at = born.get(address)
    if (at === undefined) {
      at = (await detail(address).catch(() => null))?.created_ms
      if (typeof at === 'number') born.set(address, at)
    }
    return typeof at === 'number' ? { ...p, bornAt: at } : p
  }

  const of = (p: { id: string }) => forMachine(machineOfAddress(deps.pane(p.id)?.coreAddress))
  // A failed machine entry (home lookup, core error) resolves as each
  // method's own typed unavailable for Command Code panes — the value the
  // method answers when nothing can be read. Other agents keep throwing.
  const unavailable: Record<string, unknown> = {
    chat: { available: false, reason: 'not_found' },
    search: { hits: [], limited: false, kind: null },
    pendingTool: [],
    pendingAsk: [],
    pendingClaudeQuestions: [],
  }
  const machineOf = (p: TranscriptPane) => of(p).catch((e) => {
    if (p.agent === 'cmd') return null
    throw e
  })
  type Fn<K extends keyof Transcripts> = Transcripts[K] extends (p: TranscriptPane, ...a: infer A) => infer R ? (p: TranscriptPane, ...a: A) => R : never
  const viaPane = <K extends 'chat' | 'preview' | 'latestReply' | 'locate' | 'model' | 'pendingTool' | 'pendingAsk' | 'pendingClaudeQuestions' | 'search'>(k: K) =>
    (async (p: TranscriptPane, ...a: unknown[]) => {
      const t = await machineOf(p)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return t ? (t[k] as any)(await withBirth(p), ...a) : unavailable[k] ?? null
    }) as unknown as Fn<K>

  return {
    chat: viaPane('chat'),
    preview: viaPane('preview'),
    latestReply: viaPane('latestReply'),
    locate: viaPane('locate'),
    model: viaPane('model'),
    pendingTool: viaPane('pendingTool'),
    pendingAsk: viaPane('pendingAsk'),
    pendingClaudeQuestions: viaPane('pendingClaudeQuestions'),
    search: viaPane('search'),
    current: async (p: TranscriptPane, r: ChatResponse) => {
      if (p.agent !== 'cmd') return null
      const t = await machineOf(p)
      return t ? t.current(await withBirth(p), r) : 'gone'
    },
    live: (p: TranscriptPane, r: ChatResponse) =>
      resolved.get(machineOfAddress(deps.pane(p.id)?.coreAddress))?.live(p, r) ?? (p.agent === 'cmd' && r.available ? false : null),
    image: async (p: TranscriptPane, file: string | null, ref: string | null, i: number) => {
      const t = await machineOf(p)
      return t ? t.image(await withBirth(p), file, ref, i) : null
    },
    // Homelab fork: a tool call expanded (GET /api/chat/tool).
    toolCall: async (p: TranscriptPane, file: string | null, line: string | null, id: string | null) => {
      const t = await machineOf(p)
      return t ? t.toolCall(await withBirth(p), file, line, id) : null
    },
    forget: (id: string) => { for (const t of machines.values()) void t.then(x => x.forget(id)).catch(() => {}) },
    // Called with every inventory: the Codex claims need each peer's start time.
    async observe(panes: Pane[]) {
      const by = new Map<string, TranscriptPane[]>()
      for (const p of panes) {
        const m = machineOfAddress(p.coreAddress)
        const tp = p.agent === 'codex' || p.agent === 'agy' ? await withBirth({ id: p.id, agent: p.agent, cwd: p.cwd, status: p.status }).catch(() => p) : p
        by.set(m, [...(by.get(m) || []), tp as TranscriptPane])
      }
      // A machine whose agents all ended is observed too (with none): its caches empty.
      for (const name of machines.keys()) if (!by.has(name)) by.set(name, [])
      for (const [name, list] of by) void forMachine(name).then(t => t.observe(list)).catch(() => {})
    },
  }
}

export type CoreTranscripts = ReturnType<typeof createCoreTranscripts>
