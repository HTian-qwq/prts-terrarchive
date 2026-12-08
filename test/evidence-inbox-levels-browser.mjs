// The Rhine evidence box shows a board's material by level: key first, then related and read;
// filters by level; sets a level; material on the board stays in the box, marked with its clues.
// Mounts the box alone over the real store (no 3-D scene), like the other panel tests.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { rhineHost, chromium, rhineBrowserOptions } from './helpers/rhine-browser-env.mjs'
import { createInvestigationStore } from '../src/investigation-store.js'
import { buildApi } from '../src/ui.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = resolve(process.env.PRTS_INVESTIGATION_QA_OUTPUT || join(root, 'work/evidence-levels'))
await mkdir(output, { recursive: true })
const { DomainFacility } = await import(pathToFileURL(join(rhineHost, 'packages/storage/storage-domain/lib/index.js')))
const { JsonStorageBackend } = await import(pathToFileURL(join(rhineHost, 'packages/storage/storage-json/lib/index.js')))
const backend = new JsonStorageBackend(join(output, `storage-${Date.now()}`))
const service = createInvestigationStore(new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: console }, { backend: 'json' }))
const session = 'qa-levels'
const doc = (uid, title, read) => ({ id: `document:qa:${uid}`, documentUid: uid, dataVersion: 'qa', title, origin: 'local', kind: 'story',
  state: read ? 'read' : 'found', agentRead: read, excerpt: `${title}摘要`, ...(read ? { lineStart: 1, lineEnd: 3, content: '第一行\n第二行\n第三行' } : {}) })
await service.recordSources(session, [doc('doc_a', '甲 · 关键原文', true), doc('doc_b', '乙 · 相关原文', true), doc('doc_c', '丙 · 只读过', true), doc('doc_d', '丁 · 只检索到', false)], 'find', 1)
const board = await service.update(session, { new_board: { title: '分级测试', objective: '证据盒按等级显示' },
  clues: [{ client_key: 'k', title: '用到乙的线索', sources: [{ source_id: 'doc_b', line_start: 1, line_end: 2 }] }] }, { callId: 'u', turnId: 1 })
const rev = async () => (await service.read(session, { board_id: board.board_id })).inboxRevision
await service.stage(session, { board_id: board.board_id, expected_inbox_revision: await rev(), changes: [{ action: 'add', source_id: 'doc_a', level: 'key', note: '直接支撑结论' }] }, { callId: 's', turnId: 1 })
await service.endTurn(session, 1, 'completed')
const api = buildApi({ investigations: service, effective: () => ({ enabledGames: ['arknights'] }) })

const page = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/rhine/rhine.css"><body style="margin:0;background:#eeece4"><div id="host" style="position:relative;width:1200px;height:900px"></div>
<script type="module">
const call = async (endpoint, payload) => (await fetch('/rpc/' + endpoint, { method: 'POST', body: JSON.stringify(payload) })).json();
window.call = call;
</script>`
const server = createServer(async (req, res) => {
  try {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); return res.end(page) }
    if (req.url === '/rhine/evidence-inbox-standalone.js') { res.setHeader('content-type', 'text/javascript'); return res.end(moduleText) }
    if (req.url.startsWith('/rhine/')) { res.setHeader('content-type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(await readFile(join(root, 'lib', req.url))) }
    if (req.url.startsWith('/rpc/')) {
      const chunks = []; for await (const c of req) chunks.push(c)
      const result = await api.call('POST', `/api/prts-corpus/${req.url.slice(5).replace('.', '/')}`, { session_id: session, ...JSON.parse(Buffer.concat(chunks).toString() || '{}') })
      res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(result.json))
    }
    res.statusCode = 404; res.end()
  } catch (error) { res.statusCode = 500; res.end(JSON.stringify({ error: error.message })) }
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
// The box module alone, bundled for this page (the Rhine bundle is one IIFE).
const { build } = await import('esbuild')
const bundle = await build({ entryPoints: [join(root, 'ui/rhine/evidence-inbox.ts')], bundle: true, format: 'esm', write: false, outdir: 'out',
  loader: { '.css': 'empty' }, target: 'es2022' })
const moduleText = bundle.outputFiles.find(f => f.path.endsWith('.js')).text
const browser = await chromium.launch(rhineBrowserOptions)
try {
  const p = await browser.newPage({ viewport: { width: 1200, height: 900 } })
  const errors = []; p.on('pageerror', e => errors.push(e.message))
  await p.goto(`http://127.0.0.1:${server.address().port}/`)
  // The panel module, built into the Rhine bundle, mounted over the same API the workbench uses.
  const mounted = await p.evaluate(async boardId => {
    const { mountEvidenceInbox } = await import('/rhine/evidence-inbox-standalone.js')
    const host = document.getElementById('host')
    const box = mountEvidenceInbox(host, { mutate: async payload => { const r = await window.call('investigation.inbox', { board_id: boardId, mutation_id: crypto.randomUUID(), ...payload }); await load(); return r }, read() {}, notify(m) { window.notice = m }, scene() {} })
    const load = async () => { const v = await window.call('investigation.get', { board_id: boardId }); box.setData(v.board, v.sources) }
    window.box = box; window.load = load
    await load(); box.setActive(true); box.setAnchor({ x: 600, y: 400, visible: true })
    return true
  }, board.board_id).catch(error => String(error))
  assert.equal(mounted, true, `mount: ${mounted}`)
  await p.locator('.rhine-inbox-entry').click()
  await p.locator('.rhine-inbox-panel').waitFor({ state: 'visible' })
  const rows = await p.locator('.rhine-inbox-select small').allInnerTexts()
  const titles = await p.locator('.rhine-inbox-select strong').allInnerTexts()
  assert.deepEqual(titles, ['甲 · 关键原文', '乙 · 相关原文', '丙 · 只读过'], 'key, related, read; what was only found stays on the archive rack')
  assert.match(rows[1], /已上板 C001/)
  assert.match(await p.locator('.rhine-inbox-subtitle').innerText(), /关键 1 · 相关 1 · 已读 1/)
  await p.screenshot({ path: join(output, 'levels-box.png') })
  // Filter by level.
  await p.locator('.rhine-inbox-levels button[data-level="read"]').click()
  assert.deepEqual(await p.locator('.rhine-inbox-select strong').allInnerTexts(), ['丙 · 只读过'])
  // Set a level: 丙 becomes key (a user's choice).
  await p.locator('.rhine-inbox-select').first().click()
  await p.locator('.rhine-inbox-grade button[data-level="key"]').click()
  await p.waitForFunction(() => /关键/.test(window.notice || ''))
  const saved = (await service.read(session, { board_id: board.board_id })).materials.find(m => m.source_id.endsWith('doc_c'))
  assert.deepEqual([saved.level, saved.levelBy], ['key', 'user'])
  console.log(JSON.stringify({ ok: true, titles, rows, errors }))
} finally { await browser.close(); server.close(); await service.close() }
