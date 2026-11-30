<script setup lang="ts">
// Conversation: the agent's transcript (without touching the terminal, so
// without resizing the pane the computer is looking at), re-read every 1.5 s while
// the agent works, less often when it rests (see pollDelay; the server replies
// "unchanged" as long as the file has not grown).
// Shown = older pages loaded on demand (`older`, up to
// byte `olderCursor`) + bottom re-read continuously from byte `tailStart`.
import type { ChatItem, ChatResponse, ClaudeQueueEntry, ClaudeScreen, OmpToolView, Pane, QueuedMessage, ToolUpdate } from '#shared/types'
import { readChat, saveChat, touchChat } from '~/utils/offlineCache'
import { mayReadOffline, readOfflineAccess } from '~/utils/offlineAccess'
import { restoreDraft } from '~/utils/queuedCancel'
import { sentSplit } from '~/utils/attachTiles'
import { folderGuesses } from '~/utils/pathFallback'
import { uploadNames, uploadSrc } from '#shared/queuedMatch'
import { userMessageParts } from '~/utils/userMessage'
import { type PendingMessage, type WaitingOn, inputShown, pendingLabel, pendingQueue, rememberSent } from '~/utils/pendingQueue'
import { clampRange, createSelectionSettler, lastLineRect, selectionReplyPos } from '~/utils/selectionReply'
import { addAnswer, addQuote, answerEnd, answerOf, forgetReply, isQuoted, replyTargets, rowOf, rowRef, rowSettled, tableRank, tableRef, tappedAnswer, toggleOkAll, unansweredCount, withQuestions, type Answer } from '~/utils/questionReply'
import { applyToolUpdates, chatReadTimeoutMs, createFlipGuard, createTailLoader, itemKeys, mergeToolUpdates, nextTail, restartsTail, retainToolUpdates, swapTail, tailQuery } from '~/utils/chatTail'
import { missedReply, replyId, sortNewReplies } from '~/utils/typewriter'
import { newestThought } from '~/utils/reasoningReveal'
import { restoredScrollTop, saveReadingPosition } from '~/utils/readingPosition'
import { isStale, noMisses, onError, onUnavailable, type ChatMisses } from '~/utils/chatMiss'
import { findReplyOrigin, parseReply, type ReplyTarget } from '#shared/replyQuote'
import { messageId, messageOf, messageRef, pointRef, refLine, refsIn, sameRef, type Reference } from '#shared/reference'
import { WAKE_LABEL, splitWakes, wakeKindOf, type WakeKind } from '#shared/pm/wakes'
import { cardNoteOf } from '#shared/uiActions'
import { isStartPrompt } from '#shared/pm/alfred'
import type { ProposalAnswer } from '#shared/pm/coordinator'
import type { AutomationProposal } from '#shared/pm/automations'
import { proposalSpot, type PlacedBlock } from '~/utils/proposalPlace'
import { liveRunSpot } from '~/utils/liveRunPlace'
import { OMP_CONSOLE_SHOWN, isOmpGroup, ompConsoleRows, ompTotalMs, ompWall, shellView } from '~/utils/ompTool'
import { keepIfSame, keyedMemo, weakMemo } from '~/utils/keepIfSame'
import { duplicateImages } from '#shared/imageDupes'
import { PLACE_LABELS, stripPosition, type PathFound } from '#shared/filePaths'
import { resolveWritten, writtenFound } from '~/composables/useWrittenPaths'
import { turnOpens as openCards } from '#shared/uiOpen'
import { readAloudEngine, stopSpeaking } from '~/composables/useReadAloud'
import { foldableReply } from '~/utils/wakeReply'
import { TONE_ICON, firstSentence, quietStreaks, runSum, wakeSum, type RunSum, type WakeSum } from '~/utils/wakeSummary'
import { openTaskSheet } from '~/composables/useTaskSheet'
import { QUESTIONS_HOST, type QuestionsHost } from '~/utils/questionsCard'

const props = defineProps<{ pane: Pane, localQueued: OutboxItem[] }>()
// A version of a reply replaced while the agent writes takes its question marks with it.
onMdDropped(forgetReply)
const route = useRoute()
const emit = defineEmits<{ gotoTerm: [], restored: [], quote: [], answered: [caret: number], unanswered: [count: number], opens: [links: string[]], sent: [queued: QueuedMessage | null], choose: [text: string] }>()
const searchOpen = defineModel<boolean>('search', { default: false })

const box = ref<HTMLElement | null>(null)
const listEl = ref<HTMLElement | null>(null)

interface ChatData {
  file: string | null
  token: string
  tailStart: number | null
  older: ChatItem[]
  olderCursor: number
  tail: ChatItem[]
  queue: ClaudeQueueEntry[]
  // Items of a previous read kept on screen until the full re-read replaces
  // them in one step (no empty list in between, see swapTail).
  held?: boolean
}
const fresh = (): ChatData => ({ file: null, token: '', tailStart: null, older: [], olderCursor: 0, tail: [], queue: [] })
const chat = shallowRef<ChatData>(fresh())
const items = computed(() => chat.value.older.concat(chat.value.tail))
const unavailable = ref<ChatResponse['reason'] | null>(null)
// With 'no_integration': what to install, and where (see shared/integrations.ts).
const integration = ref<ChatResponse['integration'] | null>(null)
const loadError = ref<string | null>(null)
const misses = shallowRef<ChatMisses>(noMisses()) // missed polls, view kept
const rendered = ref(false)
// The first message typed in the New sheet, shown until the conversation exists.
const firstPrompt = computed(() => firstPromptOf(props.pane.id))
watch(() => items.value.length, (n) => { if (n) forgetFirstPrompt(props.pane.id) })
const olderBusy = ref(false)
const savedAt = ref<number | null>(null)
const readOnly = computed(() => offlineView.value || paneStale(props.pane))
// The end kept on this device, still not read again after 600 ms: "Read at" over the list.
const cachedTag = useDelayedFlag(computed(() => savedAt.value !== null && !readOnly.value && !netDown.value), 600, 0)
// Nothing kept and the end still loading: its shapes, after 300 ms (ChatSkeleton).
const skeleton = useDelayedFlag(computed(() => !rendered.value && !unavailable.value && !loadError.value))
// The conversation belongs to one process identity: the same id showing
// another agent — or another core address, Herdr session, machine, agent
// session or process start — is another conversation. A new pane object,
// title, status, preview or working directory alone changes none of it
// (a `cd` in the pane keeps its transcript), so the identity is compared
// by value (like the status/preview watcher below).
const identityOf = (p: Pane) => JSON.stringify([
  herdrState.value.session, p.id, p.agent, p.coreAddress, p.agentSession, p.machine, p.bornAt,
])
// Everything shown and every request in flight belongs to this generation.
// A reset turns the old work's success, error and cleanup into no-ops, even
// when file, start and cursor happen to coincide with the new conversation's.
let resetGen = 0
const staleGen = (gen: number) => gen !== resetGen
// The old generation's requests are dropped, and the flags only they were
// holding are released. A reload (a /clear, a compaction, a read from another
// byte) is not a reset: the reader keeps its scroll position, its search and
// what it already knew of the replies.
function invalidate() {
  resetGen++
  olderBusy.value = false
  search.loading = false
  jumping = false
}
// Late Command Code tool outcomes waiting for their call page to load.
const pendingUpdates = new Map<string, ToolUpdate>()
function resetChat(reason: ChatResponse['reason'] | null = null) {
  invalidate()
  pendingUpdates.clear()
  chat.value = fresh()
  unavailable.value = reason
  integration.value = null
  loadError.value = null
  misses.value = noMisses()
  savedAt.value = null
  rendered.value = false
  typing.value = null
  activeThought.value = null
  knownReplies.clear()
  knownThoughts.clear()
  // An interrupted jump or search was the old conversation's: its marks stop
  // with it. The typed query itself is kept.
  search.hits = []
  search.cur = -1
  clearMarks()
  synced = false
  // The scroll state was the old conversation's: the new one opens at its
  // saved place (restoring re-arms the one-time restore) or at the bottom —
  // never held mid-scroll by the previous one.
  stick = true
  held = false
  // A jump (search, quote) leaves the bottom for its own conversation only.
  jumpedAt = 0
  lastTop = 0
  anchor = null
  shown.value = Infinity
  restoring = typeof route.query.hit !== 'string'
}
// Commands in the agent's replies can be run in its shell mode (Run buttons,
// utils/shellCommand.ts); the replies carry `can-run` then.
const canRun = computed(() => canRunIn(props.pane))
// The end kept on this device, read while the network is asked (see onMounted):
// shown only if it comes first.
async function restoreChat() {
  if (!mayReadOffline(readOfflineAccess())) return
  // Online, a kept tail cannot prove it came from the live Command Code
  // process. The explicit offline / stale-pane read-only policy still applies.
  if (props.pane.agent === 'cmd' && !readOnly.value) return
  const id = props.pane.id
  const gen = resetGen
  const saved = await readChat(id)
  if (!saved || unavailable.value || staleGen(gen) || id !== props.pane.id) return
  if (props.pane.agent === 'cmd' && !readOnly.value) return
  // The server answered first: the kept end still tells what this device missed.
  if (synced || rendered.value) { markMissed(saved.items); return }
  // Its replies are known: one the server's answer adds is new to this
  // device, shown at once under the "New" divider (noteReplies).
  for (const it of saved.items) {
    if (it.role === 'assistant') knownReplies.add(replyId(it))
    else if (it.role === 'thinking') knownThoughts.add(replyId(it))
  }
  synced = true
  await apply(() => {
    // With what the agent still holds: a message sent while it works is in no item yet.
    chat.value = { ...fresh(), file: saved.file || null, tail: saved.items, queue: readOnly.value ? [] : saved.queue ?? [], held: true }
    savedAt.value = saved.at
  })
  if (staleGen(gen) || id !== props.pane.id || (props.pane.agent === 'cmd' && !readOnly.value)) return
  touchChat(props.pane.id)
}

// ------------------------------------------------------------ scrolling
// At the end: within a few pixels of the bottom.
const atEnd = (b: HTMLElement) => b.scrollHeight - b.scrollTop - b.clientHeight < 4
// To the end, remembered at once: a scroll up right after is still seen as one.
const pin = (b: HTMLElement) => { b.scrollTop = b.scrollHeight; lastTop = b.scrollTop }
function scrollToEnd(force: boolean) {
  const b = box.value
  if (!b) return
  if (force || (!held && stick)) {
    stick = true
    held = false
    // At once (no frame of a conversation opened at its top), and again once laid out.
    pin(b)
    requestAnimationFrame(() => { if (!unmounted && stick && !held && box.value === b) pin(b) })
  }
}
// Updates the conversation while keeping the current reading position: stuck to the bottom if
// we were there (or on first display), otherwise at the same place.
async function apply(update: () => void, keepScroll = false) {
  const gen = resetGen
  const wasNear = !held && stick
  const first = !rendered.value
  const before = blocks.value.length
  update()
  // Bottom first (see `shown`); what arrives below while blocks wait above stays shown.
  if (first) shown.value = FIRST_BLOCKS
  else if (shown.value !== Infinity) shown.value += Math.max(0, blocks.value.length - before)
  await nextTick()
  // A reset crossed the tick: the new conversation owns the bookkeeping.
  if (staleGen(gen)) return
  rendered.value = true
  if (hiddenBlocks.value) revealLater()
  // Back to a conversation already read: same position (see readingPosition.ts),
  // once its session is known; further up than what is shown: everything first.
  let restoreTop: number | null = null
  if (restoring && chat.value.file && box.value) {
    restoring = false
    if (hiddenBlocks.value && restoredScrollTop(props.pane.id, chat.value.file, box.value.scrollHeight) === 0) await revealAll()
    // The reveal may have crossed a reset: the new conversation positions itself.
    if (staleGen(gen) || !box.value) return
    restoreTop = restoredScrollTop(props.pane.id, chat.value.file, box.value.scrollHeight)
  }
  if (!jumping && searchOpen.value && search.q.length >= 2) applySearchMarks(false)
  else if (restoreTop !== null && !jumping && box.value) {
    stick = false
    box.value.scrollTop = restoreTop
  }
  else if (!keepScroll && (wasNear || first)) scrollToEnd(true)
}
// Opened on a search result: that is what we show.
let restoring = typeof route.query.hit !== 'string'
// Following the end: the conversation stays at the bottom when the area shrinks
// (agent question, keyboard, attached photos) or when content arrives or grows
// (typewriter). On only from the bottom; the reader scrolling up turns it off at
// once, and only the bottom again (or the jump button) turns it back on.
let stick = true
let lastTop = 0
// After a one-tap answer (holdScroll): nothing sticks it again, neither the
// scroll events that follow nor a status change, until the reader scrolls
// or the draft is sent or emptied.
let held = false
// The last scroll gesture (wheel, touch drag, pointer on the box, or scroll
// keys on the document outside editable fields): a scroll away from the bottom
// is the reader's intent only right after one (or while the pointer stays held
// down on the box, e.g. dragging the scrollbar). The composer's autoresize pass
// collapses the field to one row and back on every keystroke, which truncates
// the box's scrollTop without moving the reader — a scroll event with no
// gesture behind it, undone below before it paints.
let gestureUntil = 0
let pointerHeld = false
const GESTURE_MS = 400
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '])
function onGesture() { gestureUntil = Date.now() + GESTURE_MS }
function hasGesture(now = Date.now()) { return pointerHeld || now <= gestureUntil }
function onPointerDown() {
  pointerHeld = true
  onGesture()
}
function onPointerEnd() { pointerHeld = false }
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if ((target as HTMLElement).isContentEditable) return true
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .composer, .xterm'))
}
function onDocumentKey(e: KeyboardEvent) {
  if (e.defaultPrevented || e.altKey || !SCROLL_KEYS.has(e.key)) return
  if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return
  onGesture()
}
// A jump of the app's own (a quote's original, a search hit, an unanswered
// question) leaves the bottom on purpose: its smooth scroll starts at the end,
// so the animation's first frames still read "at the end" — re-arming the
// following there would make the next frame a scroll away to undo, and the
// jump would never leave the bottom. For a moment after a jump its own scroll
// events are bookkeeping only.
let jumpedAt = 0
const JUMP_MS = 1000
// A jump leaves the end, and its scroll belongs to it.
function leaveEnd() {
  stick = false
  jumpedAt = Date.now()
}
function onUserScroll(e: Event) {
  onGesture()
  held = false
  if (e instanceof WheelEvent && e.deltaY < 0) stick = false
  interruptThought()
  clearFresh()
}
let ro: ResizeObserver | null = null
onMounted(() => {
  ro = new ResizeObserver(() => {
    const b = box.value
    if (b && stick) pin(b)
    else keepAnchor()
  })
  if (box.value) ro.observe(box.value)
  // Content that grows afterwards (images loaded, blocks expanded).
  if (listEl.value) ro.observe(listEl.value)
  document.addEventListener('keydown', onDocumentKey)
  window.addEventListener('pointerup', onPointerEnd, true)
  window.addEventListener('pointercancel', onPointerEnd, true)
  window.addEventListener('blur', onPointerEnd)
})
onBeforeUnmount(() => {
  if (box.value && rendered.value) saveReadingPosition(props.pane.id, chat.value.file, box.value)
  // Leaving the pane stops the reply it was reading aloud.
  stopSpeaking(`${props.pane.id}:`)
})
onUnmounted(() => {
  ro?.disconnect()
  pointerHeld = false
  document.removeEventListener('keydown', onDocumentKey)
  window.removeEventListener('pointerup', onPointerEnd, true)
  window.removeEventListener('pointercancel', onPointerEnd, true)
  window.removeEventListener('blur', onPointerEnd)
})
function onScroll() {
  const b = box.value
  if (!b) return
  lastScroll = Date.now()
  codeMenu.open = false
  if (!held && Date.now() - jumpedAt >= JUMP_MS) {
    if (atEnd(b)) stick = true
    else if (b.scrollTop < lastTop - 1) {
      if (hasGesture()) stick = false
      // Not a gesture (the composer's collapse, an anchor correction): put the
      // view back. The scroll event dispatches before paint, so the undo is
      // never seen.
      else if (stick) { pin(b); return }
    }
  }
  lastTop = b.scrollTop
  if (!stick) findAnchor()
  // Infinite scrolling upwards: the blocks not shown yet, then the older pages.
  if (hiddenBlocks.value) { if (b.scrollTop < 1500) revealMore(MORE_BLOCKS * 2) }
  else if (b.scrollTop < 400 && rendered.value) loadOlder()
}
// The jump button (UChatMessages) follows the end again at once, even while it grows.
function onJump(e: Event) {
  if ((e.target as Element | null)?.closest?.('.hw-jump')) scrollToEnd(true)
}
// Scrolled up, content above that changes height (images, folding) leaves the
// view where it is. Browsers with scroll anchoring do it themselves; elsewhere
// (Safari) the block at the top of the view keeps its place.
const nativeAnchor = typeof CSS !== 'undefined' && CSS.supports?.('overflow-anchor', 'auto')
let anchor: { el: Element, top: number } | null = null
function findAnchor() {
  anchor = null
  const b = box.value
  const l = listEl.value
  if (nativeAnchor || !b || !l) return
  const top = b.getBoundingClientRect().top
  for (let i = l.children.length - 1; i >= 0; i--) {
    const r = l.children[i]!.getBoundingClientRect()
    if (r.top <= top || i === 0) { anchor = { el: l.children[i]!, top: r.top - top }; return }
  }
}
function keepAnchor() {
  const b = box.value
  if (b && anchor?.el.isConnected) {
    const moved = anchor.el.getBoundingClientRect().top - b.getBoundingClientRect().top - anchor.top
    if (Math.abs(moved) >= 1) b.scrollTop += moved
  }
  findAnchor()
}

