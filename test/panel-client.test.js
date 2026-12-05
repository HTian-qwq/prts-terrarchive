import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const code = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
function loadClient() {
  let plugin
  vm.runInNewContext(code, {
    window: { __ModuleLoader__: { load({ factory }) { plugin = factory(() => ({})) } } },
    console, AbortController, DOMException, performance, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  })
  return plugin
}

test('sidebar browse, search and reader pages register for every skin and open through the host sidebar', () => {
  const { __panelStateForTest: panel } = loadClient()
  const disposers = [], tabs = [], slots = [], opened = []
  const ctx = {
    effect: operation => { disposers.push(operation()) },
    sidebarRight: { openTab: (kind, options) => opened.push([kind, options]) },
    sidebarRightTabs: { register: definition => { tabs.push(definition); return () => tabs.splice(tabs.indexOf(definition), 1) } },
    slots: { inject: (_name, install) => install(), register: (entry, component) => { slots.push({ ...entry, component }); return () => slots.splice(slots.findIndex(s => s.key === entry.key && s.id === entry.id), 1) } },
  }
  assert.equal(panel.openPanelPage('search'), false, 'no sidebar yet: nothing to open')
  panel.registerPanelTabs(ctx)
  assert.deepEqual(tabs.map(tab => tab.kind), [panel.PANEL_KINDS.browse, panel.PANEL_KINDS.search, panel.PANEL_KINDS.reader])
  assert(tabs.every(tab => tab.keepMounted && typeof tab.title === 'function'))
  assert.equal(tabs[0].guide?.length, 1, 'browse appears on the sidebar guide page')
  assert.equal(tabs[1].guide?.length, 1, 'search appears on the sidebar guide page')
  assert.equal(tabs[2].guide, undefined, 'the reader is only opened with a target')
  const bodies = slots.filter(slot => slot.name === 'sidebar.right.pane.tab')
  assert.deepEqual(bodies.map(slot => slot.key), tabs.map(tab => tab.id))
  assert(bodies.every(slot => typeof slot.component === 'function'))
  assert(slots.some(slot => slot.name === 'conversation.session.header.utilities' && slot.id === 'prts-panel'))

  assert.equal(panel.openPanelPage('reader', { documentId: 'story:x', line: 12 }), true)
  assert.equal(JSON.stringify(opened), JSON.stringify([[panel.PANEL_KINDS.reader, { params: { documentId: 'story:x', line: 12 } }]]))
  assert.equal(panel.openPanelPage('unknown'), false)

  for (const dispose of disposers.reverse()) if (typeof dispose === 'function') dispose()
  assert.equal(tabs.length, 0)
  assert.equal(slots.length, 0)
  assert.equal(panel.openPanelPage('search'), false, 'unloading the sidebar scope forgets the service')
})
