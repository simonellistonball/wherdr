// A tool call of the conversation, expanded: what the agent asked for and
// what came back, read again from the transcript (shared/toolDetail.ts).
// `?pane=&file=&line=<start:length>&id=<tool call id>`.
export default defineApi(async (event) => {
  const q = getQuery(event)
  const p = findPane(String(q.pane || ''))
  const d = p ? await transcripts.toolCall(p, String(q.file || ''), String(q.line || ''), String(q.id || '')).catch(() => null) : null
  if (!d) throw new HerdrError('not_found', 'This tool call is no longer in the conversation')
  return d
})