// ------------------------------------------------------------ bottom first
// A conversation opens with its last FIRST_BLOCKS blocks only: creating the ~160
// blocks of a page at once held the main thread for a second or more, for 5 on
// screen. The ones above follow a few at a time while the page is idle, or at
// once when scrolling up to them; search, a search result and "show original"
// show them all first. `shown` counts the blocks rendered from the bottom.
const FIRST_BLOCKS = 30
const MORE_BLOCKS = 10
const shown = ref(Infinity)
const hiddenBlocks = computed(() => Math.max(0, blocks.value.length - shown.value))
const visibleBlocks = computed(() => (hiddenBlocks.value ? blocks.value.slice(hiddenBlocks.value) : blocks.value))
// A coordinator's workflow changes: each card (ProposalCard) under the last
// reply of the turn that proposed it (utils/proposalPlace.ts), the one waiting
// last; its turn with no reply yet, the conversation's end (one not in view
// shows nowhere). Keyed by that reply ('' for the end).
const coord = computed(() => coordinatorOf(props.pane))
const msOf = (it: { ts?: string | null }) => (it.ts ? { ms: new Date(it.ts).getTime() } : {})
const turnOpens = (b: PlacedBlock) => fromUser(b as Block) || b.k === 'wake'
// When a block was written (a thought's or a job's ms is its duration).
const blockTime = (b: PlacedBlock) => (b.k === 'thinking' || b.k === 'job' ? undefined : b.ms)
const proposalCards = computed(() => {
  const c = coord.value, cards = new Map<string, { key: string, answer?: ProposalAnswer, auto?: AutomationProposal }[]>()
  const place = (at: number | undefined, key: string, more: { answer?: ProposalAnswer, auto?: AutomationProposal } = {}) => {
    const spot = at === undefined ? null : proposalSpot(blocks.value, at, turnOpens, blockTime)
    if (spot !== null) cards.set(spot, [...cards.get(spot) ?? [], { key, ...more }])
  }
  c?.answers?.forEach((a, i) => place(a.proposedAt, `a${i}:${a.proposedAt}`, { answer: a }))
  if (c?.proposal) place(c.proposal.at, 'pending')
  // Its automation proposals (AutomationProposalCard), the same way.
  c?.automationProposals?.forEach(p => place(p.at, `auto:${p.id}`, { auto: p }))
  return cards
})
const proposalKey = computed(() => [...proposalCards.value].find(([, l]) => l.some(x => !x.answer && !x.auto))?.[0] ?? null)
// The user's request it follows: the last message they sent before the card.
const proposalSaidKey = computed(() => {
  if (proposalKey.value === null || !coord.value?.proposal?.said) return null
  const end = proposalKey.value ? blocks.value.findIndex(b => b.key === proposalKey.value) : blocks.value.length
  return blocks.value.slice(0, end).findLast(b => b.k === 'user')?.key ?? null
})
let lastScroll = 0
let revealTimer = false
let unmounted = false
onUnmounted(() => { unmounted = true })
// More blocks above, the reading position kept.
async function revealMore(n: number) {
  if (!hiddenBlocks.value) return
  const gen = resetGen
  const b = box.value
  const fromBottom = b ? b.scrollHeight - b.scrollTop : 0
  shown.value = n === Infinity ? Infinity : blocks.value.length - hiddenBlocks.value + n
  await nextTick()
  // An old reveal must not reposition the new conversation.
  if (staleGen(gen)) return
  if (b) b.scrollTop = b.scrollHeight - fromBottom
}
const revealAll = () => revealMore(Infinity)
// The next few, once the page is idle (not while scrolling: a block added above
// would stop an iPhone's momentum).
function revealLater() {
  if (revealTimer || unmounted) return
  revealTimer = true
  const run = () => {
    revealTimer = false
    if (unmounted || !hiddenBlocks.value) return
    // Keep the first visible commit small even when the skeleton's minimum
    // duration outlasts the network response.
    if (skeleton.value || Date.now() - lastScroll < 400 || document.hidden) return revealLater()
    revealMore(MORE_BLOCKS).then(() => { if (hiddenBlocks.value) revealLater() })
  }
  const idle = (globalThis as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback
  if (idle) idle(run, { timeout: 3000 })
  else setTimeout(run, 250)
}
function interruptThought() { activeThought.value = null }

// ------------------------------------------------------------ typewriter
// Only a reply that arrives while following the conversation is revealed
// (ChatMarkdown): never on first load, on return to the app or after
// being offline, nor for older slices. Replies this device never showed,
// found by such a read, show at once under a "New" divider for a moment
// (`freshId`), unless nothing was known yet (first open on this device).
const knownReplies = new Set<string>()
const knownThoughts = new Set<string>()
const activeThought = ref<{ id: string, at: number } | null>(null)
const typing = ref<{ id: string, at: number } | null>(null)
const freshId = ref<string | null>(null)
let freshTimer: ReturnType<typeof setTimeout> | undefined
const FRESH_MS = 6000
// The first block of that reply, or the agent's name heading it: the divider goes above.
const freshKey = computed(() => {
  if (!freshId.value) return null
  const list = blocks.value
  const i = list.findIndex(b => b.k === 'assistant' && b.id === freshId.value)
  if (i < 0) return null
  return list[i - 1]?.k === 'who' ? list[i - 1]!.key : list[i]!.key
})
watch(() => props.pane.id, clearFresh)
onUnmounted(() => clearTimeout(freshTimer))
function clearFresh() { clearTimeout(freshTimer); freshId.value = null }
let synced = false // replies known: first load from the server, or the end kept on this device
// Read live from the server since opening, without going to the background or offline since.
let followed = false
watch(pageVisible, (v) => { if (!v) { followed = false; interruptThought() } })
watch(offlineView, (v) => { if (v) { followed = false; interruptThought() } })
function noteReplies(list: ChatItem[]) {
  // A server answer means the app is online, even while the home state shown
  // is still the one kept on this device (offlineView, at startup).
  const following = synced && followed
  const reveal = !searchOpen.value && !paneStale(props.pane)
  const thought = newestThought(knownThoughts, list.filter(i => i.role === 'thinking').map(replyId), following && reveal)
  if (thought) activeThought.value = { id: thought, at: Date.now() }
  const r = sortNewReplies(knownReplies, list.filter(i => i.role === 'assistant').map(replyId),
    { following, animate: reveal && typewriterActive.value && !thought, baseline: synced })
  followed = true
  synced = true
  if (r.typing) typing.value = { id: r.typing, at: Date.now() }
  if (r.fresh) showFresh(r.fresh)
}
function showFresh(id: string) {
  clearFresh()
  freshId.value = id
  freshTimer = setTimeout(clearFresh, FRESH_MS)
}
function markMissed(kept: ChatItem[]) {
  if (freshId.value || typing.value) return
  const id = missedReply(kept, items.value)
  if (id) showFresh(id)
}
const typingAt = (id: string) => (typing.value && typing.value.id === id ? typing.value.at : null)
function typingDone(id: string) { if (typing.value?.id === id) typing.value = null }
watch([typewriterActive, searchOpen], ([on, s]) => { if (!on || s) typing.value = null; if (s) interruptThought() })
function thoughtTyping(id: string) { return activeThought.value?.id === id ? activeThought.value.at : null }
function thoughtDone(id: string) { if (activeThought.value?.id === id) interruptThought() }

// ------------------------------------------------------------ chargement
async function copyIntegration() {
  if (!integration.value) return
  haptic()
  try {
    await navigator.clipboard.writeText(integration.value.command)
    toast(tl('Command copied.', 'Commande copiée.'))
  } catch { toast(t('Copy failed'), true) }
}

// One re-read at a time (utils/chatTail.ts): `false` = done, `true` = run
// again at once, with the lock still held.
const chatIntent = useChatIntent()
async function loadStep(current: () => boolean): Promise<boolean> {
  const pane = props.pane.id
  const gen = resetGen
  const stale = () => !current() || pane !== props.pane.id || staleGen(gen)
  try {
    const firstRead = chat.value.tailStart === null
    const openedAt = performance.now()
    const ready = firstRead ? await chatIntent.take(props.pane) : undefined
    if (stale()) return false
    const startedAt = Date.now()
    const r = ready || await api<ChatResponse>(`/api/chat?${tailQuery(pane, chat.value)}`, undefined, AbortSignal.timeout(chatReadTimeoutMs(props.pane.agent, firstRead)))
    // From the open to the answer, a preloaded read included (its own time: useChatIntent).
    if (import.meta.dev && firstRead) console.debug(`[chat] first read (${ready ? 'preloaded' : 'direct'}, ${props.pane.machine ? 'remote' : 'local'}): ${Math.round(performance.now() - openedAt)} ms`)
    if (stale()) return false
    if (!r.available) {
      // Any list on screen counts, the end kept on this device too: a server
      // that just restarted answers "not found" for a while (no blank list).
      // Command Code's selection server is authoritative, so no missed-poll grace applies.
      if (props.pane.agent !== 'cmd') {
        const m = onUnavailable(misses.value, items.value.length > 0)
        misses.value = m.next
        if (!m.clear) return false
      }
      resetChat(r.reason || 'unsupported')
      integration.value = r.reason === 'no_integration' ? r.integration || null : null
      // Conversation opened before its first reply: that reply is new.
      synced = true
      followed = true
      return false
    }
    unavailable.value = null
    integration.value = null
    loadError.value = null
    // The transcript as it was at `startedAt`: sent messages it lacks may go (see utils/outbox.ts).
    if (!ready) outboxRead(pane, startedAt)
    if (misses.value.misses || misses.value.errors) misses.value = noMisses()
    if (r.unchanged) return false
    savedAt.value = null
    // New session (/clear, new agent), or a bottom read from another byte:
    // we start again from the bottom (utils/chatTail.ts), keeping what is
    // shown until that read replaces it. Only the old generation's requests
    // are dropped: the reader's scroll, search and known replies stay. The
    // older request still in flight belongs to the old generation — its
    // finally will not free our busy flag, so invalidate() releases it.
    if (r.reload || restartsTail(chat.value, r)) {
      invalidate()
      chat.value = { ...fresh(), tail: items.value, queue: chat.value.queue, held: true }
      synced = false
      return true
    }
    // Incremental reply that does not fit our list: ask for it in full.
    const tail = nextTail(chat.value.tail, r)
    if (!tail) {
      chat.value = { ...chat.value, token: '' }
      return true
    }
    // Late Command Code outcomes: pending + this reply once, newest revision
    // per id, applied immutably to the tail AND retained older pages.
    const updates = mergeToolUpdates(pendingUpdates, r.toolUpdates)
    await apply(() => {
      const c = { ...chat.value }
      if (c.tailStart === null) {
        c.tailStart = r.start ?? 0
        c.olderCursor = r.start ?? 0
      }
      c.file = r.file || null
      c.token = r.token || ''
      c.tail = applyToolUpdates(c.held ? swapTail(c.tail, tail) : tail, updates)
      c.held = false
      c.older = applyToolUpdates(c.older, updates)
      c.queue = r.queue || []
      chat.value = c
      noteReplies(c.tail)
    })
    // The tick inside apply may have crossed a reset: the items now held
    // belong to the new conversation and must not be saved under `pane`.
    if (stale()) return false
    retainToolUpdates(pendingUpdates, [chat.value.tail, chat.value.older], updates)
    saveChat(pane, items.value, chat.value.file, chat.value.queue)
    // Paint the prepared tail first, then revalidate using its token and cursor.
    if (ready) return true
  } catch (err) {
    if (stale()) return false
    if (!items.value.length) loadError.value = (err as Error).name === 'TimeoutError'
      ? t('The conversation took too long to load. Retry.') : (err as Error).message
    else misses.value = onError(misses.value)
  }
  return false
}
const tailLoader = createTailLoader(loadStep)
const loadChat = tailLoader.load
// Another conversation in the same spot: its end kept on this device is not a
// copy of the one now shown, and what scroll position was saved belongs to the
// one we are leaving. Everything reloads — including what the pane-id watcher
// only invalidated before (a state push itself lands here, as a pane object).
let openPaneId = props.pane.id
watch(() => identityOf(props.pane), () => {
  if (box.value && rendered.value) saveReadingPosition(openPaneId, chat.value.file, box.value)
  openPaneId = props.pane.id
  resetChat()
  tailLoader.invalidate()
  if (!offlineView.value) loadChat()
})
// A Command Code transcript is only shown from a kept copy while read-only:
// once live again, drop the offline copy and load the live selection.
watch(readOnly, (ro, was) => {
  if (ro || !was || props.pane.agent !== 'cmd' || savedAt.value === null) return
  resetChat()
  tailLoader.invalidate()
  loadChat()
})

// Older slice, keeping on screen what we were reading.
async function loadOlder() {
  if (olderBusy.value || !(chat.value.olderCursor > 0)) return
  olderBusy.value = true
  const gen = resetGen
  const pane = props.pane.id
  const file = chat.value.file
  const before = chat.value.olderCursor
  try {
    const r = await api<ChatResponse>(`/api/chat?pane=${encodeURIComponent(pane)}&before=${before}${props.pane.agent === 'cmd' ? `&since=${encodeURIComponent(chat.value.token)}` : ''}`, undefined, AbortSignal.timeout(chatReadTimeoutMs(props.pane.agent, true)))
    if (pane !== props.pane.id || r.file !== file || chat.value.olderCursor !== before || staleGen(gen)) return
    if (r.stale) return
    if (!r.available) {
      if (props.pane.agent === 'cmd') {
        toast(t('Conversation not found'), true)
        resetChat('not_found')
      }
      return
    }
    if (r.reload) {
      // An expired daemon cursor: read a fresh tail, keeping what is shown until then.
      // Not a reset: the reader keeps its scroll position, search and known replies.
      invalidate()
      chat.value = { ...fresh(), tail: items.value, queue: chat.value.queue, held: true }
      synced = false
      await loadChat()
      return
    }
    // Command Code paging is stateless by byte offset: a page below `before`
    // is not an older page, so reload cleanly from the bottom instead of splicing.
    // Like any reload, it drops the old requests and keeps the reader where it was.
    if (props.pane.agent === 'cmd' && !r.older) {
      invalidate()
      chat.value = { ...fresh(), tail: items.value, queue: chat.value.queue, held: true }
      synced = false
      await loadChat()
      return
    }
    const b = box.value
    const fromBottom = b ? b.scrollHeight - b.scrollTop : 0
    const updates = mergeToolUpdates(pendingUpdates, r.toolUpdates)
    await apply(() => {
      shown.value = Infinity
      chat.value = {
        ...chat.value,
        older: applyToolUpdates((r.items || []).concat(chat.value.older), updates),
        tail: applyToolUpdates(chat.value.tail, updates),
        // Rewritten JSONL may return a later byte offset: stop, as before.
        olderCursor: (r.cursorKind === 'opaque' ? (r.start ?? 0) !== before : (r.start ?? 0) < before) ? (r.start ?? 0) : 0,
      }
    }, true)
    // A reset crossed the tick inside apply: the new conversation owns scroll,
    // busy flag and the copy kept on this device.
    if (staleGen(gen)) return
    retainToolUpdates(pendingUpdates, [chat.value.tail, chat.value.older], updates)
    saveChat(pane, items.value, chat.value.file, chat.value.queue)
    if (b) b.scrollTop = b.scrollHeight - fromBottom
  } catch (err) {
    if (staleGen(gen)) return
    toast((err as Error).message, true)
  } finally {
    if (!staleGen(gen)) olderBusy.value = false
  }
}

onMounted(() => {
  // The network at once, the kept end alongside (shown only if it comes first).
  Promise.all([loadChat(), restoreChat()]).then(jumpToResult)
})
watch(pageVisible, (v) => { if (v) loadChat() })

// ------------------------------------------------------------ rendu
// Short tool nouns: written as pairs because "Read" or "Search" mean something else elsewhere.
const TOOL_COMMAND = tl('Command', 'Commande'), TOOL_EDIT = tl('Edit', 'Modif'), TOOL_SUBAGENT = tl('Subagent', 'Sous-agent')
const TOOL_LABEL: Record<string, string> = {
  Bash: TOOL_COMMAND, Read: tl('Read', 'Lecture'), Write: tl('Write', 'Écriture'), Edit: TOOL_EDIT, MultiEdit: TOOL_EDIT, Grep: tl('Search', 'Recherche'),
  Glob: tl('Files', 'Fichiers'), WebFetch: 'Web', WebSearch: tl('Web search', 'Recherche web'), Task: TOOL_SUBAGENT, Agent: TOOL_SUBAGENT,
  TodoWrite: tl('Tasks', 'Tâches'), exec: TOOL_COMMAND, shell: TOOL_COMMAND, apply_patch: TOOL_EDIT,
  // Antigravity (`agy`) tool names.
  run_command: TOOL_COMMAND, write_to_terminal: TOOL_COMMAND, read_file: tl('Read', 'Lecture'), view_file: tl('Read', 'Lecture'),
  write_file: tl('Write', 'Écriture'), edit_file: TOOL_EDIT, multi_edit_file: TOOL_EDIT, replace_file_content: TOOL_EDIT,
  grep_search: tl('Search', 'Recherche'), codebase_search: tl('Search', 'Recherche'), find_by_name: tl('Files', 'Fichiers'), list_dir: tl('Files', 'Fichiers'),
  search_web: tl('Web search', 'Recherche web'), read_url_content: 'Web', invoke_subagent: TOOL_SUBAGENT, view_code_item: tl('Read', 'Lecture'),
  // Hermes Agent tool names (read_file and write_file above).
  terminal: TOOL_COMMAND, patch: TOOL_EDIT, delegate_task: TOOL_SUBAGENT, web_extract: 'Web',
}
TOOL_LABEL.search_files = TOOL_LABEL.Grep!
TOOL_LABEL.web_search = TOOL_LABEL.WebSearch!
const TOOL_ICON: Record<string, string> = {
  Bash: 'i-lucide-terminal', exec: 'i-lucide-terminal', shell: 'i-lucide-terminal',
  Read: 'i-lucide-file-text', Write: 'i-lucide-file-plus', Edit: 'i-lucide-file-pen', MultiEdit: 'i-lucide-file-pen',
  apply_patch: 'i-lucide-file-pen', NotebookEdit: 'i-lucide-file-pen', Grep: 'i-lucide-text-search', Glob: 'i-lucide-folder-search',
  WebFetch: 'i-lucide-globe', WebSearch: 'i-lucide-search', Task: 'i-lucide-bot', Agent: 'i-lucide-bot',
  TodoWrite: 'i-lucide-list-todo', AskUserQuestion: 'i-lucide-message-circle-question',
  run_command: 'i-lucide-terminal', write_to_terminal: 'i-lucide-terminal',
  read_file: 'i-lucide-file-text', view_file: 'i-lucide-file-text', view_code_item: 'i-lucide-file-text',
  write_file: 'i-lucide-file-plus', edit_file: 'i-lucide-file-pen', multi_edit_file: 'i-lucide-file-pen', replace_file_content: 'i-lucide-file-pen',
  grep_search: 'i-lucide-text-search', codebase_search: 'i-lucide-text-search', find_by_name: 'i-lucide-folder-search', list_dir: 'i-lucide-folder-search',
  search_web: 'i-lucide-search', read_url_content: 'i-lucide-globe', invoke_subagent: 'i-lucide-bot',
  send_message: 'i-lucide-message-square', ask_question: 'i-lucide-message-circle-question',
  terminal: 'i-lucide-terminal', patch: 'i-lucide-file-pen', search_files: 'i-lucide-text-search',
  web_search: 'i-lucide-search', web_extract: 'i-lucide-globe', delegate_task: 'i-lucide-bot',
}
// Codex "exec" runs code: a shell command, or another tool (write_stdin…).
// Tool summary: the task count comes from the server in English ("3 tasks").
const toolText = (tool: ChatItem) => (tool.name === 'TodoWrite' ? t(tool.text || '') : tool.text)
const isOtherTool = (tool: ChatItem) => tool.name === 'exec' && /^\w+$/.test(tool.text || '')
const toolLabel = (tool: ChatItem) => isOtherTool(tool) ? t('Tool') : TOOL_LABEL[tool.name || ''] || tool.name || ''
const toolIcon = (tool: ChatItem) => (tool.error ? 'i-lucide-circle-x' : isOtherTool(tool) ? 'i-lucide-wrench' : TOOL_ICON[tool.name || ''] || 'i-lucide-wrench')
// Collapsed action block: its last action.
const groupSuffix = (tool: ChatItem) => `${toolLabel(tool)} · ${tool.text}`
// omp's calls: a console of the last ones, the earlier ones unfolded on demand.
const ompRows = (b: { key: string, list: ChatItem[] }) => ompConsoleRows(b.list, isOpen(b.key))
// omp notes (custom_message shown): [label, icon] per kind.
const NOTICE: Record<string, [string, string]> = {
  'advisor': ['Advisor', 'i-lucide-lightbulb'],
  'async-result': ['Background job done', 'i-lucide-circle-check'],
  'irc:incoming': ['Agent message', 'i-lucide-message-square'],
  'launch-completion': ['Process', 'i-lucide-cpu'],
  'lsp-late-diagnostic': ['Diagnostics', 'i-lucide-triangle-alert'],
  'background-tan-dispatch': ['Background task', 'i-lucide-bot'],
  // Prompt a scheduled task gave Claude Code (see server/utils/transcripts.ts).
  'scheduled': ['Scheduled task', 'i-lucide-clock'],
}

// `in`: the folds (a wake, a run of routine wakes) that must be open for it to show.
type Block = ({ k: 'day', key: string, label: string }
  // `own`: it opens a turn the agent took by itself (a background task finished…).
  | { k: 'who', key: string, own?: boolean }
  // `shared`: a wake Claude took in one turn with the user's own message (its answer is the user's too).
  | { k: 'user', key: string, text: string, pasted?: string[], srcs: string[], files: { path: string, name: string }[], time: string | null, at: string | null, ts: string | null, reply: ReplyTarget | null, origin: string | null, wake: WakeKind | null, ms?: number, shared?: true }
  // `rid`: its code in the references to it (shared/reference.ts messageId).
  | { k: 'assistant', key: string, id: string, rid: string, text: string, html: string, time: string | null, ts: string | null, endsTurn: boolean, ms?: number }
  | { k: 'thinking', key: string, id: string, text: string, html: string, ms: number | undefined }
  | { k: 'job', key: string, id: string, tool: string, out: string, ms: number | undefined, error: boolean }
  // `cmd`: a local '/' command the user ran.
  | { k: 'system', key: string, text: string, full?: string, cmd?: boolean, ms?: number }
  | { k: 'notice', key: string, label: string, icon: string, html: string, long: boolean, scheduled?: boolean, ms?: number }
  // The agent's turn failed (omp: usage limit, credit balance, stalled stream…).
  | { k: 'error', key: string, text: string, long: boolean }
  | { k: 'ompRun', key: string, tool: ChatItem & { omp: OmpToolView }, ms?: number }
  | { k: 'tools', key: string, list: ChatItem[], live: boolean }
  | { k: 'turn', key: string, text: string, ts: string | null, copy: string | null, reply: string | null }
  // A wake: one compact row, the coordinator's answer under it (see foldWakes).
  // The user's click on a card, told to the agent (shared/uiActions.ts cardNote): a muted row.
  | { k: 'card', key: string, text: string, time: string | null, at: string | null }
  // `sum`: its kind, tasks and short label, read from its text (utils/wakeSummary.ts).
  | { k: 'wake', key: string, kind: WakeKind, head: string, text: string, time: string | null, at: string | null, answer: string | null, loud: boolean, sum: WakeSum, ms?: number }
  // `sum`: the run's counts by kind and their tasks.
  | { k: 'wakes', key: string, n: number, from: string | null, to: string | null, sum: RunSum }
  // Consecutive quiet wakes inside an open run: one more fold.
  | { k: 'quiet', key: string, n: number, from: string | null, to: string | null }) & { in?: string[] }

// Images of a transcript item (a user message, or what a tool returned),
// re-read on demand from its line (ref = its position in the file).
function itemImageSrcs(it: ChatItem): string[] {
  const file = chat.value.file
  const srcs: string[] = []
  if (!it.ref || !it.images || !file) return srcs
  for (let k = 0; k < it.images; k++) {
    srcs.push(`/api/chat/image?pane=${encodeURIComponent(paneId.value)}&file=${encodeURIComponent(file)}&ref=${it.ref}&i=${(it.imageAt || 0) + k}`)
  }
  return srcs
}
// Image srcs of actions that only repeat an image shown higher up.
const dupeSrcs = computed(() => {
  const dupes = duplicateImages(items.value)
  const out = new Set<string>()
  if (!dupes.size) return out
  for (const it of items.value) {
    if (!it.hashes || it.role === 'user') continue
    itemImageSrcs(it).forEach((src, k) => { if (dupes.has(`${it.ref}:${(it.imageAt || 0) + k}`)) out.add(src) })
  }
  return out
})
// At most 6 thumbnails under an action ("+N" opens the rest).
const TOOL_THUMB_MAX = 6
// Images of actions whose row is not on screen (collapsed block): kept
// visible under the block.
function hiddenToolImages(b: Block & { k: 'tools' }): string[][] {
  const shown: readonly ChatItem[] = isOmpGroup(b.list) ? ompRows(b).rows : b.list.length <= 3 || isOpen(b.key) ? b.list : []
  return b.list.filter(x => x.images && !shown.includes(x)).map(itemImageSrcs).filter(s => s.length)
}

// A block's HTML, rendered when first read: only the blocks shown (and the last
// reply, for its questions) pay for their Markdown.
function lazyHtml<T extends object>(b: T, render: () => string): T & { html: string } {
  let html: string | undefined
  return Object.defineProperty(b, 'html', { get: () => (html ??= render()), enumerable: true }) as T & { html: string }
}

const openTools = reactive(new Set<string>())
// Small flags read by `blocks` instead of the pane itself: a live state push
// (new preview, new screen…) changes the pane object, but rebuilds the blocks
// only when one of these flips.
const paneId = computed(() => props.pane.id)
// A reply whose rendered HTML holds a task list: its checkboxes can be ticked (ChatMarkdown.vue `check`).
const hasTaskList = (b: { text: string, html: string }) => /\[[ xX]\]/.test(b.text) && /<input\b[^>]*type="checkbox"/.test(b.html)
const working = computed(() => !readOnly.value && props.pane.status === 'working')
const blocked = computed(() => !readOnly.value && props.pane.status === 'blocked')
const pendingPrompt = computed(() => Boolean(props.pane.pendingPrompt))
// Read by the template instead of `pane.*`: the conversation sits in one slot,
// and a read of the pane there re-renders every message on every push.
const agent = computed(() => props.pane.agent)
// Alfred's conversation: its replies are headed with its name, not the agent's.
const alfredHere = computed(() => isAlfredPane(props.pane))
const hasDraft = computed(() => Boolean(props.pane.draft || props.pane.queueSendNow))
// The same object while nothing it shows changed; `sending` too, or "Sending…" stays after the server is done (WHR-472).
const unsentPane = computed<Pane>(old => (old && old.id === props.pane.id && old.queueSendNow === props.pane.queueSendNow && old.sending === props.pane.sending
  && old.inputText === props.pane.inputText && JSON.stringify(old.draft) === JSON.stringify(props.pane.draft) ? old : props.pane))
const waitFor = computed(() => waitingOn(props.pane))
// Same props objects for the messages on each render (none built inline).
// A user message: its attachments on their own row above the bubble
// (MsgAttachments), the bubble holds only its text (none: no bubble).
const userParts = weakMemo((b: Block & { k: 'user' }) => [{ type: 'text' as const, text: b.text || ' ' }])
const userUi = keyedMemo((root: string) => ({ root, container: 'msg-c', content: 'msg-bubble' }))
const userRoot = (b: Block & { k: 'user' }) => (sentSplit(b.text, b.pasted).text.trim() ? 'msg msg-user' : 'msg msg-user msg-no-text')
const textParts = weakMemo((b: { text: string }) => [{ type: 'text' as const, text: b.text }])
const aiUi = keyedMemo((root: string) => ({ root, container: 'msg-c', content: 'md' }))
const pendingUi = keyedMemo((root: string) => ({ root, container: 'msg-c', content: root.includes(' queued') ? 'msg-bubble queued' : 'msg-bubble' }))
const firstParts = keyedMemo((text: string) => [{ type: 'text' as const, text }])
// omp rows always carry their parsed call (isOmpGroup).
type OmpToolItem = ChatItem & { omp: OmpToolView }
const MSGS_UI = { root: 'chat-msgs', viewport: 'hw-jump-vp', autoScroll: 'hw-jump' }
const FIRST_UI = { root: 'msg msg-user msg-pending', container: 'msg-c', content: 'msg-bubble' }
const THINKING_UI = { root: 'omp-thinking', trigger: 'omp-thinking-head', label: 'omp-thinking-label', content: 'omp-thinking-content', body: 'omp-thinking-body' }
const TOOL_UI = { root: 'tool', trigger: 'tool-trigger', label: 'tool-label', suffix: 'tool-suffix', leading: 'tool-leading' }
// Homelab fork: a tool with its call known (Claude, Codex) expands to what it did (ToolCallDetail).
const TOOL_OPEN_UI = { ...TOOL_UI, body: 'tool-body', trailingIcon: 'tool-chev' }
const TOOL_GROUP_UI = { root: 'tool group', trigger: 'tool-trigger', label: 'tool-label', suffix: 'tool-suffix', leading: 'tool-leading', body: 'tool-body', trailingIcon: 'tool-chev' }

// Re-read of the conversation: every 1.5 s while the agent works or waits on
// the user, every few seconds when it rests. A status or preview change in the
// live state re-reads it at once (the agent started, replied or stopped).
const CHAT_POLL_ACTIVE_MS = 1500
const CHAT_POLL_IDLE_MS = 6000
const pollDelay = computed(() => (working.value || blocked.value || pendingPrompt.value ? CHAT_POLL_ACTIVE_MS : CHAT_POLL_IDLE_MS))
let pollTimer: ReturnType<typeof setTimeout> | undefined
let pollStopped = false
const pollNow = () => { if (!document.hidden && !offlineView.value) loadChat() }
function schedulePoll() {
  clearTimeout(pollTimer)
  if (pollStopped) return
  pollTimer = setTimeout(() => { pollNow(); schedulePoll() }, pollDelay.value)
}
onMounted(schedulePoll)
onUnmounted(() => { pollStopped = true; clearTimeout(pollTimer) })
watch(pollDelay, schedulePoll)
// Two sources, compared one by one: a getter returning a new array would fire
// on every push (a new pane object), not only when one of them changes.
watch([() => props.pane.status, () => props.pane.preview], () => { pollNow(); schedulePoll() })

// The list the blocks show (createFlipGuard): never empty while it alternates.
let steadyItems = createFlipGuard()
watch(() => props.pane.id, () => { steadyItems = createFlipGuard() })
const steadyList = computed(() => steadyItems(items.value))
// The guard keeps a list the reads just emptied: no empty state over it either.
const holding = computed(() => steadyList.value !== items.value)
const shownUnavailable = computed(() => (holding.value ? null : unavailable.value))
const blocks = computed<Block[]>(() => {
  const out: Block[] = []
  const list = steadyList.value
  let tools: ChatItem[] = []
  // Stable key of an action block (keeps its expanded state when older
  // pages are added above).
  const seen = new Map<string, number>()
  const flush = () => {
    if (!tools.length) return
    const f = tools[0]!
    const base = `t:${f.ts}:${f.text}`
    const n = seen.get(base) || 0
    seen.set(base, n + 1)
    out.push({ k: 'tools', key: `${base}#${n}`, list: tools, live: false })
    tools = []
  }
  // A "turn" = a user message and everything the agent does
  // afterwards. At its end: "✓ 2 min 5 s · 7 actions", like "Worked for…".
  let turn: { key: string, start: string | null, end: string | null, tools: number, replies: number } | null = null
  let lastDay = ''
  // Agent name at the top of each of its replies (once per turn).
  let needWho = true
  // Last reply of a turn: copyable from the end-of-turn line.
  let lastReply: string | null = null
  let lastReplyBlock: (Block & { k: 'assistant' }) | null = null
  const replies: { key: string, time: string | null, text: string, rid: string }[] = []
  const closeTurn = () => {
    if (turn && turn.end && turn.start && (turn.tools || turn.replies)) {
      const s = Math.max(0, Math.round((Date.parse(turn.end) - Date.parse(turn.start)) / 1000))
      const acts = turn.tools ? ` · ${turn.tools} ${t(turn.tools > 1 ? 'actions' : 'action')}` : ''
      // "Reply" of the last reply: next to "Copy", on the end-of-turn line.
      if (lastReplyBlock) lastReplyBlock.endsTurn = true
      out.push({ k: 'turn', key: `e:${turn.key}`, text: `✓ ${fmtDuration(s)}${acts}`, ts: lastReplyBlock?.ts || turn.end, copy: lastReply, reply: lastReplyBlock?.key || null })
    }
    turn = null
    lastReply = null
    lastReplyBlock = null
  }
  const keys = itemKeys(list)
  const userBlock = (it: ChatItem, raw: string, key: string, embedded: string[], shared = false) => {
    // Attached files (PDF, text…): a chip each; their line and photo paths leave the text.
    // Images re-read from the transcript (ref = position of the message in the
    // file), then photos stored on the server whose path stayed as text.
    const { text, srcs, files } = userMessageParts(raw, embedded)
    // Reply to a specific message: the marker becomes a quote linking to the original.
    // Alfred's start message is wherdr's: a collapsed system line.
    if (isStartPrompt(text)) { out.push({ k: 'system', key, text: tl('Start instructions sent by wherdr'), full: text }); return }
    const card = cardNoteOf(text)
    if (card !== null) { out.push({ k: 'card', key, text: card, time: it.ts ? fmtTime(it.ts) : null, at: it.ts ? fmtDateTime(it.ts) : null }); return }
    const parsed = parseReply(text)
    const origin = parsed ? findReplyOrigin(replies, parsed.reply)?.key || null : null
    out.push({ k: 'user', key, text: parsed ? parsed.body : text, pasted: it.pasted, srcs, files, time: it.ts ? fmtTime(it.ts) : null, at: it.ts ? fmtDateTime(it.ts) : null, ts: it.ts || null, reply: parsed?.reply || null, origin, wake: wakeKindOf(text), ...msOf(it), ...(shared ? { shared: true as const } : {}) })
  }
  list.forEach((it, i) => {
    if (it.ts) {
      const day = new Date(it.ts).toDateString()
      if (day !== lastDay) {
        if (it.role !== 'tool') {
          flush()
          if (it.role === 'user') closeTurn()
        }
        if (lastDay) out.push({ k: 'day', key: `d:${day}`, label: dayLabel(it.ts) })
        lastDay = day
      }
    }
    if (it.role === 'user' || it.role === 'cmd' || it.role === 'bash' || (it.role === 'notice' && it.name === 'scheduled')) {
      flush()
      closeTurn()
      needWho = true
      // The output of a "!" command also goes to the agent, which may reply to it.
      if (it.role !== 'cmd') turn = { key: keys[i]!, start: it.ts, end: null, tools: 0, replies: 0 }
    } else {
      // A turn the agent took by itself starts here, with no message before it.
      if (it.own) {
        flush()
        closeTurn()
        needWho = true
        turn = { key: keys[i]!, start: it.ts, end: null, tools: 0, replies: 0 }
      }
      if (turn && it.ts && it.role !== 'notice' && it.role !== 'job') {
        // A note (background task finished afterwards…) does not extend the turn.
        turn.end = it.ts
        if (it.role === 'tool') turn.tools++
        else if (it.role === 'assistant') turn.replies++
      }
    }
    if ((it.role === 'tool' || it.role === 'assistant' || it.role === 'thinking') && needWho) {
      needWho = false
      out.push({ k: 'who', key: `w:${keys[i]}`, ...(it.own ? { own: true } : {}) })
    }
    if (it.role === 'tool') {
      tools.push(it)
      return
    }
    flush()
    const key = keys[i]!
    if (it.role === 'user') {
      // A wake Claude took in the same turn as the user's message: each part
      // its own block, in order (the wakes fold, the user's keeps its bubble
      // and the turn's photos).
      // Photos Claude keeps apart from the text (images/ref) with only wakes
      // around them: their own bubble, first (they came with the user's send).
      const parts = splitWakes(it.text), embedded = itemImageSrcs(it)
      if (embedded.length && parts.some(p => p.wake) && !parts.some(p => !p.wake)) parts.unshift({ wake: false, text: '' })
      if (parts.length < 2) { userBlock(it, it.text, key, embedded); return }
      const mineAt = parts.findIndex(p => !p.wake)
      parts.forEach((p, n) => userBlock(it, p.text, n ? `${key}:${n}` : key, n === mineAt ? embedded : [], mineAt >= 0))
    } else if (it.role === 'assistant') {
      lastReply = it.text
      const time = it.ts ? fmtTime(it.ts) : null
      lastReplyBlock = lazyHtml({ k: 'assistant' as const, key, id: replyId(it), rid: messageId(it), text: it.text, time, ts: it.ts || null, endsTurn: false, ...(it.ts ? { ms: new Date(it.ts).getTime() } : {}) }, () => withQuestions(md(it.text), { reply: t('Reply'), quoted: t('Quoted'), discuss: t('Discuss'), yes: t('Yes'), no: t('No'), okAll: t('OK to all'), decisions: t('Decisions') }))
      out.push(lastReplyBlock)
      replies.push({ key, time, text: it.text, rid: lastReplyBlock.rid })
    } else if (it.role === 'thinking') {
      out.push(lazyHtml({ k: 'thinking' as const, key, id: replyId(it), text: it.text, ms: it.ms }, () => md(it.text)))
    } else if (it.role === 'job' && it.job) {
      out.push({ k: 'job', key, id: it.job.id, tool: it.job.tool, out: it.job.out, ms: it.ms, error: Boolean(it.error) })
    } else if (it.role === 'bash') {
      out.push({ k: 'ompRun', key: `s:${it.ts}:${it.text.slice(0, 40)}`, tool: { ...it, omp: it.omp || shellView(it) }, ...msOf(it) })
    } else if (it.role === 'notice' && it.name === 'error' && it.error) {
      // The provider's own message (often raw JSON): shown as plain text.
      out.push({ k: 'error', key, text: it.text, long: it.text.split('\n').length > SHELL_LINES || it.text.length > 1200 })
    } else if (it.role === 'notice') {
      const [label, icon] = NOTICE[it.name || ''] || [it.name || 'Note', 'i-lucide-info']
      // A scheduled prompt starts folded: it is not what the user wrote.
      out.push(lazyHtml({ k: 'notice' as const, key, label: t(label), icon, scheduled: it.name === 'scheduled', long: it.name === 'scheduled' || it.text.split('\n').length > SHELL_LINES || it.text.length > 1200, ...msOf(it) }, () => md(it.text)))
    } else {
      const effort = it.role === 'system' ? it.text.match(/^Effort : (low|medium|high|xhigh|max|ultracode) \(cette session\)$/) : null
      // Local "/" command: one-line system separator ("/cost → …"); a tap
      // opens its full output when it has more to say (/context…).
      const full = it.role === 'cmd' ? [it.err, it.out].filter(Boolean).join('\n') : ''
      out.push({ k: 'system', key, text: effort
        ? tl(`Effort: ${effort[1]} (this session)`, `Effort : ${effort[1]} (cette session)`)
        : it.role === 'system' ? t(it.text) : it.text, ...(full ? { full } : {}), ...(it.role === 'cmd' ? { cmd: true, ...msOf(it) } : {}) })
    }
  })
  flush()
  // Last turn: summary only if it is finished (the agent is no longer working,
  // nor waiting for an approval or an answer in the middle of the turn).
  if (!working.value && !blocked.value && !pendingPrompt.value) closeTurn()
  else {
    // In progress: the last action is the one running (or waiting for its approval).
    const last = out[out.length - 1]
    if (last && last.k === 'tools' && (working.value || blocked.value)) last.live = true
  }
  return foldWakes(out)
})
// Blocks inside a closed fold (a wake's turn, a run of routine wakes) stay
// hidden, except while searching: search reads the text on screen.
const searching = computed(() => searchOpen.value && search.q.trim().length >= 2)
const shownBlocks = computed(() => (searching.value ? visibleBlocks.value : visibleBlocks.value.filter(b => !b.in || b.in.every(isOpen))))
// Opens the folds around a block (a reply to show, a search result).
async function openFolds(key: string) {
  const b = blocks.value.find(x => x.key === key)
  if (!b?.in?.length) return
  b.in.forEach(k => setOpen(k, true))
  await nextTick()
}

// A wake's first meaningful line: its first reason, else its head without the id.
const WAKE_TAIL = /^(When you have handled this|In this wake you may)/
function wakeLine(text: string): string {
  const [head = '', ...rest] = text.split('\n')
  return rest.map(l => l.trim()).find(l => l && !WAKE_TAIL.test(l)) || head.replace(/,? ?wake \S+.*$/, '').replace(/:$/, '')
}
// What the coordinator ran that changes something (`wherdr pm tell`, a file edit…).
const READ_ONLY_PM = /\bwherdr pm (ack|help|incidents|list|read|show)\b/
const changes = (it: ChatItem) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(it.name || '') || (/\bwherdr pm \w/.test(it.text) && !READ_ONLY_PM.test(it.text))
// Its answer asks the user: a question line, or questions the reply bar offers.
const asks = (b: Block & { k: 'assistant' }) => /\?\s*$/m.test(b.text) || replyTargets(b.html).questions.length > 0
// A block the user started: it ends a wake's turn.
const fromUser = (b: Block) => b.k === 'user' || b.k === 'card' || b.k === 'ompRun' || (b.k === 'notice' && !!b.scheduled) || (b.k === 'system' && !!b.cmd)
const plainLine = (text: string) => text.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim()
// Ends a wake's turn: the user's input, or a turn the agent took by itself.
const endsWakeTurn = (b: Block) => fromUser(b) || (b.k === 'who' && !!b.own)

// A wake (shared/pm/wakes.ts) is not the user's: a compact row with its kind,
// its first line and time; once its turn is over, the coordinator's last
// answer sits under it in a lighter style and the rest of the turn opens on
// tap. Any other answer (one that asks, a `wherdr` block, a link, more than
// one line: see utils/wakeReply.ts) stays a full reply. Consecutive routine
// wakes (not an incident, nothing changed, nothing asked) fold into one row
// that counts them by kind with their tasks (utils/wakeSummary.ts); open, each
// is one line, and two or more quiet ones in a row fold once more. A fold holds only wakes and
// their own turns: a turn the agent took by itself stays outside.
// A wake whose turn was seen over stays so: while the agent starts on the
// user's next message before the transcript has it, its turn has no end yet,
// and the row would unfold for a read, then fold again (a flash).
const wakesDone = new Set<string>()
watch(() => props.pane.id, () => wakesDone.clear())
function foldWakes(out: Block[]): Block[] {
  const res: Block[] = []
  let run: (Block & { k: 'wake' })[] = []
  let runAt = 0
  let runIdx: number[] = []
  const endRun = () => {
    if (run.length > 1) {
      const key = `r:${run[0]!.key}`
      // Quiet streaks (not the whole run): from their first wake to the next wake, folded, latest first.
      const sums = run.map(w => w.sum)
      for (const [a, z] of quietStreaks(sums).filter(([a, z]) => z - a + 1 < run.length).reverse()) {
        const qk = `q:${run[a]!.key}`, end = runIdx[z + 1] ?? res.length
        for (let j = runIdx[a]!; j < end; j++) res[j]!.in = [qk, ...(res[j]!.in || [])]
        res.splice(runIdx[a]!, 0, { k: 'quiet', key: qk, n: z - a + 1, from: run[a]!.time, to: run[z]!.time })
      }
      for (let j = runAt; j < res.length; j++) res[j]!.in = [key, ...(res[j]!.in || [])]
      res.splice(runAt, 0, { k: 'wakes', key, n: run.length, from: run[0]!.time, to: run.at(-1)!.time, sum: runSum(sums) })
    }
    run = []
    runIdx = []
  }
  for (let i = 0; i < out.length; i++) {
    const b = out[i]!
    if (b.k !== 'user' || !b.wake) { endRun(); res.push(b); continue }
    // Its turn: up to its own end of turn, or to the first block that comes
    // from the user (a message, a "!" or "/" command, a scheduled prompt), or
    // to a turn the agent took by itself.
    let j = i + 1
    while (j < out.length && !endsWakeTurn(out[j]!) && out[j]!.k !== 'day' && out[j - 1]!.k !== 'turn') j++
    const turn = out.slice(i + 1, j)
    const last = turn.findLast(x => x.k === 'assistant')
    const done = j < out.length || turn.at(-1)?.k === 'turn' || wakesDone.has(b.key)
    if (done) wakesDone.add(b.key)
    const asked = !!last && asks(last)
    // Only a routine one-liner folds; any other reply shows in full, and so
    // does one that also answers the user's message of the same turn.
    const fold = done && !!last && !asked && !b.shared && foldableReply(last.text)
    const changed = turn.some(x => x.k === 'tools' && x.list.some(changes))
    const routine = fold && b.wake !== 'incident' && !changed
    if (!routine) endRun()
    else if (!run.length) runAt = res.length
    const w: Block & { k: 'wake' } = { k: 'wake', key: b.key, kind: b.wake, head: wakeLine(b.text), text: b.text, time: b.time, at: b.at, answer: fold && last ? plainLine(last.text) : null, loud: b.wake === 'incident' || asked, sum: wakeSum(b.text), ...(b.ms ? { ms: b.ms } : {}) }
    if (routine) {
      run.push(w)
      runIdx.push(res.length)
    }
    res.push(w)
    for (const x of turn) {
      if (fold) x.in = [w.key]
      res.push(x)
    }
    i = j - 1
  }
  endRun()
  return res
}

// Command output: collapsed beyond a few lines.
const SHELL_LINES = 12
// Action block: three or fewer, one line each; beyond that, collapsed
// behind "N actions · last action".
const isOpen = (key: string) => openTools.has(key)
function setOpen(key: string, v: boolean) {
  if (v) openTools.add(key)
  else openTools.delete(key)
}

// "Reply" under a message refers to the whole message. A passage
// selected in an agent message brings up a floating "Reply"
// button right after it, once the selection is done (see utils/selectionReply.ts);
// it quotes the passage in the field, like the "↳ Reply" button of each
// question (utils/questionReply.ts): several references, each with its answer
// (shared/reference.ts).
const msgEl = (key: string) => [...(listEl.value?.querySelectorAll<HTMLElement>('[data-hit-key]') || [])].find(el => el.dataset.hitKey === key) || null
// The agent message an element sits in, as a reference names it: the time
// shown on it, and its code.
const sourceAt = (el: Element | null) => {
  const key = el?.closest<HTMLElement>('[data-hit-key]')?.dataset.hitKey
  const b = key ? blocks.value.find(x => x.key === key) : null
  return b && b.k === 'assistant' ? { time: b.time, id: b.rid } : { time: null, id: null }
}
// What a button of a reply refers to: a row of a decision table, the whole
// table ("OK to all"), or a question or point.
function refOf(el: HTMLElement): Reference | null {
  const { time, id } = sourceAt(el)
  if (el.classList.contains('q-all')) return tableRef({ n: el.dataset.n || '', text: el.dataset.q || '' }, time, id, tableRank(el))
  const row = el.closest<HTMLElement>('.q-trow')
  if (row) return rowRef(rowOf(row), time, id)
  return el.dataset.q ? pointRef(el.dataset.q, time, id) : null
}
function replyTo(key: string) {
  const b = blocks.value.find(x => x.key === key)
  if (!b || b.k !== 'assistant') return
  quote(messageRef(b.text, b.time, b.rid))
}
function quote(ref: Reference | null) {
  const draft = useDraft(props.pane.id)
  const next = ref ? addQuote(draft.text, ref) : null
  selReply.value = null
  window.getSelection()?.removeAllRanges()
  if (next !== null) draft.text = next
  haptic()
  emit('quote')
}
// "Yes" / "No" of a closed question or of a row of a decision table: refers to
// it and writes the answer under the reference, as Reply and typing would;
// nothing is sent. After a click, `answered` hands the caret to the field
// (components/Composer.vue): it takes the focus only where Enter sends, so
// Enter sends the answer at once on a computer, while on a phone the keyboard
// stays down and the next question to answer stays in sight. A button
// pressed with the keyboard keeps the focus, to answer the next one.
const answerWord = (a: Answer) => a === 'yes' ? t('Yes') : t('No')
// A one-tap answer adds lines to the field, which grows over the bottom of the
// conversation: the messages stay where they are (no re-pinning to the end),
// so the next button to tap does not move under the finger.
const holdScroll = () => { stick = false; held = true }
function answer(ref: Reference | null, a: Answer, click: boolean) {
  if (!ref) return
  holdScroll()
  const draft = useDraft(props.pane.id)
  const next = addAnswer(draft.text, ref, answerWord(a))
  if (next !== null) draft.text = next
  haptic()
  if (click) emit('answered', answerEnd(draft.text, ref))
}
// "OK to all" of a decision table; a second tap takes it back.
function okAll(ref: Reference | null, click: boolean) {
  if (!ref) return
  holdScroll()
  const draft = useDraft(props.pane.id)
  draft.text = toggleOkAll(draft.text, ref, tl('OK to all', 'OK tout'))
  haptic()
  if (click) emit('answered', answerEnd(draft.text, ref))
}
// "Quoted" state of the question and point buttons (and of the words of a
// question) and pressed state of the one-tap answers, read from the draft.
function syncQuoted() {
  const text = useDraft(props.pane.id).text
  for (const btn of listEl.value?.querySelectorAll<HTMLElement>('.q-ans, .q-tans') || []) {
    const ref = refOf(btn)
    btn.setAttribute('aria-pressed', String(Boolean(ref) && tappedAnswer(answerOf(text, ref!) || '') === btn.dataset.a))
  }
  for (const btn of listEl.value?.querySelectorAll<HTMLElement>('.q-all') || []) btn.setAttribute('aria-pressed', String(isQuoted(text, refOf(btn)!)))
  syncChoices()
  for (const btn of listEl.value?.querySelectorAll<HTMLElement>('.q-reply, .q-point, .q-tquote') || []) {
    const ref = refOf(btn)
    const on = Boolean(ref) && isQuoted(text, ref!)
    btn.classList.toggle('quoted', on)
    if (btn.dataset.n && !btn.classList.contains('q-tquote')) for (const span of wordsOf(btn)) span.classList.toggle('quoted', on)
  }
}
// `choices` buttons (utils/markdown.ts): a tap sends the option as the user's
// reply, quoted to the question before them (or to the message). They stay
// live until a sent message answers them, even under a later agent message
// (a wake, a report); then greyed, the answer given pressed.
function choiceRef(btn: HTMLElement): Reference | null {
  const key = btn.closest<HTMLElement>('[data-hit-key]')?.dataset.hitKey
  const b = key ? blocks.value.find(x => x.key === key) : null
  if (!b || b.k !== 'assistant') return null
  return btn.dataset.q ? pointRef(btn.dataset.q, b.time, b.rid) : messageRef(b.text.replace(/^```wherdr\n[\s\S]*?^```$/gm, ''), b.time, b.rid)
}
function sentAnswer(key: string, ref: Reference): string | null {
  const at = blocks.value.findIndex(b => b.key === key)
  for (const b of blocks.value.slice(at + 1)) {
    if (b.k !== 'user') continue
    const refs = refsIn(b.text)
    const i = refs.findIndex(r => sameRef(r, ref))
    if (i >= 0) return b.text.slice(refs[i]!.end, refs[i + 1]?.start ?? b.text.length).trim()
  }
  return null
}
function syncChoices() {
  for (const group of listEl.value?.querySelectorAll<HTMLElement>('.w-choices') || []) {
    const key = group.closest<HTMLElement>('[data-hit-key]')?.dataset.hitKey || ''
    const buttons = [...group.querySelectorAll<HTMLButtonElement>('.q-choice')]
    const ref = buttons[0] ? choiceRef(buttons[0]) : null
    const given = ref ? sentAnswer(key, ref)?.toLowerCase() ?? null : null
    const live = given === null && !readOnly.value
    group.classList.toggle('done', !live)
    for (const b of buttons) {
      b.disabled = !live
      b.setAttribute('aria-pressed', String(given !== null && given === (b.dataset.a || '').toLowerCase()))
    }
  }
}
function choose(btn: HTMLButtonElement) {
  const ref = choiceRef(btn)
  if (!ref || btn.disabled || !btn.dataset.a) return
  haptic()
  emit('choose', `${refLine(ref)}\n${btn.dataset.a}`)
}
// A `questions` card (QuestionsCard.vue): live and answered as `choices` are;
// its Send sends all its answers as one reply, quoted to the message.
provide<QuestionsHost>(QUESTIONS_HOST, {
  state(el) {
    const key = el.closest<HTMLElement>('[data-hit-key]')?.dataset.hitKey || ''
    const ref = choiceRef(el)
    const given = ref ? sentAnswer(key, ref) : null
    return { live: given === null && !readOnly.value, given }
  },
  send(el, text) {
    const ref = choiceRef(el)
    if (!ref) return
    haptic()
    emit('choose', `${refLine(ref)}\n${text}`)
  },
})
// The words of a question (`.q-text`) and its button share a number in their message.
const wordsOf = (btn: HTMLElement) => btn.closest('.md-body')?.querySelectorAll<HTMLElement>(`.q-text[data-n="${btn.dataset.n}"]`) || []
const draftText = computed(() => useDraft(props.pane.id).text)
watch(draftText, (text) => { if (!text) held = false; clearFresh() })
watch([() => useDraft(props.pane.id).text, visibleBlocks], () => nextTick(syncQuoted), { flush: 'post' })
const selReply = ref<{ text: string, time: string | null, id: string | null, sig: string, top: number, left: number } | null>(null)
const selBtn = ref<HTMLElement | null>(null)
const isTouch = () => window.matchMedia('(pointer: coarse)').matches
// Current selection in an agent message: text, end (last line) and signature.
function currentSelection() {
  const sel = window.getSelection()
  const range = sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null
  const start = range ? (range.startContainer.nodeType === 1 ? range.startContainer as Element : range.startContainer.parentElement) : null
  // Message at the start of the selection; the range is trimmed to its content (see clampRange).
  const host = start?.closest<HTMLElement>('.msg-ai[data-hit-key]')
  if (!range || !host || readOnly.value || !listEl.value?.contains(host)) return null
  const clamped = clampRange(range, host.querySelector('.md') || host)
  const text = clamped?.toString().trim() || ''
  if (!clamped || !text) return null
  const end = lastLineRect(clamped.getClientRects()) || clamped.getBoundingClientRect()
  return { host, text, end, sig: `${text}|${Math.round(end.right)}|${Math.round(end.top)}` }
}
function showSelectionReply() {
  const cur = currentSelection()
  if (!cur || !listEl.value) { selReply.value = null; return }
  const view = listEl.value.getBoundingClientRect()
  const pos = selectionReplyPos(cur.end, { width: selBtn.value?.offsetWidth || 104, height: selBtn.value?.offsetHeight || 32 }, { width: window.innerWidth, top: Math.max(0, view.top), bottom: Math.min(window.innerHeight, view.bottom) }, isTouch())
  selReply.value = pos ? { text: cur.text, ...sourceAt(cur.host), sig: cur.sig, ...pos } : null
}
const settler = createSelectionSettler({ show: showSelectionReply, hide: () => { selReply.value = null }, touch: isTouch })
const onSelDown = (e: PointerEvent) => { if (e.button === 0 && !(e.target as Element | null)?.closest?.('.sel-reply')) settler.down() }
const onSelUp = () => settler.up()
const onSelChange = () => settler.change(!!selReply.value && currentSelection()?.sig === selReply.value.sig)
const onSelScroll = () => { if (selReply.value || window.getSelection()?.isCollapsed === false) settler.scroll() }
onMounted(() => {
  document.addEventListener('pointerdown', onSelDown, true)
  document.addEventListener('pointerup', onSelUp, true)
  document.addEventListener('pointercancel', onSelUp, true)
  document.addEventListener('selectionchange', onSelChange)
  window.addEventListener('scroll', onSelScroll, true)
  window.addEventListener('resize', onSelScroll)
})
onUnmounted(() => {
  settler.dispose()
  document.removeEventListener('pointerdown', onSelDown, true)
  document.removeEventListener('pointerup', onSelUp, true)
  document.removeEventListener('pointercancel', onSelUp, true)
  document.removeEventListener('selectionchange', onSelChange)
  window.removeEventListener('scroll', onSelScroll, true)
  window.removeEventListener('resize', onSelScroll)
})
// A reference of a sent message tapped (components/QuotedText.vue): the agent
// message it names, among those before the message it sits in.
provide('gotoRef', (ref: Reference, el: HTMLElement) => {
  const key = el.closest<HTMLElement>('[data-hit-key]')?.dataset.hitKey
  const at = key ? blocks.value.findIndex(b => b.key === key) : -1
  const replies = (at < 0 ? blocks.value : blocks.value.slice(0, at)).flatMap(b => (b.k === 'assistant' ? [{ key: b.key, time: b.time, text: b.text, rid: b.rid }] : []))
  gotoOrigin(findReplyOrigin(replies, { time: ref.time || '', excerpt: ref.excerpt, id: ref.id && messageOf(ref.id) })?.key || null)
})
// Quote tapped: scrolls to the original message and highlights it.
async function gotoOrigin(key: string | null) {
  if (key && !msgEl(key) && hiddenBlocks.value) await revealAll()
  if (key && !msgEl(key)) await openFolds(key)
  const el = key ? msgEl(key) : null
  if (!el) return toast(t('Original message not found (further up the conversation?)'), true)
  leaveEnd()
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  el.classList.remove('msg-flash')
  void el.offsetWidth
  el.classList.add('msg-flash')
  setTimeout(() => el.classList.remove('msg-flash'), 1700)
}

const copyText = copyCode
// Markdown code blocks: "Copy" and "Run" buttons; inline paths and commands:
// their menu (event delegation, the HTML comes from v-html).
function onListClick(e: MouseEvent) {
  const target = e.target as HTMLElement
  const choice = target.closest?.('.q-choice') as HTMLButtonElement | null
  if (choice) { e.preventDefault(); choose(choice); return }
  const ans = target.closest?.('.q-ans') as HTMLElement | null
  // `detail` counts the clicks of a pointer; 0 for a button pressed with the keyboard.
  const click = e.detail > 0
  if (ans?.dataset.q) { e.preventDefault(); answer(refOf(ans), ans.dataset.a === 'no' ? 'no' : 'yes', click); return }
  const rowAns = target.closest?.('.q-tans') as HTMLElement | null
  if (rowAns?.dataset.n) { e.preventDefault(); answer(refOf(rowAns), rowAns.dataset.a === 'no' ? 'no' : 'yes', click); return }
  const all = target.closest?.('.q-all') as HTMLElement | null
  if (all) { e.preventDefault(); okAll(refOf(all), click); return }
  const question = target.closest?.('.q-reply, .q-point, .q-tquote') as HTMLElement | null
  if (question) { e.preventDefault(); quote(refOf(question)); return }
  const pathEl = target.closest?.('.md-body .md-path') as HTMLElement | null
  if (pathEl) { e.preventDefault(); openPathMenu(pathEl); return }
  const cmdEl = target.closest?.('.md-body .md-cmd') as HTMLElement | null
  if (cmdEl) { e.preventDefault(); openCmdMenu(cmdEl); return }
  // Image in an agent reply (markdown): large preview, like ours.
  const img = target.closest?.('.md-body img') as HTMLImageElement | null
  if (img && img.src) { e.preventDefault(); openImage(img.src); return }
  const run = target.closest?.('.can-run .code-run') as HTMLElement | null
  const runCmd = run?.closest<HTMLElement>('.code-block')?.dataset.cmd
  if (runCmd) { void runCommand(runCmd); return }
  const btn = target.closest?.('.code-copy') as HTMLElement | null
  if (!btn) return
  const block = btn.closest<HTMLElement>('.code-block')
  // A shell command is copied without its prompts ("! ", "$ ") nor output.
  const text = block?.dataset.cmd ?? block?.querySelector('pre')?.textContent
  if (text == null) return
  copyCodeBlock(btn, text)
}

// ------------------------------------------------------------ commands
// A command the agent proposes runs in its own terminal, in its shell mode,
// only after the user has seen it in full and confirmed (composables/useCodeRun.ts).
// Never from a message of the user's (their messages are not markdown) nor on its own.
async function runCommand(cmd: string) {
  const queued = await runInAgent(props.pane.id, cmd)
  if (queued === false) return
  // Sent at once: a live card until the transcript writes it. Held by the
  // server instead: its queued bubble says so.
  if (queued === null) addRun(props.pane.id, cmd)
  emit('sent', queued)
}
// Runs of this pane, held while in Claude's queue, marked done as their
// entries land in the transcript.
const runsHere = computed(() => codeRuns.value[props.pane.id] || [])
// Claude's queue, as queuedNow reads it: empty once the agent is idle.
const claudeQueued = computed(() => (waitFor.value === 'sending' ? '' : (chat.value.queue || []).map(q => q.text || '').join('\0')))
watch([runsHere, items, claudeQueued], ([runs, list, queued]) => {
  const now = Date.now()
  const next = settleRuns(holdRuns(runs, queued ? queued.split('\0') : [], now), list, now)
  if (next.some((r, i) => r !== runs[i])) codeRuns.value = { ...codeRuns.value, [props.pane.id]: next }
}, { immediate: true })
const runButtons = computed(() => runMarks(runsHere.value))
// The "!" command running now, as the card the transcript will show: what the
// screen reads (Claude: its output so far), or else the command just sent
// with Run, timed from the click.
const liveRun = computed<(ChatItem & { omp: OmpToolView }) | null>(() => {
  const run = runsHere.value.findLast(r => r.doneAt === undefined && !r.held)
  // The screen a moment behind a transcript that already has it: shown once.
  const landed = (cmd: string) => runsHere.value.some(r => r.doneAt !== undefined && Date.now() - r.doneAt < 10_000 && sameCmd(r.cmd, cmd))
  const s = liveShell.value && !(run && sameCmd(run.cmd, liveShell.value.command)) && landed(liveShell.value.command) ? null : liveShell.value
  if (!s && !run) return null
  const since = s?.since ?? (run ? run.startedAt ?? run.at : Date.now())
  const omp = s ? { ...shellView({ text: s.command, out: s.lines.join('\n') }, s.hidden), ...(s.python ? { title: 'Python' } : {}) } : shellView({ text: run!.cmd })
  return { role: 'bash', text: omp.target || '', ts: new Date(since).toISOString(), omp: { ...omp, intent: tl('Running…') } }
})
// Its place in time (utils/liveRunPlace.ts): the key of the block it goes
// before, the first one written after it started; null: last, under them all.
const liveRunAt = computed(() => {
  const run = liveRun.value
  if (!run?.ts) return null
  const timeOf = (b: Block) => (b.k === 'tools' ? (b.list[0]?.ts ? Date.parse(b.list[0].ts) : undefined) : blockTime(b))
  return liveRunSpot(shownBlocks.value, Date.parse(run.ts), timeOf)
})
// A command outside the agent: in a new shell pane beside this conversation, or in the
// computer's own terminal app. Either runs it in the agent's folder (the server refuses
// the terminal app when that folder is outside the allowed ones), after the user has
// seen it in full and confirmed; the window or pane stays open after it ends.
const splitPaneItems = computed(() => Boolean(props.pane.cwd) && !offlineView.value && !paneStale(props.pane))
async function runOutside(cmd: string, where: 'terminal' | 'right' | 'down') {
  const target = where === 'terminal' ? tl('your terminal app') : tl('a new pane beside this conversation')
  const folder = props.pane.cwd ? shortPath(props.pane.cwd) : tl('its folder')
  const ok = await askConfirm(tl(`Run this command in ${target}, in ${folder}? The window stays open when it ends.`), tl('Run'), 'primary', cmd)
  if (!ok) return
  if (where === 'terminal') {
    try {
      await api('/api/open-terminal', { pane_id: props.pane.id, command: cmd })
      toast(tl('Opened in your terminal'))
    } catch (err) { toast((err as Error).message, true) }
  } else splitPane(props.pane, where, undefined, cmd)
}
function cmdMenuItems(cmd: string, runnable: boolean): MenuItem[] {
  const items: MenuItem[] = []
  if (runnable) items.push({ label: tl('Run…', 'Lancer…'), icon: 'i-lucide-play', run: () => runCommand(cmd) })
  if (runnable && !props.pane.machine && canOpenTerminal.value) items.push({ label: tl('Run in my terminal'), icon: 'i-lucide-square-terminal', run: () => runOutside(cmd, 'terminal') })
  if (runnable && splitPaneItems.value) {
    items.push(
      { label: tl('Run in split right'), icon: 'i-lucide-columns-2', run: () => runOutside(cmd, 'right') },
      { label: tl('Run in split down'), icon: 'i-lucide-rows-2', run: () => runOutside(cmd, 'down') },
    )
  }
  items.push({ label: t('Copy command'), icon: 'i-lucide-copy', desc: cmd, mono: true, run: () => copyText(cmd) })
  return items
}
function openCmdMenu(el: HTMLElement) {
  const cmd = el.dataset.cmd
  if (!cmd) return
  openCodeMenu(el, cmdMenuItems(cmd, canRun.value && Boolean(el.closest('.can-run'))), tl('Command', 'Commande'))
}

// ------------------------------------------------------------ file paths
// Inline code that looks like a path (utils/markdown.ts): Preview (in a sheet,
// FilesView) and Download from the agent's machine, wherever it runs; Copy
// path everywhere.
// Paths and commands: dropdown at the code on a computer, sheet on the phone.
const codeMenu = reactive({ open: false, x: 0, y: 0, w: 0, h: 0 })
const codeMenuDropdown = ref<ReturnType<typeof toDropdown>>([])
function openCodeMenu(el: HTMLElement, items: MenuItem[], title: string) {
  if (sheetMenus.value) {
    haptic()
    openMenu(items, title)
    return
  }
  const r = el.getBoundingClientRect()
  Object.assign(codeMenu, { x: r.left, y: r.top, w: r.width, h: r.height })
  codeMenuDropdown.value = toDropdown(items)
  codeMenu.open = true
}
// A folder the agent wrote (`~/project/`) opens in the default terminal app of
// this computer: only for an agent on it, from a browser on it (the server
// says which, also behind `tailscale serve`, and checks again; a phone or a remote browser has no terminal of that computer).
const onThisComputer = ref(false)
if (import.meta.client) api<{ available: boolean }>('/api/open-terminal').then(r => { onThisComputer.value = r.available }, () => {})
const canOpenTerminal = computed(() => onThisComputer.value && !props.pane.machine && !offlineView.value && !paneStale(props.pane))
async function openFolderOn(route: string, path: string, done: string) {
  try {
    await api(route, { pane_id: props.pane.id, path })
    toast(done)
  } catch (err) {
    toast((err as Error).message, true)
  }
}
const openInTerminal = (path: string) => openFolderOn('/api/open-terminal', path, tl('Opened in your terminal'))
const openInFileManager = (path: string) => openFolderOn('/api/open-folder', path, tl('Opened in your file manager'))
const fileName = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p
// Where the server found it (useWrittenPaths.ts): its absolute path, one set
// of actions per folder when it is in several; found nowhere, muted.
const MISSING_PATH = tl('Not found in the agent’s folder, the repository or the notes')
function placeItems(p: string, f: PathFound | undefined, several: boolean): MenuItem[] {
  const shown = f?.abs ?? p, place = several && f ? ` · ${tl(PLACE_LABELS[f.where])}` : ''
  const items: MenuItem[] = []
  // A folder (`src/`) has nothing to show or save; a notes file opens in the Notes panel.
  if (f?.notes) items.push({ label: `${t('Preview')}${place}`, icon: 'i-lucide-eye', run: () => openNotesFile(f.notes!) })
  else if (!offlineView.value && !p.endsWith('/') && !f?.dir) {
    items.push(
      { label: `${t('Preview')}${place}`, icon: 'i-lucide-eye', run: () => previewFile(shown) },
      { label: `${t('Download')}${place}`, icon: 'i-lucide-download', run: () => downloadFile(shown) },
    )
  }
  // A folder the server found (with or without its closing slash): a shell in it beside
  // this conversation (anywhere), or outside wherdr (this computer only), at its found path.
  const dir = f?.dir ? f.abs : ''
  if (dir && !offlineView.value && !paneStale(props.pane)) {
    items.push(
      { label: tl('Open in split right'), icon: 'i-lucide-columns-2', run: () => { splitPane(props.pane, 'right', dir) } },
      { label: tl('Open in split down'), icon: 'i-lucide-rows-2', run: () => { splitPane(props.pane, 'down', dir) } },
    )
  }
  if (dir && canOpenTerminal.value) {
    items.push(
      { label: tl('Open in my terminal'), icon: 'i-lucide-square-terminal', run: () => openInTerminal(dir) },
      { label: tl('Open in file manager'), icon: 'i-lucide-folder-open', run: () => openInFileManager(dir) },
    )
  }
  items.push({ label: `${t('Copy path')}${place}`, icon: 'i-lucide-copy', desc: shown, mono: true, run: () => copyText(shown) })
  return items
}
function pathMenuItems(p: string): MenuItem[] {
  const found = offlineView.value ? undefined : writtenFound(props.pane.id, p)
  if (found && !found.length) return [{ label: MISSING_PATH, icon: 'i-lucide-file-x', disabled: true }, ...placeItems(p, undefined, false).filter(i => i.icon === 'i-lucide-copy')]
  if (!found) return placeItems(p, undefined, false)
  return found.flatMap((f, i) => [...(i ? [{ kind: 'separator' } as MenuItem] : []), ...placeItems(p, f, found.length > 1)])
}
function openNotesFile(rel: string) {
  notesFile.value = rel
  openNotes()
}
// Each path chip of the replies, and for a bare name the same name in the
// folders quoted before it in its message (utils/pathFallback.ts).
function pathChips() {
  return [...listEl.value?.querySelectorAll<HTMLElement>('.md-body') || []].flatMap((body) => {
    const els = [...body.querySelectorAll<HTMLElement>('.md-path')].filter(el => el.closest('.md-body') === body)
    const texts = els.map(el => (el.textContent || '').trim())
    return els.map((el, i) => ({ el, p: texts[i]!, guesses: folderGuesses(texts, i) }))
  })
}
// Muted when found nowhere (nor in those folders), after one request for the
// paths not asked yet; found in a folder: that file opens (data-path).
function paintPaths() {
  const found = (p: string) => writtenFound(props.pane.id, p)
  for (const { el, p, guesses } of pathChips()) {
    const alt = found(p)?.length === 0 ? guesses.find(g => found(g)?.length) : undefined
    if (alt) el.dataset.path = alt
    else delete el.dataset.path
    const missing = !alt && found(p)?.length === 0
    el.classList.toggle('md-path-missing', missing)
    if (missing) el.title = MISSING_PATH
    else el.removeAttribute('title')
  }
}
async function markPaths() {
  if (offlineView.value) return
  paintPaths()
  const chips = pathChips()
  if (await resolveWritten(props.pane.id, chips.map(c => c.p).filter(Boolean))) paintPaths()
  // Then, for the bare names found nowhere, the folders quoted before them.
  const guesses = chips.filter(c => writtenFound(props.pane.id, c.p)?.length === 0).flatMap(c => c.guesses)
  if (await resolveWritten(props.pane.id, guesses)) paintPaths()
}
watch(visibleBlocks, () => nextTick(markPaths), { flush: 'post', immediate: true })
function openPathMenu(el: HTMLElement, path?: string) {
  const p = path || el.dataset.path || (el.textContent || '').trim()
  if (p) openCodeMenu(el, pathMenuItems(p), fileName(p))
}
const filePeek = reactive({ open: false, path: '', name: '' })
// Where the file's folder · size and controls go: under the window's title.
const filePeekHead = `file-head-${useId()}`
function previewFile(p: string) {
  Object.assign(filePeek, { open: true, path: p, name: '' })
}
async function downloadFile(p: string) {
  try { await saveFile(`/api/files/download?pane=${encodeURIComponent(props.pane.id)}&path=${encodeURIComponent(p)}&from=chat`, fileName(stripPosition(p))) }
  catch (err) { toast((err as Error).message, true) }
}
function onListKey(e: KeyboardEvent) {
  if (e.key !== 'Enter' && e.key !== ' ') return
  const el = (e.target as HTMLElement).closest?.('.md-body .md-path, .md-body .md-cmd') as HTMLElement | null
  if (!el) return
  e.preventDefault()
  if (el.classList.contains('md-cmd')) openCmdMenu(el)
  else openPathMenu(el)
}
// ------------------------------------------------------------ queued
// Messages sent but not yet taken by the agent: dotted bubbles
// below the conversation, until they appear in its transcript.
// Our sends not yet taken + Claude's own queue (messages typed on
// the computer while it was working), without duplicates.
// Screen of a working Claude (read by the server): the transcript only has a
// "!" command at the end; the screen already says it is running, and which
// messages were sent or are still in its queue (see shared/queuedPhase.ts).
// omp: only the "!" / "$" command it runs (it stays idle meanwhile).
// What a message waits on before the agent reads it.
function waitingOn(p: Pane): WaitingOn {
  if (!p.agent || p.stopped) return 'stopped'
  if (p.installing) return 'installing'
  if (p.prompt || p.status === 'blocked') return 'question'
  return p.status === 'working' ? 'working' : 'sending'
}
const screen = computed<ClaudeScreen | null>(old => keepIfSame(old, liveScreen()))
function liveScreen(): ClaudeScreen | null {
  if (readOnly.value) return null
  const p = props.pane
  if (p.agent === 'omp') return p.ompShell ? { shell: p.ompShell, sent: null, queued: [] } : null
  return p.agent === 'claude' && p.status === 'working' ? p.claudeScreen || null : null
}
const liveShell = computed(() => (screen.value && screen.value.shell) || null)
const queuedList = computed<ReturnType<typeof queuedNow>>(old => keepIfSame(old, queuedNow()))
function queuedNow() {
  const mine = withOutbox([], readOnly.value ? [] : props.localQueued)
  const memory = rememberSent(paneId.value, mine)
  const replies = blocks.value.filter(b => b.k === 'assistant')
  // Agent idle, nothing holding it: Claude's own queue is empty by now.
  const idle = waitFor.value === 'sending'
  // A wake or card note waiting in Claude's queue is never a bubble: a small row (queuedNotes).
  return pendingQueue({ mine, claude: chat.value.queue || [], items: items.value, screen: screen.value, memory, idle, input: props.pane.draft?.text }).map((q) => {
    const { text, files } = userMessageParts(q.raw)
    const parsed = parseReply(text)
    return {
      ...q,
      srcs: q.photos.map(uploadSrc),
      files,
      text,
      body: parsed ? parsed.body : text,
      reply: parsed?.reply || null,
      origin: parsed ? findReplyOrigin(replies, parsed.reply)?.key || null : null,
    }
  })
}
const queuedBubbles = computed(() => queuedList.value.filter(q => !q.note))
// wherdr's own notes in Claude's queue (a card's outcome, a wake), tagged like
// their row in the conversation: Claude's Send now has the message it sends (WHR-550).
const queuedNotes = computed(() => queuedList.value.filter(q => q.note))
// Same bubble as a message in the conversation (attachments above it), so
// nothing moves when it lands.
const pendingParts = (q: { body: string }) => [{ type: 'text' as const, text: q.body || ' ' }]
// A message the server never got: "Cancel" puts the app's copy back into the
// field, "Retry" sends it again.
function cancelQueued(q: { id: string, raw: string }) {
  restoreDraft(useDraft(props.pane.id), outboxDrop(props.pane.id, q.id) || q.raw)
  emit('restored')
}
const retrying = ref<string | null>(null)
async function retryQueued(q: { id: string }) {
  if (retrying.value) return
  retrying.value = q.id
  haptic()
  try {
    await outboxRetry(props.pane, props.pane.id, q.id)
  } catch (err) {
    toast((err as Error).message, true)
  } finally {
    retrying.value = null
  }
}
function queuedLabel(q: Pick<PendingMessage, 'phase' | 'state' | 'inAgentQueue' | 'inInput' | 'raw'>) {
  const l = pendingLabel(q, waitFor.value, props.pane.agent, props.pane.sending)
  switch (l.kind) {
    // Not in the transcript yet: on its way, never "read" (WHR-471); a photo
    // the server still waits on to become an image says so (WHR-454).
    case 'sending': return uploadNames(q.raw).length && (q.state === 'sending' || props.pane.sending) ? t('Sending… adding the photo') : t('Sending…')
    case 'input': return t('Not sent yet · waiting in the agent’s input')
    case 'stopped': return t('Queued · ') + t('agent stopped')
    case 'installing': return t('Queued · ') + tl('sent when Codex is ready')
    case 'question': return t('Queued · ') + t('after you answer the question')
    case 'agent-queue':
      if (l.agent === 'claude') return t('Queued by Claude · sent when it finishes')
      if (l.agent === 'codex') return t('Queued by Codex · sent when it finishes')
      return t('Queued by the agent · sent when it finishes')
    default: return t('Queued')
  }
}
// Sending: a small turning loader instead of a fixed icon.
const queuedSending = (q: Pick<PendingMessage, 'phase' | 'state' | 'inAgentQueue' | 'inInput'>) => pendingLabel(q, waitFor.value, props.pane.agent, props.pane.sending).kind === 'sending'
// The queued bubbles, the live run, the unsent draft and the status line sit
// outside the list: the list's ResizeObserver does not see them grow, so each
// keeps its own pin to the end while stick holds.
watch(() => queuedList.value.map(q => `${q.id}:${q.phase}`).join(','), () => nextTick(() => scrollToEnd(false)))
watch(() => liveRun.value && `${liveRun.value.text}\n${liveRun.value.omp.out || ''}`, () => nextTick(() => scrollToEnd(false)))
watch(() => props.pane.draft?.text, () => nextTick(() => scrollToEnd(false)))

// No conversation yet but a waiting screen (key legend):
// the agent is waiting for an action. Recognized screen: details and buttons in the
// "Your turn" panel at the bottom; otherwise preview of the last lines, to do in the terminal.
const waiting = computed<ReturnType<typeof waitingNow>>(old => keepIfSame(old, waitingNow()))
function waitingNow() {
  const p = props.pane
  if (p.menu || p.interaction === 'terminal' || !unavailable.value || unavailable.value === 'unsupported' || !p.screen || p.status === 'working' || readOnly.value) return null
  const who = kindLabel(p.agent)
  return knownScreen(p)
    ? { text: tl(`${who} is waiting for your answer, below or in the terminal.`, `${who} attend ta réponse, ci-dessous ou dans le terminal.`), lines: [] }
    : { text: tl(`${who} is waiting for an action in the terminal.`, `${who} attend une action dans le terminal.`), lines: p.screen.lines }
}

const status = computed<ReturnType<typeof statusNow>>(old => keepIfSame(old, statusNow()))
// Read by ChatStatusLine itself (its own render), not by the conversation's slot.
const readStatus = () => status.value
function statusNow() {
  if (readOnly.value) return null
  const p = props.pane
  if (p.pendingPrompt && p.status !== 'working') {
    return { typing: true, text: tl(`Your first message will be sent when ${kindLabel(p.agent)} is ready`, `Ton premier message partira dès que ${kindLabel(p.agent)} sera prêt`) }
  }
  // Claude: its current verb ("✻ Orbiting…"), read from the screen by the server;
  // the spinning star in front is animated on the app side (ClaudeSpinner).
  if (liveRun.value) return { typing: true, text: tl('Command running…', 'Commande en cours…') }
  if (p.status === 'working' && p.agent === 'claude' && p.activity) return { typing: true, verb: true, text: `${p.activity}…` }
  // omp: its running step ("⠧ Finding Fixed section") and the turn's time, read
  // from the screen; braille spinner animated on the app side (OmpSpinner).
  if (p.status === 'working' && p.agent === 'omp' && p.ompActivity) {
    const a = p.ompActivity
    return { typing: true, omp: true, since: a.since, text: a.step || `${kindLabel(p.agent)} ${tl('is working…', 'travaille…')}` }
  }
  if (p.status === 'working') return { typing: true, text: `${kindLabel(p.agent)} ${tl('is working…', 'travaille…')}` }
  // Claude's turn is over, only its background jobs run ("1 shell"): a calm line, the composer at rest.
  if (p.agent === 'claude' && p.background && !p.error) return { typing: false, calm: true, text: `${p.background} ${t('running in the background')}` }
  if (p.error) return { typing: false, error: true, text: p.error }
  if (p.status === 'blocked' && !p.menu && !waiting.value && !(p.prompt && p.prompt.options) && !knownScreen(p)) return { typing: false, text: t('Waiting for your reply — details in the Terminal tab') }
  return null
}
// The status line sits outside the list too: no ResizeObserver on its growth.
watch(() => props.pane.status, () => nextTick(() => scrollToEnd(false)))

// ------------------------------------------------------------ search
// Loads the whole conversation, then highlights the matches (CSS Custom
// Highlight API: nothing is modified in the DOM rendered by Vue) and lets
// you step through them.
const search = reactive({ q: '', hits: [] as Range[], cur: -1, loading: false })
let jumping = false
const searchInput = ref<{ inputRef?: HTMLInputElement } | null>(null)
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const highlights = (typeof CSS !== 'undefined' && 'highlights' in CSS) ? (CSS as unknown as { highlights: Map<string, unknown> }).highlights : null
type HighlightCtor = new (...r: Range[]) => unknown
const HighlightCls = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight

function clearMarks() {
  highlights?.delete('hw-hit')
  highlights?.delete('hw-cur')
}
function applySearchMarks(jumpToLast: boolean, target?: HTMLElement | null) {
  clearMarks()
  search.hits = []
  if (!searchOpen.value || search.q.length < 2 || !listEl.value) return
  const q = fold(search.q)
  const walker = document.createTreeWalker(listEl.value, NodeFilter.SHOW_TEXT)
  // fold() keeps the same length as the original text for the usual
  // accented letters (NFD then accents removed).
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const f = fold(n.nodeValue || '')
    let i = 0
    let j: number
    while ((j = f.indexOf(q, i)) >= 0) {
      const r = document.createRange()
      r.setStart(n, j)
      r.setEnd(n, Math.min(j + q.length, (n.nodeValue || '').length))
      search.hits.push(r)
      i = j + q.length
    }
  }
  if (target) {
    const at = search.hits.findIndex(r => target.contains(r.startContainer))
    search.cur = at >= 0 ? at : 0
  } else if (jumpToLast || search.cur >= search.hits.length) search.cur = search.hits.length - 1
  focusHit()
}
function focusHit() {
  if (highlights && HighlightCls) {
    highlights.set('hw-hit', new HighlightCls(...search.hits.filter((_, k) => k !== search.cur)))
    const cur = search.hits[search.cur]
    if (cur) highlights.set('hw-cur', new HighlightCls(cur))
    else highlights.delete('hw-cur')
  }
  const r = search.hits[search.cur]
  const b = box.value
  if (r && b) {
    leaveEnd()
    const rect = r.getBoundingClientRect()
    const br = b.getBoundingClientRect()
    b.scrollTo({ top: b.scrollTop + rect.top - br.top - b.clientHeight / 2, behavior: 'smooth' })
  }
}
const searchCount = computed(() => search.loading
  ? t('loading…')
  : search.q.length < 2 ? '' : search.hits.length ? `${search.cur + 1}/${search.hits.length}` : t('no results'))
