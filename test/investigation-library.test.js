import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInvestigationStore, LIBRARY_MIGRATION, legacySessionsFromStorageDir, portfolioSchema } from '../src/investigation-store.js'

function memoryFacility(seed = {}) {
  const values = new Map(Object.entries(seed))
  return { values, async open(spec) {
    let tail = Promise.resolve()
    const schema = Object.values(spec.tables)[0].valueSchema
    const table = { get: () => values.get(spec.name), put: async (_k, v) => { values.set(spec.name, structuredClone(schema.parse(v))) },
      update(_k, op) { const p = tail.then(async () => { const v = schema.parse(op(values.get(spec.name))); values.set(spec.name, structuredClone(v)); return structuredClone(v) }); tail = p.catch(() => {}); return p } }
    return { table: () => table, close: async () => {} }
  } }
}
const exec = (callId, turnId = 1) => ({ callId, turnId })
const read = (uid, title, lines = 20) => ({ id: `document:v1:${uid}`, documentUid: uid, documentId: `story:${uid}`, dataVersion: 'v1', title,
  state: 'read', agentRead: true, lineStart: 1, lineEnd: lines, content: Array.from({ length: lines }, (_, i) => `${title}第${i + 1}行`).join('\n') })
const clue = (key, source_id, extra = {}) => ({ client_key: key, kind: 'excerpt', title: key, summary: key, interpretation: 'observation',
  sources: [{ source_id, line_start: 2, line_end: 3 }], ...extra })

test('a board started in one session is listed, continued and cited from another', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a')
  const started = await store.update('A', { new_board: { title: '塔露拉', objective: '整理转变' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))

  // Session B sees the board in the shared library, not as its own yet.
  const listed = await store.read('B')
  assert.deepEqual(listed.boards.map(row => [row.id, row.inThisSession, row.sessionCount]), [[started.board_id, false, 1]])
  assert.equal(store.peek('B').boards.length, 0, 'the Agent context lists only boards this session worked on')
  const agentListing = await store.inspect('B', {})
  assert.equal(agentListing.boards[0].title, '塔露拉')
  assert.match(agentListing.guidance, /所有会话共享/)

  // B continues with its own reading; both sessions' sources live on the board.
  await store.recordSources('B', [read('doc_b', '乙')], 'read-b')
  const before = await store.inspect('B', { board_id: started.board_id, section: 'board' })
  const continued = await store.update('B', { board_id: started.board_id, expected_revision: before.revision, clues: [clue('乙证据', 'doc_b')] }, exec('b1', 5))
  assert.equal(continued.revision, 2)
  const fromA = await store.read('A', { board_id: started.board_id })
  assert.deepEqual(fromA.board.clues.map(c => c.title), ['甲证据', '乙证据'])
  assert.deepEqual(fromA.sources.map(s => s.title).sort(), ['乙', '甲'])
  assert(fromA.board.clues.every(c => c.sources.every(ref => /^S[0-9a-f]{12}$/.test(ref.source_id))))
  assert.equal(fromA.sessionCount, 2)
  assert.equal(store.peek('B').boards[0].id, started.board_id)

  // B may cite A's verified reading straight from the board, without reading it again.
  const reused = await store.update('B', { board_id: started.board_id, expected_revision: 2, clues: [clue('复用甲', '甲')] }, exec('b2', 5))
  assert.equal(reused.revision, 3)
  await assert.rejects(store.update('B', { board_id: started.board_id, expected_revision: 3, clues: [clue('越界', '甲', { sources: [{ source_id: '甲', line_start: 30, line_end: 31 }] })] }, exec('b3', 5)),
    { code: 'INVESTIGATION_SOURCE_UNREAD' }, 'line checks still apply to board copies')
})

test('watch wakes a session when another session writes a shared board', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a')
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [] }, exec('a1'))
  const { commitSeq } = await store.watch('B', 0)
  const waiting = store.watch('B', commitSeq)
  await store.update('A', { board_id: board.board_id, expected_revision: 1, clues: [clue('新线索', 'doc_a')] }, exec('a2'))
  const woke = await Promise.race([waiting, new Promise(resolve => setTimeout(() => resolve('timeout'), 1000))])
  assert.notEqual(woke, 'timeout')
  assert(woke.commitSeq > commitSeq)
})

test('concurrent writes to one board from two sessions are serialised; a stale revision conflicts', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  for (const session of ['A', 'B']) await store.recordSources(session, [read(`doc_${session}`, session)], `read-${session}`)
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [] }, exec('a1'))
  const results = await Promise.allSettled([
    store.update('A', { board_id: board.board_id, expected_revision: 1, clues: [clue('A 的线索', 'doc_A')] }, exec('a2')),
    store.update('B', { board_id: board.board_id, expected_revision: 1, clues: [clue('B 的线索', 'doc_B')] }, exec('b2', 3)),
  ])
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected'])
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'INVESTIGATION_CONFLICT')
  assert.equal((await store.read('A', { board_id: board.board_id })).board.clues.length, 1)
})

