// Homelab fork: with project management off (app/utils/projectsOn.ts), its pages
// (the board, Tasks to review, Settings › Projects) lead home or to Settings.
import { projectsOn } from '~/utils/projectsOn'

export default defineNuxtRouteMiddleware((to) => {
  if (projectsOn()) return
  if (to.path === '/board' || to.path === '/review') return navigateTo('/', { replace: true })
  if (to.path === '/settings' && to.query.section === 'projects') return navigateTo({ path: '/settings', query: { ...to.query, section: undefined } }, { replace: true })
})