function stepSearch(d: number) {
  if (!search.hits.length) return
  search.cur = (search.cur + d + search.hits.length) % search.hits.length
  focusHit()
}
async function loadAllOlder() {
  const gen = resetGen
  while (!staleGen(gen) && chat.value.olderCursor > 0) {
    const before = chat.value.olderCursor
    await loadOlder()
    if (chat.value.olderCursor === before) break
  }
}
let searchTimer: ReturnType<typeof setTimeout> | undefined
function onSearchInput() {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(runSearch, 250)
}
async function runSearch() {
  if (search.q.trim().length < 2) {
    clearMarks()
    search.hits = []
    search.cur = -1
    return
  }
  const gen = resetGen
  if (chat.value.olderCursor > 0 && !readOnly.value) {
    search.loading = true
    await loadAllOlder()
    // A reset crossed the load: the new conversation owns marks and loading.
    if (staleGen(gen)) return
    search.loading = false
  }
  await revealAll()
  if (staleGen(gen)) return
  applySearchMarks(true)
}
async function jumpToResult() {
  const raw = route.query.hit
  const q = route.query.q
  if (typeof raw !== 'string' || typeof q !== 'string' || !/^\d+$/.test(raw)) return
  const offset = Number(raw)
  const gen = resetGen
  searchOpen.value = true
  search.q = q
  search.loading = true
  jumping = true
  try {
    // Each load goes up one slice until the one of the target message.
    while (!staleGen(gen) && chat.value.olderCursor > offset && !readOnly.value) {
      const before = chat.value.olderCursor
      await loadOlder()
      if (chat.value.olderCursor >= before) break
    }
    if (staleGen(gen)) return
    await revealAll()
    // The reveal may have crossed a reset: marks and scroll target the new one.
    if (staleGen(gen)) return
    const role = String(route.query.role || '')
    const ts = String(route.query.ts || '')
    const prefix = String(route.query.prefix || '')
    const index = items.value.findIndex(i => i.role === role && i.ts === ts && i.text.startsWith(prefix))
    const key = index < 0 ? '' : itemKeys(items.value)[index]
    if (key) await openFolds(key)
    await nextTick()
    const target = [...(listEl.value?.querySelectorAll<HTMLElement>('[data-hit-key]') || [])].find(el => el.dataset.hitKey === key)
    applySearchMarks(false, target)
    if (target && !search.hits.length) {
      // The jump to the result leaves the bottom on purpose.
      leaveEnd()
      target.scrollIntoView({ block: 'center' })
    }
  } finally {
    // A newer generation may have started its own jump: not ours to clear.
    if (!staleGen(gen)) { jumping = false; search.loading = false }
  }
}
watch(() => route.query.hit, () => { if (route.params.pane === props.pane.id) jumpToResult() })
function closeSearch() {
  searchOpen.value = false
}
watch(searchOpen, (open) => {
  if (open) nextTick(() => searchInput.value?.inputRef?.focus())
  else {
    search.q = ''
    search.hits = []
    search.cur = -1
    clearMarks()
  }
})
onUnmounted(clearMarks)
function onSearchKey(e: KeyboardEvent) {
  if (imeComposing(e)) return
  if (e.key === 'Enter') {
    e.preventDefault()
    stepSearch(e.shiftKey ? 1 : -1)
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    closeSearch()
  }
}