function legacyPortfolio(sessionId) {
  const source = { ...read('doc_old', '旧资料'), id: 'R0001', sourceId: 'document:v1:doc_old', kind: 'story', origin: 'local', excerpt: '', callId: 'read',
    updatedAt: new Date().toISOString(), contentHash: 'x', ranges: [{ start: 1, end: 20 }], fragments: [] }
  const legacyClue = { id: 'C001', kind: 'excerpt', title: '旧线索', summary: '', detail: '', interpretation: 'observation', status: 'active', importance: 'key',
    sources: [{ source_id: 'R0001', line_start: 2, line_end: 3 }], contentRevision: 1, layoutRevision: 0, authoredBy: 'agent', editedBy: 'agent',
    createdAt: 't', updatedAt: 't', styleSeed: 1, variant: 0, userLayoutLocked: false }
  const board = { id: `B-${sessionId}`, title: '旧调查', objective: '旧目标', createdAt: 't', updatedAt: '2026-01-01T00:00:00.000Z', knowledgeRevision: 1, layoutRevision: 0,
    clues: [legacyClue], relations: [], evidenceInbox: [], inboxRevision: 0, openQuestions: [], nextClue: 2, reports: [] }
  return portfolioSchema.parse({ schemaVersion: 1, sessionId, commitSeq: 3, boards: [board], runs: [], sources: [source], nextSource: 2, mutations: {}, migrations: [] })
}

test('the first library listing migrates every legacy session that saved boards, found in the storage directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prts-storages-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const hash = value => createHash('sha256').update(value).digest('hex')
  const name = `prts_inv_${hash('legacy').slice(0, 32)}`
  // The JSON backend's file wraps the portfolio; the scan finds it at any depth.
  await writeFile(join(dir, `${name}.json`), JSON.stringify({ tables: { portfolios: { state: legacyPortfolio('legacy') } } }))
  await writeFile(join(dir, `prts_inv_${'0'.repeat(32)}.json`), '{ not json')
  assert.deepEqual(await legacySessionsFromStorageDir(dir), ['legacy'])
  assert.deepEqual(await legacySessionsFromStorageDir(join(dir, 'missing')), [])
  const store = createInvestigationStore(memoryFacility({ [name]: legacyPortfolio('legacy') }), { legacySessions: () => legacySessionsFromStorageDir(dir) })
  t.after(() => store.close())
  const listed = await store.inspect('fresh', {})
  assert.deepEqual(listed.boards.map(row => row.id), ['B-legacy'], 'a brand-new session sees boards saved by sessions it never opened')
})

test('boards saved inside a session move to the library once, with references rewritten', async () => {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const source = { ...read('doc_old', '旧资料'), id: 'R0001', sourceId: 'document:v1:doc_old', kind: 'story', origin: 'local', excerpt: '', callId: 'read',
    updatedAt: new Date().toISOString(), contentHash: 'x', ranges: [{ start: 1, end: 20 }], fragments: [] }
  const legacyClue = { id: 'C001', kind: 'excerpt', title: '旧线索', summary: '', detail: '', interpretation: 'observation', status: 'active', importance: 'key',
    sources: [{ source_id: 'R0001', line_start: 2, line_end: 3 }], contentRevision: 1, layoutRevision: 0, authoredBy: 'agent', editedBy: 'agent',
    createdAt: 't', updatedAt: 't', styleSeed: 1, variant: 0, userLayoutLocked: false }
  const board = { id: 'B-legacy', title: '旧调查', objective: '旧目标', createdAt: 't', updatedAt: '2026-01-01T00:00:00.000Z', knowledgeRevision: 1, layoutRevision: 0,
    clues: [legacyClue], relations: [], evidenceInbox: [{ source_id: 'R0001', note: '', status: 'pending', addedBy: 'agent', addedAt: 't', updatedAt: 't', clueIds: [] }], inboxRevision: 1,
    openQuestions: [], nextClue: 2, reports: [{ id: 'r1', version: 1, title: '旧报告', summary: '', markdown: '正文', publishedAt: 't', runId: 'run-1', basisKnowledgeRevision: 1,
      clues: [legacyClue], sources: [{ ...source, fragments: undefined, content: undefined }] }] }
  const legacy = portfolioSchema.parse({ schemaVersion: 1, sessionId: 'old', commitSeq: 3, boards: [board], runs: [{ id: 'run-1', boardId: 'B-legacy', turnId: '1', reason: '', startedAt: 't', status: 'completed' }],
    sources: [source], nextSource: 2, mutations: {}, migrations: [] })
  const facility = memoryFacility({ [`prts_inv_${hash('old').slice(0, 32)}`]: legacy })
  const store = createInvestigationStore(facility)
  const listed = await store.read('old')
  assert.deepEqual(listed.boards.map(row => [row.id, row.inThisSession]), [['B-legacy', true]])
  const moved = await store.read('other', { board_id: 'B-legacy' })
  const boardSource = moved.sources[0].id
  assert.match(boardSource, /^S[0-9a-f]{12}$/)
  assert.equal(moved.board.clues[0].sources[0].source_id, boardSource)
  assert.equal(moved.board.evidenceInbox[0].source_id, boardSource)
  assert.equal(moved.board.reports[0].sources[0].id, boardSource)
  assert.equal(moved.board.reports[0].clues[0].sources[0].source_id, boardSource)
  const portfolio = facility.values.get(`prts_inv_${hash('old').slice(0, 32)}`)
  assert.equal(portfolio.boards.length, 0)
  assert(portfolio.migrations.includes(LIBRARY_MIGRATION))
  await store.close()
  // Reopening neither duplicates the board nor loses it.
  const reopened = createInvestigationStore(facility)
  assert.equal((await reopened.read('old')).boards.length, 1)
  await reopened.close()
})
