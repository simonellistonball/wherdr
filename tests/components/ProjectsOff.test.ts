// Homelab fork: with project management off (the default; app/utils/projectsOn.ts),
// Home has no Board button and Alfred's row, the coordinators and the tasks to
// review stay mounted (their reads gate the first load) but hidden.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import HomeView from '~/components/HomeView.vue'
import { eventsOpen, herdrState } from '~/composables/useHerdr'

vi.mock('~/utils/projectsOn', () => ({ projectsOn: () => false }))
registerEndpoint('/api/pm/overview', () => ({ enabled: false, projects: [], templates: [] }))
const pass = { template: '<div><slot /></div>' }

describe('project management off', () => {
  beforeEach(() => {
    herdrState.value = { ok: true, panes: [], machines: [{ key: '', label: 'Local', local: true, status: 'online', error: null }], workspaces: [] } as never
    eventsOpen.value = true
  })
  afterEach(() => {
    herdrState.value = { ok: false, workspaces: [], panes: [] }
    eventsOpen.value = false
  })

  it('Home shows no Board button, and Alfred is hidden', async () => {
    const w = await mountSuspended(HomeView, { global: { stubs: { UContextMenu: pass, UTooltip: pass } } })
    expect(w.find('[data-testid="home-board"]').exists()).toBe(false)
    expect(w.find('[aria-label="Board"]').exists()).toBe(false)
    const alfred = w.find('[data-testid="alfred"]')
    // Mounted (its read gates the first load), under a wrapper v-show keeps at display: none.
    expect(alfred.exists()).toBe(true)
    expect((alfred.element.closest('.alfred-card')!.parentElement as HTMLElement).style.display).toBe('none')
    w.unmount()
  })
})