function openImage(src: string) { openLightbox([src]) }

// Mod+F with the search already open: back to its field, text selected.
function focusSearch() {
  const el = searchInput.value?.inputRef
  el?.focus()
  el?.select()
}
// Questions left unanswered: those of the agent's last message that the draft
// does not answer yet (utils/questionReply.ts, unansweredCount), for the
// reminder above the field. Only once the agent has stopped on that message
// and nothing of the user's follows it: not while it works, types, waits on
// a prompt, or while a message of ours is on its way.
// `asked`: that message, whatever the draft says (the list keeps room for the
// reminder as long as it may show, so answering moves nothing).
const asked = computed(() => {
  if (readOnly.value || working.value || blocked.value || queuedList.value.length || liveRun.value) return null
  const last = blocks.value.findLast(b => b.k === 'assistant' || b.k === 'user' || b.k === 'ompRun')
  if (!last || last.k !== 'assistant' || typingAt(last.id) !== null) return null
  const targets = replyTargets(last.html)
  return targets.questions.length + targets.rows.length ? { key: last.key, time: last.time, rid: last.rid, targets } : null
})
const unanswered = computed(() => {
  const count = asked.value ? unansweredCount(asked.value.targets, draftText.value, asked.value.time, asked.value.rid) : 0
  return asked.value && count ? { key: asked.value.key, count } : null
})
watch(() => unanswered.value?.count || 0, n => emit('unanswered', n), { immediate: true })
onUnmounted(() => emit('unanswered', 0))
// The places this turn's replies keep as cards (shared/uiOpen.ts turnOpens):
// AgentView shows no bar for those.
watch(() => openCards(items.value).join(' '), s => emit('opens', s ? s.split(' ') : []), { immediate: true })
onUnmounted(() => emit('opens', []))
// Reminder tapped: scrolls to the first question still unanswered and flashes it.
function gotoUnanswered() {
  const msg = unanswered.value ? msgEl(unanswered.value.key) : null
  const text = draftText.value
  const src = sourceAt(msg)
  const el = [...(msg?.querySelectorAll<HTMLElement>('.q-reply, .q-trow') || [])].find(x => x.classList.contains('q-trow')
    ? !rowSettled(text, rowOf(x), src.time, src.id)
    : !isQuoted(text, refOf(x)!))
  if (!el) return
  const lit = el.classList.contains('q-trow') ? [el] : [...wordsOf(el)]
  leaveEnd()
  ;(lit[0] || el).scrollIntoView({ block: 'center', behavior: reducedMotion.value ? 'auto' : 'smooth' })
  for (const x of lit) {
    x.classList.remove('q-flash')
    void x.offsetWidth
    x.classList.add('q-flash')
    setTimeout(() => x.classList.remove('q-flash'), 1700)
  }
  haptic()
}
// Ticks on task lists: polled while one of the last agent replies holds a list (useChecklist.ts).
const RECENT_REPLIES = 5
const recentTaskList = computed(() => blocks.value.filter(b => b.k === 'assistant').slice(-RECENT_REPLIES).some(b => hasTaskList(b as Block & { k: 'assistant' })))
useChecklistSync(() => paneId.value, () => recentTaskList.value)

