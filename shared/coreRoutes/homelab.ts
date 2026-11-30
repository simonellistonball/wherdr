// Routes of the homelab fork: an expanded tool call (server/api/chat/tool.get.ts) and the
// Beads plugin's server side (server/api/beads/,
// server/utils/beads.ts). See shared/coreRoutes.ts.
export default ['GET chat/tool', 'GET beads/list', 'GET beads/show', 'beads/edit', 'beads/quartermaster'] as string[]
