<script setup lang="ts">
// A tool line of the conversation, expanded (ChatView): the command, the edit
// as removed / added lines, the written content or the input, then what came
// back. Read once from GET /api/chat/tool when it opens; a finished call is
// kept (a transcript line never changes), a running one is read again on
// each opening. See shared/toolDetail.ts.
import { type ToolCallRef, type ToolDetail, editLines } from '#shared/toolDetail'

const props = defineProps<{ pane: string, file: string | null, call: ToolCallRef, live?: boolean }>()

const key = computed(() => `${props.pane}|${props.file}|${props.call.line}|${props.call.id}`)
const detail = ref<ToolDetail | null>(toolDetailCache.get(key.value) ?? null)
const error = ref('')
const loading = ref(false)

async function load() {
  if (!props.file) { error.value = t('No details for this action.'); return }
  const k = key.value
  loading.value = true
  error.value = ''
  try {
    const q = new URLSearchParams({ pane: props.pane, file: props.file, line: props.call.line, id: props.call.id })
    const d = await api<ToolDetail>(`/api/chat/tool?${q}`)
    if (k !== key.value) return
    detail.value = d
    if (d.output !== null) rememberToolDetail(k, d)
  } catch (e) {
    if (k === key.value) error.value = (e as Error).message
  } finally {
    if (k === key.value) loading.value = false
  }
}
onMounted(() => { if (!detail.value) load() })
// Still running when it opened: read again once it is done.
watch(() => props.live, (live, was) => { if (was && !live && detail.value?.output === null) load() })

const diffs = computed(() => (detail.value?.edits || []).map(e => editLines(e)))
</script>

<script lang="ts">
// Finished calls, kept for the page's life (at most TOOL_DETAIL_MAX).
const TOOL_DETAIL_MAX = 200
const toolDetailCache = new Map<string, ToolDetail>()
function rememberToolDetail(k: string, d: ToolDetail) {
  if (toolDetailCache.size >= TOOL_DETAIL_MAX) toolDetailCache.delete(toolDetailCache.keys().next().value!)
  toolDetailCache.set(k, d)
}
</script>

<template>
  <div class="tool-detail">
    <p v-if="loading && !detail" class="tool-detail-note">{{ t('Loading…') }}</p>
    <p v-if="error" class="tool-detail-note err" role="alert">{{ error }}</p>
    <template v-if="detail">
      <p v-if="detail.description" class="tool-detail-desc">{{ detail.description }}</p>
      <pre v-if="detail.command" class="tool-detail-pre tool-detail-cmd"><span class="tool-detail-sign" aria-hidden="true">❯</span>{{ detail.command }}</pre>
      <p v-if="detail.path" class="tool-detail-path mono">{{ detail.path }}</p>
      <div v-for="(lines, i) in diffs" :key="i" class="tool-detail-pre tool-detail-diff" :aria-label="t('Changes')">
        <div v-for="(l, j) in lines" :key="j" class="tool-diff-line" :class="{ add: l.k === '+', del: l.k === '-' }"><span class="tool-diff-sign" aria-hidden="true">{{ l.k }}</span>{{ l.text || ' ' }}</div>
      </div>
      <pre v-if="detail.content" class="tool-detail-pre">{{ detail.content }}</pre>
      <pre v-if="detail.patch" class="tool-detail-pre">{{ detail.patch }}</pre>
      <pre v-if="detail.input" class="tool-detail-pre">{{ detail.input }}</pre>
      <template v-if="detail.output !== null">
        <pre v-if="detail.output" class="tool-detail-pre tool-detail-out" :class="{ err: detail.error }">{{ detail.output }}</pre>
        <p v-else class="tool-detail-note">{{ t('No output') }}</p>
      </template>
      <p v-else class="tool-detail-note">{{ t('Still running…') }}</p>
      <p v-if="detail.clipped" class="tool-detail-note">{{ t('Shortened: the full text is in the transcript.') }}</p>
    </template>
  </div>
</template>

<style scoped>
.tool-detail { display: grid; gap: 6px; padding: 6px 0 10px 22px; min-width: 0; }
.tool-detail-desc { margin: 0; font-size: 13px; color: var(--text-2); }
.tool-detail-path { margin: 0; font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.tool-detail-pre {
  margin: 0; max-height: 320px; overflow: auto; padding: 8px 10px; border: 1px solid var(--line-soft);
  background: var(--surface); font: 400 12px/1.45 var(--mono); color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere;
}
.tool-detail-cmd { color: var(--text); }
.tool-detail-sign { margin-right: 8px; color: var(--dim); }
.tool-detail-out.err { color: var(--danger); }
.tool-detail-diff { padding: 4px 0; }
.tool-diff-line { padding: 0 10px; }
.tool-diff-line.add { background: color-mix(in srgb, var(--green) 14%, transparent); }
.tool-diff-line.del { background: color-mix(in srgb, var(--danger) 14%, transparent); }
.tool-diff-sign { display: inline-block; width: 14px; color: var(--dim); }
.tool-detail-note { margin: 0; font: 400 11px/1.3 var(--mono); letter-spacing: .06em; text-transform: uppercase; color: var(--dim); }
.tool-detail-note.err { color: var(--danger); text-transform: none; letter-spacing: 0; }
</style>