defineExpose({ scrollToEnd, reload: () => setTimeout(loadChat, 400), focusSearch, gotoUnanswered })
</script>

<template>
  <div v-if="searchOpen" class="search-bar">
    <UInput
      ref="searchInput" v-model="search.q" type="search" enterkeyhint="search" autocomplete="off"
      icon="i-lucide-search" variant="none" :placeholder="t('Search the conversation')" class="flex-1 min-w-0"
      @update:model-value="onSearchInput" @keydown="onSearchKey"
    />
    <span class="search-count">{{ searchCount }}</span>
    <UButton icon="i-lucide-chevron-up" color="neutral" variant="ghost" size="sm" :aria-label="t('Previous')" @click="stepSearch(-1)" />
    <UButton icon="i-lucide-chevron-down" color="neutral" variant="ghost" size="sm" :aria-label="t('Next')" @click="stepSearch(1)" />
    <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" :aria-label="t('Close')" @click="closeSearch" />
  </div>

  <div class="chat-wrap" data-wherdr="conversation">
    <OfflineNote v-if="readOnly || netDown" :label="readOnly ? t('Offline reading') : undefined" :at="savedAt" />
    <OfflineNote v-else-if="isStale(misses)" :label="t('Conversation not up to date — reconnecting…')" />
    <!-- The end kept on this device while the network is slow to answer: said, over the list (nothing moves). -->
    <span v-if="cachedTag && savedAt" class="cached-tag chat-cached" role="status">{{ tl(`Read at ${fmtTime(savedAt)}`, `Lu à ${fmtTime(savedAt)}`) }}</span>
    <div ref="box" class="chat" @scroll.passive="onScroll" @wheel.passive="onUserScroll" @touchmove.passive="onUserScroll" @pointerdown="onPointerDown" @click.capture="onJump">
      <UChatMessages
        :status="working ? 'streaming' : 'ready'" :should-auto-scroll="false"
        :auto-scroll="{ color: 'neutral', variant: 'outline' }"
        auto-scroll-icon="i-lucide-arrow-down"
        :ui="MSGS_UI"
      >
        <div ref="listEl" class="chat-list" :class="[readOnly ? 'no-reply' : 'can-reply', { asking: asked, skeleton }]" @click="onListClick" @keydown="onListKey">
          <div v-if="shownUnavailable === 'not_found' && firstPrompt" class="msg-user-wrap" data-testid="first-prompt">
            <MsgAttachments :srcs="[]" :files="[]" :text="firstPrompt" />
            <UChatMessage
              id="first-prompt" role="user" side="right" variant="soft" :parts="firstParts(firstPrompt)"
              :ui="FIRST_UI"
            >
              <template #content>
                <UserText :text="firstPrompt" />
              </template>
            </UChatMessage>
          </div>
          <div v-else-if="shownUnavailable && waiting" class="chat-empty waiting">
            <UIcon name="i-lucide-square-terminal" class="chat-empty-icon" />
            <p>{{ waiting.text }}</p>
            <pre v-if="waiting.lines.length" class="choices-screen-text">{{ waiting.lines.join('\n') }}</pre>
            <UButton size="sm" color="neutral" variant="outline" class="mono-btn" icon="i-lucide-square-terminal" @click="emit('gotoTerm')">{{ t('View terminal') }}</UButton>
          </div>
          <div v-else-if="shownUnavailable === 'no_integration' && integration" class="chat-empty no-integration">
            <UIcon name="i-lucide-plug-zap" class="chat-empty-icon" />
            <p class="no-integration-title">{{ tl(`Herdr's ${kindLabel(integration.agent)} integration is missing`, `L’intégration ${kindLabel(integration.agent)} de Herdr manque`) }}</p>
            <p class="no-integration-text">
              {{ integration.machine
                ? tl(`Without it, wherdr cannot find this agent's conversation. Run this in a terminal on ${integration.machine}, then restart the agent:`, `Sans elle, wherdr ne retrouve pas la conversation de cet agent. Lance cette commande dans un terminal de ${integration.machine}, puis relance l’agent :`)
                : tl('Without it, wherdr cannot find this agent\'s conversation. Run this in a terminal on the agent\'s machine, then restart the agent:', 'Sans elle, wherdr ne retrouve pas la conversation de cet agent. Lance cette commande dans un terminal de la machine de l’agent, puis relance l’agent :') }}
            </p>
            <code class="no-integration-cmd">{{ integration.command }}</code>
            <div class="no-integration-actions">
              <UButton size="sm" color="neutral" variant="outline" class="mono-btn" icon="i-lucide-copy" @click="copyIntegration">{{ t('Copy command') }}</UButton>
              <UButton size="sm" color="neutral" variant="outline" class="mono-btn" icon="i-lucide-square-terminal" @click="emit('gotoTerm')">{{ t('View terminal') }}</UButton>
            </div>
          </div>
          <div v-else-if="shownUnavailable" class="chat-empty">
            <UIcon name="i-lucide-message-square-dashed" class="chat-empty-icon" />
            <p>{{ unavailable === 'not_found' ? t('No conversation for this agent yet.') : t('Conversation unavailable for this agent.') }}</p>
            <UButton size="sm" color="neutral" variant="outline" class="mono-btn" icon="i-lucide-square-terminal" @click="emit('gotoTerm')">{{ t('View terminal') }}</UButton>
          </div>
          <template v-else>
            <ChatSkeleton v-if="skeleton" :agent="agent" />
            <!-- Blocks above not shown yet: no "Load earlier" before them. -->
            <template v-else-if="hiddenBlocks" />
            <div v-else-if="chat.olderCursor > 0" class="chat-more">
              <UButton size="xs" color="neutral" variant="outline" class="mono-btn" :loading="olderBusy" icon="i-lucide-arrow-up" @click="loadOlder">
                {{ t('Load earlier messages') }}
              </UButton>
            </div>
            <div v-else-if="chat.older.length" class="chat-note">{{ t('Start of conversation') }}</div>

            <template v-for="b in (skeleton ? [] : shownBlocks)" :key="b.key">
              <!-- "!" command running, with messages written after it started: above them. -->
              <ChatShellRun v-if="liveRun && b.key === liveRunAt" :tool="liveRun" :agent="agent" live />
              <Transition name="new-sep"><div v-if="b.key === freshKey" class="day-sep new-sep" data-testid="new-sep"><span>{{ t('New') }}</span></div></Transition>
              <div v-if="b.k === 'day'" class="day-sep"><span>{{ b.label }}</span></div>

              <div v-else-if="b.k === 'who'" class="msg-who" :class="agent || ''">
                <UIcon :name="agentIcon(agent) || 'i-lucide-bot'" /><span>{{ alfredHere ? alfred?.name || 'Alfred' : kindLabel(agent) }}</span>
              </div>


              <div v-else-if="b.k === 'wakes'" class="wake-run" :class="{ ask: b.sum.forUser }" data-testid="wake-run" @click="setOpen(b.key, !isOpen(b.key))">
                <button type="button" class="wake-toggle" :aria-expanded="isOpen(b.key)" @click.stop="setOpen(b.key, !isOpen(b.key))">
                  <UIcon :name="isOpen(b.key) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="wake-chev" />
                  <span class="wake-head">{{ tl(`${b.n} checks`) }}</span>
                </button>
                <span v-for="p in b.sum.parts" :key="p.tone" class="wake-part" :data-tone="p.tone" data-testid="wake-part">
                  <UIcon :name="TONE_ICON[p.tone]" class="wake-icon" /><span class="wake-count">{{ tl(p.text) }}</span>
                  <button v-for="c in p.chips" :key="c.id" type="button" class="wake-chip" :title="c.id" :aria-label="c.id" @click.stop="openTaskSheet(c.id)">{{ c.text }}</button>
                </span>
                <span v-if="b.from" class="wake-time">{{ b.from === b.to ? b.from : `${b.from}–${b.to}` }}</span>
              </div>

              <button v-else-if="b.k === 'quiet'" type="button" class="wake-row wake-quiet" data-testid="wake-quiet" :aria-expanded="isOpen(b.key)" @click="setOpen(b.key, !isOpen(b.key))">
                <UIcon :name="isOpen(b.key) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="wake-chev" />
                <span class="wake-head">{{ tl(`${b.n} quiet checks`) }}</span>
                <span v-if="b.from" class="wake-time">{{ `${b.from}–${b.to}` }}</span>
              </button>

              <div v-else-if="b.k === 'card'" class="wake card-note" :data-hit-key="b.key" data-testid="card-note">
                <div class="wake-row">
                  <span class="msg-wake" data-kind="card">{{ t('From the card') }}</span>
                  <span class="wake-head" :title="b.text">{{ b.text }}</span>
                  <span v-if="b.time" class="wake-time" :title="b.at || undefined">{{ b.time }}</span>
                </div>
              </div>

              <div v-else-if="b.k === 'wake'" class="wake" :class="{ loud: b.loud, open: isOpen(b.key) }" :data-kind="b.kind" :data-hit-key="b.key" data-testid="wake">
                <!-- A routine one: its kind's icon, its tasks, a short label and the reply's first sentence. -->
                <div v-if="b.answer && !b.loud" class="wake-row wake-line" :class="{ quiet: b.sum.quiet }" @click="setOpen(b.key, !isOpen(b.key))">
                  <UIcon :name="TONE_ICON[b.sum.tone]" class="wake-icon" :data-tone="b.sum.tone" />
                  <span v-if="b.sum.tasks.length" class="wake-chips">
                    <button v-for="id in b.sum.tasks" :key="id" type="button" class="wake-chip" @click.stop="openTaskSheet(id)">{{ id }}</button>
                  </span>
                  <button type="button" class="wake-toggle wake-head" :aria-expanded="isOpen(b.key)" @click.stop="setOpen(b.key, !isOpen(b.key))">
                    <span class="wake-label">{{ tl(b.sum.label) }}</span> {{ firstSentence(b.answer) }}
                  </button>
                  <span v-if="b.time" class="wake-time" :title="b.at || undefined">{{ b.time }}</span>
                </div>
                <button v-else type="button" class="wake-row" :aria-expanded="isOpen(b.key)" @click="setOpen(b.key, !isOpen(b.key))">
                  <span class="msg-wake" :data-kind="b.kind">{{ t(WAKE_LABEL[b.kind]) }}</span>
                  <span class="wake-head">{{ b.head }}</span>
                  <span v-if="b.time" class="wake-time" :title="b.at || undefined">{{ b.time }}</span>
                </button>
                <pre v-if="isOpen(b.key) || searching" class="wake-text">{{ b.text }}</pre>
                <p v-else-if="b.answer && b.loud" class="wake-answer">{{ b.answer }}</p>
              </div>

              <div v-else-if="b.k === 'user'" class="msg-user-wrap" :data-hit-key="b.key">
                <button v-if="b.reply" type="button" class="msg-quote" :aria-label="t('Show original message')" @click="gotoOrigin(b.origin)">
                  <UIcon name="i-lucide-corner-left-up" class="msg-quote-time" /><span class="msg-quote-time">{{ b.reply.time }}</span><span class="msg-quote-text">{{ b.reply.excerpt }}</span>
                </button>
                <MsgAttachments :srcs="b.srcs" :files="b.files" :text="b.text" :pasted="b.pasted" :offline="readOnly" @file="openPathMenu" />
                <UChatMessage
                  :id="b.key" role="user" side="right" variant="soft"
                  :parts="userParts(b)"
                  :ui="userUi(userRoot(b))"
                >
                  <template #content>
                    <UserText :text="b.text" :pasted="b.pasted" />
                  </template>
                </UChatMessage>
                <MsgStamp v-if="b.ts" :ts="b.ts" />
              </div>

              <template v-else-if="b.k === 'assistant'">
                <UChatMessage
                  :id="b.key" role="assistant" side="left" variant="naked"
                  :data-hit-key="b.key"
                  :parts="textParts(b)"
                  :ui="aiUi(`msg msg-ai tw-${agent || 'agent'}${canRun ? ' can-run' : ''}`)"
                >
                  <template #content>
                    <ChatMarkdown :html="b.html" :typing="typingAt(b.id)" :runs="runButtons" :check="hasTaskList(b) ? { pane: paneId, key: b.rid, at: b.ms ?? 0 } : undefined" @done="typingDone(b.id)" />
                  </template>
                </UChatMessage>
                <div v-if="!b.endsTurn && (b.ts || !readOnly || readAloudEngine !== 'off')" class="msg-actions">
                  <button v-if="!readOnly" type="button" class="msg-reply" @click="replyTo(b.key)">
                    <UIcon name="i-lucide-reply" /><span>{{ t('Reply') }}</span>
                  </button>
                  <ReadAloudButton :id="`${paneId}:${b.key}`" :text="b.text" />
                  <MsgStamp v-if="b.ts" :ts="b.ts" />
                </div>
                <template v-if="coord"><template v-for="p in proposalCards.get(b.key)" :key="p.key"><AutomationProposalCard v-if="p.auto" :p="p.auto" /><ProposalCard v-else :c="coord" :answer="p.answer" :can-goto="!p.answer && !!proposalSaidKey" @goto="gotoOrigin(proposalSaidKey)" /></template></template>
              </template>

              <UChatReasoning v-else-if="b.k === 'thinking'" class="omp-thinking" :text="b.text"
                :streaming="thoughtTyping(b.id) !== null" :duration="b.ms === undefined ? undefined : Math.max(1, Math.round(b.ms / 1000))"
                :auto-close-delay="450" :ui="THINKING_UI">
                <ChatMarkdown class="md" :html="b.html" :typing="thoughtTyping(b.id)" :speed="reducedMotion ? 'off' : 'fast'" :cipher="false" @done="thoughtDone(b.id)" />
              </UChatReasoning>

              <div v-else-if="b.k === 'job'" class="omp-job" :class="{ err: b.error, open: isOpen(b.key) }">
                <button type="button" class="omp-job-head" :disabled="!b.out" :aria-expanded="b.out ? isOpen(b.key) : undefined" @click="setOpen(b.key, !isOpen(b.key))">
                  <span class="omp-job-glyph">{{ b.error ? '✗' : '✓' }}</span>
                  <span class="omp-job-label">{{ tl('Background job completed', 'Tâche de fond terminée') }}</span>
                  <code>[{{ b.tool }}] {{ b.id }}</code>
                  <span v-if="b.ms !== undefined" class="omp-job-wall">{{ ompWall(b.ms) }}</span>
                  <UIcon v-if="b.out" :name="isOpen(b.key) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
                </button>
                <div v-if="b.out && isOpen(b.key)" class="omp-tool-out">
                  <div class="omp-tool-out-head"><span class="omp-tool-out-label">{{ b.error ? tl('Error', 'Erreur') : tl('Output', 'Sortie') }}</span><span v-if="b.ms !== undefined" class="omp-tool-out-right">wall {{ ompWall(b.ms) }}</span></div>
                  <pre>{{ b.out }}</pre>
                </div>
              </div>

              <ChatShellRun v-else-if="b.k === 'ompRun'" :tool="b.tool" :agent="agent" />
              <div v-else-if="b.k === 'system' && b.full" class="msg-cmd" :class="{ open: isOpen(b.key) }">
                <button type="button" class="msg-system" :aria-expanded="isOpen(b.key)" :title="isOpen(b.key) ? t('Collapse') : t('Show all')" @click="setOpen(b.key, !isOpen(b.key))">
                  <span>{{ b.text }}</span><UIcon :name="isOpen(b.key) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="msg-cmd-chev" />
                </button>
                <pre v-if="isOpen(b.key)" class="msg-shell-out">{{ b.full }}</pre>
              </div>
              <div v-else-if="b.k === 'system'" class="msg-system"><span>{{ b.text }}</span></div>
              <div v-else-if="b.k === 'error'" class="msg-notice msg-error" :class="{ long: b.long, open: isOpen(b.key) }">
                <div class="msg-notice-head"><UIcon name="i-lucide-circle-alert" /><span>{{ t('Error') }}</span></div>
                <div class="msg-notice-body msg-error-text">{{ b.text }}</div>
                <button v-if="b.long" type="button" class="msg-shell-more" :aria-expanded="isOpen(b.key)" @click="setOpen(b.key, !isOpen(b.key))">
                  <UIcon :name="isOpen(b.key) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
                  <span>{{ isOpen(b.key) ? t('Collapse') : t('Show all') }}</span>
                </button>
              </div>
              <div v-else-if="b.k === 'notice'" class="msg-notice" :class="{ long: b.long, open: isOpen(b.key), scheduled: b.scheduled }">
                <div class="msg-notice-head"><UIcon :name="b.icon" /><span>{{ b.label }}</span></div>
                <ChatMarkdown class="msg-notice-body md" :html="b.html" :typing="null" />
                <button v-if="b.long" type="button" class="msg-shell-more" :aria-expanded="isOpen(b.key)" @click="setOpen(b.key, !isOpen(b.key))">
                  <UIcon :name="isOpen(b.key) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
                  <span>{{ isOpen(b.key) ? t('Collapse') : t('Show all') }}</span>
                </button>
              </div>
              <div v-else-if="b.k === 'turn'" class="turn-end">
                <UTooltip v-if="b.copy" :text="t('Copy reply')" :disabled="!desk">
                  <UButton icon="i-lucide-copy" color="neutral" variant="ghost" size="xs" class="turn-copy" :aria-label="t('Copy reply')" @click="copyText(b.copy)" />
                </UTooltip>
                <button v-if="b.reply && !readOnly" type="button" class="msg-reply" @click="replyTo(b.reply)">
                  <UIcon name="i-lucide-reply" /><span>{{ t('Reply') }}</span>
                </button>
                <ReadAloudButton v-if="b.copy && b.reply" :id="`${paneId}:${b.reply}`" :text="b.copy" />
                <span>{{ b.text }}</span>
                <MsgStamp v-if="b.ts" :ts="b.ts" />
              </div>

              <!-- omp: a console, "OMP · N ACTIONS · Σ time", one line per call. -->
              <div v-else-if="b.k === 'tools' && isOmpGroup(b.list)" class="tools omp-console" :class="{ live: b.live }">
                <span class="fx-ring omp-ring" aria-hidden="true"><span class="fx-spin" /></span>
                <div class="omp-console-head">
                  <span class="omp-console-title">omp</span>
                  <span>{{ b.list.length }} {{ t('actions') }}</span>
                  <span v-if="ompTotalMs(b.list)" class="omp-console-total">Σ {{ ompWall(ompTotalMs(b.list)) }}</span>
                </div>
                <button
                  v-if="ompRows(b).hidden || (b.list.length > OMP_CONSOLE_SHOWN && isOpen(b.key))" type="button" class="omp-console-more"
                  :aria-expanded="isOpen(b.key)" @click="setOpen(b.key, !isOpen(b.key))"
                >
                  <template v-if="ompRows(b).hidden">⋯ {{ tl(`${ompRows(b).hidden} earlier actions`, `${ompRows(b).hidden} actions avant`) }}</template>
                  <template v-else>⋯ {{ t('Collapse') }}</template>
                </button>
                <MsgThumbs v-for="(srcs, j) in hiddenToolImages(b)" :key="`h${j}`" class="tool-thumbs" :srcs="srcs" :max="TOOL_THUMB_MAX" :offline="readOnly" :dupes="dupeSrcs" />
                <template v-for="(tool, j) in ompRows(b).rows" :key="`${b.key}:${b.list.length - ompRows(b).rows.length + j}`">
                  <OmpTool :tool="tool as OmpToolItem" :live="b.live && tool === b.list[b.list.length - 1]" />
                  <MsgThumbs v-if="tool.images" class="tool-thumbs" :srcs="itemImageSrcs(tool)" :max="TOOL_THUMB_MAX" :offline="readOnly" :dupes="dupeSrcs" />
                </template>
              </div>
              <div v-else-if="b.k === 'tools'" class="tools" :class="{ live: b.live }">
                <template v-if="b.list.length <= 3">
                  <template v-for="(tool, j) in b.list" :key="j">
                    <!-- Homelab fork: with its call known (Claude, Codex), expands to what it did (ToolCallDetail). -->
                    <UChatTool
                      v-if="tool.call" :open="isOpen(`${b.key}:${j}`)"
                      :text="toolLabel(tool)" :suffix="toolText(tool)" :icon="toolIcon(tool)"
                      :loading="b.live && j === b.list.length - 1" :streaming="b.live && j === b.list.length - 1" chevron="trailing"
                      :ui="TOOL_OPEN_UI"
                      :class="{ err: tool.error }"
                      @update:open="setOpen(`${b.key}:${j}`, $event)"
                    >
                      <ToolCallDetail v-if="isOpen(`${b.key}:${j}`)" :pane="pane.id" :file="chat.file" :call="tool.call" :live="b.live && j === b.list.length - 1" />
                    </UChatTool>
                    <UChatTool
                      v-else
                      :text="toolLabel(tool)" :suffix="toolText(tool)" :icon="toolIcon(tool)"
                      :loading="b.live && j === b.list.length - 1" :streaming="b.live && j === b.list.length - 1"
                      :ui="TOOL_UI"
                      :class="{ err: tool.error }"
                    />
                    <MsgThumbs v-if="tool.images" class="tool-thumbs" :srcs="itemImageSrcs(tool)" :max="TOOL_THUMB_MAX" :offline="readOnly" :dupes="dupeSrcs" />
                  </template>
                </template>
                <UChatTool
                  v-else :open="isOpen(b.key)" :text="`${b.list.length} ${t('actions')}`"
                  :suffix="groupSuffix(b.list[b.list.length - 1]!)"
                  :icon="b.live ? undefined : 'i-lucide-layers'" :loading="b.live" :streaming="b.live" chevron="trailing"
                  :ui="TOOL_GROUP_UI"
                  @update:open="setOpen(b.key, $event)"
                >
                  <template v-for="(tool, j) in b.list" :key="j">
                    <button
                      v-if="tool.call" type="button" class="tool-row tool-row-open" :class="{ err: tool.error, open: isOpen(`${b.key}:${j}`) }"
                      :aria-expanded="isOpen(`${b.key}:${j}`)" @click="setOpen(`${b.key}:${j}`, !isOpen(`${b.key}:${j}`))"
                    >
                      <UIcon :name="toolIcon(tool)" /><b>{{ toolLabel(tool) }}</b><span>{{ toolText(tool) }}</span>
                      <UIcon :name="isOpen(`${b.key}:${j}`) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="tool-row-chev" />
                    </button>
                    <div v-else class="tool-row" :class="{ err: tool.error }">
                      <UIcon :name="toolIcon(tool)" /><b>{{ toolLabel(tool) }}</b><span>{{ toolText(tool) }}</span>
                    </div>
                    <ToolCallDetail v-if="tool.call && isOpen(`${b.key}:${j}`)" :pane="pane.id" :file="chat.file" :call="tool.call" :live="b.live && j === b.list.length - 1" />
                    <MsgThumbs v-if="tool.images" class="tool-thumbs" :srcs="itemImageSrcs(tool)" :max="TOOL_THUMB_MAX" :offline="readOnly" :dupes="dupeSrcs" />
                  </template>
                </UChatTool>
                <MsgThumbs v-for="(srcs, j) in hiddenToolImages(b)" :key="`h${j}`" class="tool-thumbs" :srcs="srcs" :max="TOOL_THUMB_MAX" :offline="readOnly" :dupes="dupeSrcs" />
              </div>
            </template>
            <div v-if="rendered && !steadyList.length && !loadError" class="chat-empty">
              <UIcon name="i-lucide-message-square-dashed" class="chat-empty-icon" />
              <p>{{ t('No messages yet.') }}</p>
            </div>
            <template v-if="coord"><template v-for="p in proposalCards.get('')" :key="p.key"><AutomationProposalCard v-if="p.auto" :p="p.auto" /><ProposalCard v-else :c="coord" :answer="p.answer" :can-goto="!p.answer && !!proposalSaidKey" @goto="gotoOrigin(proposalSaidKey)" /></template></template>
            <div v-if="loadError" class="chat-empty"><p>{{ loadError }}</p></div>
          </template>
        </div>

        <Teleport to="body">
          <button
            v-if="selReply" ref="selBtn" type="button" class="sel-reply" :style="{ top: `${selReply.top}px`, left: `${selReply.left}px` }"
            :aria-label="t('Reply to this passage')" @pointerdown.prevent @mousedown.prevent @click="quote(pointRef(selReply.text, selReply.time, selReply.id))"
          >
            <UIcon name="i-lucide-reply" /><span>{{ t('Reply') }}</span>
          </button>
        </Teleport>
        <div v-if="queuedList.length || liveRun || (!readOnly && hasDraft)" class="queued-list">
          <!-- "!" command running: live output read from the screen. Messages sent meanwhile go under it. -->
          <ChatShellRun v-if="liveRun && liveRunAt === null" :tool="liveRun" :agent="agent" live />
          <!-- Already sent (visible as sent on screen), not yet in the transcript. -->
          <div v-for="q in queuedBubbles.filter(x => x.phase === 'sent')" :key="q.id" class="msg-user-wrap">
            <button v-if="q.reply" type="button" class="msg-quote" :aria-label="t('Show original message')" @click="gotoOrigin(q.origin)">
              <UIcon name="i-lucide-corner-left-up" class="msg-quote-time" /><span class="msg-quote-time">{{ q.reply.time }}</span><span class="msg-quote-text">{{ q.reply.excerpt }}</span>
            </button>
            <MsgAttachments :srcs="q.srcs" :files="q.files" :text="q.body" :pasted="q.pasted" :missing="q.missing" @file="openPathMenu" />
            <UChatMessage
              :id="`q:${q.id}`" role="user" side="right" variant="soft"
              :parts="pendingParts(q)"
              :ui="pendingUi(`msg msg-user msg-pending sent${sentSplit(q.body, q.pasted).text ? '' : ' msg-no-text'}`)"
            >
              <template #content>
                <UserText :text="q.body" :pasted="q.pasted" />
              </template>
            </UChatMessage>
            <div class="queued-tag sent" :role="queuedSending(q) ? 'status' : undefined">
              <UIcon :name="queuedSending(q) ? 'i-lucide-loader-circle' : 'i-lucide-clock'" :class="{ spin: queuedSending(q) }" /><span>{{ queuedLabel(q) }}</span>
            </div>
          </div>
          <div v-for="q in queuedBubbles.filter(x => x.phase === 'queued')" :key="q.id" class="msg-user-wrap">
            <button v-if="q.reply" type="button" class="msg-quote" :aria-label="t('Show original message')" @click="gotoOrigin(q.origin)">
              <UIcon name="i-lucide-corner-left-up" class="msg-quote-time" /><span class="msg-quote-time">{{ q.reply.time }}</span><span class="msg-quote-text">{{ q.reply.excerpt }}</span>
            </button>
            <MsgAttachments :srcs="q.srcs" :files="q.files" :text="q.body" :pasted="q.pasted" :missing="q.missing" @file="openPathMenu" />
            <UChatMessage
              :id="`q:${q.id}`" role="user" side="right" variant="soft"
              :parts="pendingParts(q)"
              :ui="pendingUi(`msg msg-user msg-pending queued${sentSplit(q.body, q.pasted).text ? '' : ' msg-no-text'}`)"
            >
              <template #content>
                <UserText :text="q.body" :pasted="q.pasted" />
              </template>
            </UChatMessage>
            <div v-if="q.state === 'failed' && !q.inInput" class="queued-tag failed" role="alert">
              <UIcon name="i-lucide-circle-alert" /><span>{{ t('Not sent') }}</span>
              <button type="button" class="queued-cancel" :disabled="Boolean(retrying)" @click="retryQueued(q)">
                <UIcon :name="retrying === q.id ? 'i-lucide-loader-circle' : 'i-lucide-rotate-cw'" :class="{ spin: retrying === q.id }" />{{ t('Retry') }}
              </button>
              <button type="button" class="queued-cancel" @click="cancelQueued(q)">
                <UIcon name="i-lucide-undo-2" />{{ t('Cancel') }}
              </button>
            </div>
            <div v-else class="queued-tag" :role="queuedSending(q) ? 'status' : undefined">
              <UIcon :name="queuedSending(q) ? 'i-lucide-loader-circle' : 'i-lucide-clock'" :class="{ spin: queuedSending(q) }" /><span>{{ queuedLabel(q) }}</span>
            </div>
          </div>
          <div v-for="q in queuedNotes" :key="q.id" class="wake card-note queued-note" data-testid="queued-note">
            <div class="wake-row">
              <span class="msg-wake" :data-kind="q.note!.kind">{{ q.note!.kind === 'card' ? t('From the card') : t(WAKE_LABEL[q.note!.kind]) }}</span>
              <span class="wake-head" :title="q.note!.text">{{ q.note!.text }}</span>
              <span class="wake-time">{{ t('sent when it finishes') }}</span>
            </div>
          </div>
          <!-- herdr-core: text left unsent in Claude's own input box, Claude's queue. -->
          <UnsentInput v-if="!readOnly && hasDraft" :pane="unsentPane" :shown="inputShown(queuedList, pane.draft?.text)" />
          <CodexRestartCard v-if="!readOnly && pane.stopped" :pane-id="pane.id" />
        </div>

        <ChatStatusLine :get="readStatus" />
      </UChatMessages>
    </div>
    <UDropdownMenu v-if="!sheetMenus" v-model:open="codeMenu.open" :items="codeMenuDropdown" :content="{ align: 'start', side: 'bottom', sideOffset: 4 }" :ui="{ content: 'hw-dropdown' }">
      <span class="path-anchor" :style="{ left: `${codeMenu.x}px`, top: `${codeMenu.y}px`, width: `${codeMenu.w}px`, height: `${codeMenu.h}px` }" aria-hidden="true" />
    </UDropdownMenu>
    <AppSheet v-model:open="filePeek.open" :title="filePeek.name || fileName(stripPosition(filePeek.path))" wide full screen>
      <template #sub><div :id="filePeekHead" /></template>
      <FilesView v-if="filePeek.open" :key="filePeek.path" :pane-id="paneId" :file="filePeek.path" :head="filePeekHead" @name="filePeek.name = $event" />
    </AppSheet>
  </div>
</template>
