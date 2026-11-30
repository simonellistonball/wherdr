// A tool line expanded in the conversation: what ToolCallDetail shows.
import { describe, expect, it } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import ToolCallDetail from '~/components/ToolCallDetail.vue'

let asked: string[] = []
const replies: Record<string, unknown> = {
  t1: { name: 'Bash', command: 'npm test', description: 'Run the tests', output: '12 passed', error: false, clipped: false },
  t2: { name: 'Edit', path: '/src/a.ts', edits: [{ old: 'const a = 1\nkeep', new: 'const a = 2\nkeep' }], output: '', error: false, clipped: false },
  t3: { name: 'Bash', command: 'sleep 60', output: null, error: false, clipped: false },
}
registerEndpoint('/api/chat/tool', (e) => {
  const id = new URL(e.node.req.url || '', 'http://x').searchParams.get('id') || ''
  asked.push(id)
  return replies[id]
})
const mount = (id: string) => mountSuspended(ToolCallDetail, { props: { pane: 'w1:p1', file: 's.jsonl', call: { line: '0:10', id } } })

describe('ToolCallDetail', () => {
  it('shows a command, its description and its output', async () => {
    const w = await mount('t1'); await flushPromises()
    expect(w.text()).toContain('Run the tests')
    expect(w.get('.tool-detail-cmd').text()).toContain('npm test')
    expect(w.get('.tool-detail-out').text()).toBe('12 passed')
    w.unmount()
  })
  it('shows an edit as removed and added lines', async () => {
    const w = await mount('t2'); await flushPromises()
    expect(w.get('.tool-detail-path').text()).toBe('/src/a.ts')
    expect(w.findAll('.tool-diff-line.del').map(l => l.text())).toEqual(['-const a = 1'])
    expect(w.findAll('.tool-diff-line.add').map(l => l.text())).toEqual(['+const a = 2'])
    w.unmount()
  })
  it('keeps a finished call, and asks again for one still running', async () => {
    asked = []
    ;(await mount('t1')).unmount()
    ;(await mount('t3')).unmount()
    const w = await mount('t3'); await flushPromises()
    expect(w.text()).toContain('Still running')
    expect(asked).toEqual(['t3', 't3'])
    w.unmount()
  })
})
