// Homelab fork: wherdr's own project management, coordinators, autopilot and
// Alfred are hidden unless the server starts with NUXT_PUBLIC_PROJECTS=true
// (nuxt.config.ts, server/middleware/projects-off.ts). Tasks are beads, shown by
// the Beads plugin (plugins/beads).
export const projectsOn = () => Boolean(useRuntimeConfig().public.projects)
