// Homelab fork: beads is the only task system and quartermaster the only
// dispatcher, so wherdr's own project management (projects, board, coordinators,
// autopilot, automations) and Alfred are off unless NUXT_PUBLIC_PROJECTS=true.
// Reads still answer (project management reports itself off, Alfred "not
// started"), so the app's sections load; every write is refused, so nothing
// turns project management on or starts Alfred or a coordinator.
// Runs after guard.ts (middleware run in file name order).
const projectsOn = () => Boolean(useRuntimeConfig().public.projects)
const PM_WRITE = /^\/api\/(pm|alfred)(\/|$)/

export default defineEventHandler((event) => {
  if (projectsOn() || event.method === 'GET' || event.method === 'HEAD') return
  const path = event.path.split('?')[0]!
  if (PM_WRITE.test(path)) return sendError(event, 403, { error: 'Project management and Alfred are off in this wherdr (beads and quartermaster run the tasks)', code: 'pm_off' })
})
