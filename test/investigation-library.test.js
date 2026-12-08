import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireInvestigationStore, createInvestigationStore, LIBRARY_MIGRATION, legacySessionsFromStorageDir, portfolioSchema } from '../src/investigation-store.js'

/** `fail(name, op)` returning true makes that write reject, as a full disk would. */
function memoryFacility(seed = {}, fail = () => false) {
  const values = new Map(Object.entries(seed))
  return { values, async open(spec) {
    let tail = Promise.resolve()
    const schema = Object.values(spec.tables)[0].valueSchema
    const refuse = op => { if (fail(spec.name, op)) throw new Error('disk full') }
    const table = { get: () => values.get(spec.name), put: async (_k, v) => { refuse('put'); values.set(spec.name, structuredClone(schema.parse(v))) },
      update(_k, op) { const p = tail.then(async () => { const v = schema.parse(op(values.get(spec.name))); refuse('update'); values.set(spec.name, structuredClone(v)); return structuredClone(v) }); tail = p.catch(() => {}); return p },
      delete: async () => values.delete(spec.name) }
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
  assert.deepEqual(fromA.board.clues.map(c => c.sources[0].source_id), ['document:v1:doc_a', 'document:v1:doc_b'], 'clues cite the same ids both sessions hold')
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

test('boards saved inside a session move to the library once, and numbered sources take their identity as id', async () => {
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
  assert.equal(boardSource, 'document:v1:doc_old')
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


test('a line is citable when this session or the board holds it as read; nobody-read lines are not', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲', 20)], 'read-a')
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))
  // B read only the first five lines itself; lines 15–16 were verified on the board by A.
  await store.recordSources('B', [read('doc_a', '甲', 5)], 'read-b')
  const lines = (line_start, line_end) => [{ source_id: 'doc_a', line_start, line_end }]
  const cited = await store.update('B', { board_id: board.board_id, expected_revision: 1, clues: [clue('板上已核验', 'doc_a', { sources: lines(15, 16) })] }, exec('b1', 2))
  assert.equal(cited.revision, 2)
  assert.deepEqual(cited.warnings, [])
  await assert.rejects(store.update('B', { board_id: board.board_id, expected_revision: 2, clues: [clue('无人读过', 'doc_a', { sources: lines(30, 31) })] }, exec('b2', 2)),
    { code: 'INVESTIGATION_SOURCE_UNREAD' })
  // Outside that board, B's own reading is all that counts.
  const own = await store.cite('B', { sources: lines(15, 16) }, exec('b3', 9))
  assert.equal(own.adjusted[0].read_ranges, '1–5', 'answer citations count only the session’s own reading')
  assert.equal((await store.read('B', { section: 'sources' })).sources[0].lineEnd, 5, 'the board does not rewrite what the session itself read')
})

test('the Agent reads a source body kept on a board, by the id the board lists or by document_uid', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a')
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))
  const listed = await store.inspect('B', { board_id: board.board_id, section: 'clues' })
  const sourceId = listed.clues[0].sources[0].source_id
  assert.equal(sourceId, listed.sources[0].id)
  assert.equal(sourceId, (await store.read('A', { section: 'sources' })).sources[0].id, 'one id in the session that read it and on the board')
  for (const key of [sourceId, 'doc_a', '甲']) {
    const body = await store.inspect('B', { section: 'source', source_id: key, board_id: board.board_id })
    assert.match(body.source.content, /甲第3行/, `by ${key}`)
    assert.equal(body.source.agentRead, true)
  }
  await assert.rejects(store.inspect('B', { section: 'source', source_id: 'doc_a' }), { code: 'INVESTIGATION_NOT_FOUND' }, 'a session that never used the board names it')
  // Once B has worked on the board, the board is searched without being named.
  await store.update('B', { board_id: board.board_id, expected_revision: 1, clues: [clue('复用', 'doc_a')] }, exec('b1', 2))
  assert.match((await store.inspect('B', { section: 'source', source_id: 'doc_a' })).source.content, /甲第3行/)
})

test('a failed board write leaves the session as it was, so the same request can be retried', async t => {
  let failing = false
  const facility = memoryFacility({}, (name, op) => failing && name.startsWith('prts_board_') && op === 'put')
  const store = createInvestigationStore(facility)
  t.after(() => store.close())
  const cards = { migration_id: 'legacy-1', cards: [{ id: 'c1', title: '旧卡片', body: '内容', kind: 'note' }] }
  failing = true
  await assert.rejects(store.importLegacy('S', cards), /disk full/)
  await assert.rejects(store.createUserBoard('S', { mutation_id: 'new', title: '没建成的板' }), /disk full/)
  assert.equal(store.reviewSummary('S').pending_count, 0, 'no notice points at a board that was never saved')
  failing = false
  const imported = await store.importLegacy('S', cards)
  assert.equal(imported.imported, true, 'the cards are imported by the retry, not marked as already migrated')
  assert.equal((await store.read('S', { board_id: imported.board_id })).board.clues[0].title, '旧卡片')
  assert.deepEqual(await store.importLegacy('S', cards), imported, 'and a repeat of the successful request replays its result')
})

test('a session commit that fails after the board was written takes the board write back', async t => {
  let failing = false
  const facility = memoryFacility({}, (name, op) => failing && name.startsWith('prts_inv_') && name !== 'prts_inv_library' && op === 'update')
  const store = createInvestigationStore(facility)
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a')
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [] }, exec('a1'))
  const args = { board_id: board.board_id, expected_revision: 1, clues: [clue('甲证据', 'doc_a')] }
  failing = true
  await assert.rejects(store.update('A', args, exec('a2')), /disk full/)
  await assert.rejects(store.update('A', { new_board: { title: '另一块', objective: '目标' }, clues: [] }, exec('a3')), /disk full/)
  failing = false
  const listing = await store.read('A')
  assert.deepEqual(listing.boards.map(row => [row.title, row.knowledgeRevision]), [['话题', 1]], 'neither the half-written revision nor the unrecorded board remains')
  assert.equal((await store.update('A', args, exec('a2'))).revision, 2, 'the retry applies once')
})

test('numbered sources of an earlier build are renamed everywhere, and their old numbers still resolve', async t => {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const legacy = legacyPortfolio('old')
  legacy.sources.push({ ...legacy.sources[0], id: 'R0002', sourceId: 'https-page', documentId: undefined, documentUid: undefined, dataVersion: undefined,
    title: '网页', origin: 'web', url: 'https://example.com/page#top', agentRead: false, state: 'found', ranges: [], lineStart: undefined, lineEnd: undefined })
  legacy.nextSource = 3
  legacy.rack = [{ source_id: 'R0002', addedAt: 't' }]
  legacy.boards[0].evidenceInbox = [{ source_id: 'R0002', note: '用户放入', status: 'pending', addedBy: 'user', addedAt: 't', updatedAt: 't', clueIds: [] }]
  legacy.boards[0].inboxRevision = 1
  legacy.attention = [{ key: JSON.stringify(['inbox', 'B-old', 'R0002']), area: 'inbox', board_id: 'B-old', item_id: 'R0002', title: '网页', action: 'add', revision: 3, updated_at: 't' }]
  legacy.citations = [{ turn: '1', at: 't', sources: [{ source_id: 'R0001', line_start: 2, line_end: 3 }] }]
  const name = `prts_inv_${hash('old').slice(0, 32)}`
  const facility = memoryFacility({ [name]: portfolioSchema.parse(legacy) })
  const store = createInvestigationStore(facility)
  t.after(() => store.close())
  await store.prepare('old')
  const saved = facility.values.get(name)
  const page = saved.sources.find(source => source.origin === 'web').id
  assert.deepEqual(saved.sources.map(source => source.id), ['document:v1:doc_old', page])
  assert.match(page, /^web:[0-9a-f]{32}$/)
  assert.deepEqual(saved.rack.map(item => item.source_id), [page])
  assert.equal(saved.citations[0].sources[0].source_id, 'document:v1:doc_old')
  assert.deepEqual(saved.legacySourceIds, { R0001: 'document:v1:doc_old', R0002: page })
  // The notice the user left before the upgrade is answered by reading the evidence box.
  assert.equal(store.reviewSummary('old').pending_count, 1)
  const inbox = await store.inspect('old', { board_id: 'B-old', section: 'inbox' })
  assert.ok(inbox.items.map(item => item.source_id).includes(page), "the user's material is in the box (with what the clues use)")
  await store.acknowledge('old', inbox._review, 'ack')
  assert.equal(store.reviewSummary('old').pending_count, 0)
  // A turn that still has the old number in its transcript can keep using it.
  const before = await store.inspect('old', { board_id: 'B-old', section: 'board' })
  const updated = await store.update('old', { board_id: 'B-old', expected_revision: before.revision, clues: [clue('沿用旧编号', 'R0001')] }, exec('u1', 4))
  assert.equal((await store.read('old', { board_id: 'B-old' })).board.clues.at(-1).sources[0].source_id, 'document:v1:doc_old')
  assert.equal(updated.revision, before.revision + 1)
  await store.close()
  const reopened = createInvestigationStore(facility)
  await reopened.prepare('old')
  assert.equal(facility.values.get(name).sources.length, 2, 'reopening renames nothing further')
  await reopened.close()
})

test('a board record whose sources carry other ids is read under their identity', async t => {
  const facility = memoryFacility()
  const first = createInvestigationStore(facility)
  await first.recordSources('A', [read('doc_a', '甲')], 'read-a')
  const made = await first.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))
  await first.close()
  // Rewrite the saved record the way a build that numbered board sources separately left it.
  const record = [...facility.values.keys()].find(name => name.startsWith('prts_board_'))
  const doc = facility.values.get(record)
  doc.sources[0].id = 'S0123456789ab'
  doc.board.clues[0].sources[0].source_id = 'S0123456789ab'
  const second = createInvestigationStore(facility)
  t.after(() => second.close())
  const view = await second.read('A', { board_id: made.board_id })
  assert.equal(view.sources[0].id, 'document:v1:doc_a')
  assert.equal(view.board.clues[0].sources[0].source_id, 'document:v1:doc_a')
  // The next write saves the record under those ids.
  await second.update('A', { board_id: made.board_id, expected_revision: 1, clues: [clue('再一条', 'doc_a')] }, exec('a2'))
  assert.deepEqual(facility.values.get(record).sources.map(source => source.id), ['document:v1:doc_a'])
})

test('one document read in two releases is cited by document_uid, in a session and on a shared board', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  const v2 = uid => ({ ...read(uid, '甲'), id: `document:v2:${uid}`, dataVersion: 'v2' })
  // A read v1 before a corpus update and v2 after it.
  await store.recordSources('A', [read('doc_x', '甲')], 'read-v1')
  await store.recordSources('A', [v2('doc_x')], 'read-v2')
  const cited = await store.cite('A', { sources: [{ source_id: 'doc_x', line_start: 2, line_end: 3 }] }, exec('c1'))
  assert.equal(cited.cited, 1)
  assert.equal(cited.unresolved, undefined)
  // B, on the new release, continues A's board that holds the v1 copy.
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('旧版证据', 'document:v1:doc_x')] }, exec('a1'))
  await store.recordSources('B', [v2('doc_x')], 'read-b')
  const continued = await store.update('B', { board_id: board.board_id, expected_revision: 1, clues: [clue('新版证据', 'doc_x')] }, exec('b1', 2))
  assert.equal(continued.revision, 2)
  const saved = (await store.read('B', { board_id: board.board_id })).board.clues.at(-1)
  assert.equal(saved.sources[0].source_id, 'document:v2:doc_x', 'the latest reading is the one cited')
  // Clues on the board already cite the document (in both releases), so citing it during B's
  // board turn, by either id, leaves the evidence box alone.
  const staged = await store.cite('B', { sources: [{ source_id: 'doc_x' }] }, exec('b2', 2))
  const again = await store.cite('B', { sources: [{ source_id: 'document:v1:doc_x' }] }, exec('b3', 2))
  assert.equal(staged.staged + again.staged, 0)
  // The document is one material, already related through the clues; both releases share it.
  const inbox = (await store.read('B', { board_id: board.board_id })).materials
  assert.equal(inbox.length, 1); assert.equal(inbox[0].level, 'related'); assert.ok(inbox[0].clueIds.length)
})

test('a board write whose session record and undo both failed is answered from the board on retry', async t => {
  let armed = false, sessionFailed = false
  const facility = memoryFacility({}, (name, op) => {
    if (!armed) return false
    if (name.startsWith('prts_inv_') && name !== 'prts_inv_library' && op === 'update') { sessionFailed = true; return true }
    // The undo fails too, as when the process stops between the two writes.
    return sessionFailed && (name.startsWith('prts_board_') && op === 'put' || name === 'prts_inv_library' && op === 'update')
  })
  const store = createInvestigationStore(facility)
  t.after(() => store.close())
  const made = await store.createUserBoard('S', { mutation_id: 'make', title: '手动板' })
  const edit = { board_id: made.board_id, mutation_id: 'edit-1', changes: [{ client_key: 'k', title: '用户线索', summary: '', kind: 'question' }] }
  armed = true
  await assert.rejects(store.edit('S', edit), /disk full/)
  armed = false; sessionFailed = false
  const retried = await store.edit('S', edit)
  assert.deepEqual(retried.updated_ids, ['C001'])
  assert.deepEqual((await store.read('S', { board_id: made.board_id })).board.clues.map(c => c.id), ['C001'], 'the clue is not added twice')
  assert.deepEqual(await store.edit('S', edit), retried, 'later repeats replay from the session')
  await assert.rejects(store.edit('S', { ...edit, changes: [] }), { code: 'INVESTIGATION_IDEMPOTENCY' })
  // A creation whose session record and undo failed is found again, not created twice.
  armed = true
  await assert.rejects(store.createUserBoard('S', { mutation_id: 'make-2', title: '第二块' }), /disk full/)
  armed = false; sessionFailed = false
  const second = await store.createUserBoard('S', { mutation_id: 'make-2', title: '第二块' })
  assert.deepEqual((await store.read('S')).boards.map(row => row.title).sort(), ['手动板', '第二块'])
  assert.equal((await store.read('S', { board_id: second.board_id })).board.title, '第二块')
})

test('renamed evidence entries that collapse onto one source keep the pending one (as key material)', async t => {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const legacy = legacyPortfolio('old')
  // The same document entered as a search hit (R0002) and as a reading (R0001).
  legacy.sources.push({ ...legacy.sources[0], id: 'R0002', sourceId: 'hit', agentRead: false, state: 'found', ranges: [] })
  legacy.boards[0].evidenceInbox = [
    { source_id: 'R0002', note: '早先移出', status: 'removed', removedBy: 'agent', addedBy: 'agent', addedAt: 't', updatedAt: '2026-01-02T00:00:00.000Z', clueIds: [] },
    { source_id: 'R0001', note: '用户待整理', status: 'pending', addedBy: 'user', addedAt: 't', updatedAt: '2026-01-01T00:00:00.000Z', clueIds: [] }]
  legacy.boards[0].inboxRevision = 4
  const store = createInvestigationStore(memoryFacility({ [`prts_inv_${hash('old').slice(0, 32)}`]: portfolioSchema.parse(legacy) }))
  t.after(() => store.close())
  const board = (await store.read('old', { board_id: 'B-old' })).board
  // The two old entries collapse into one document; the user's pending material wins and becomes key.
  assert.deepEqual(board.evidenceInbox.map(item => [item.source_id, item.level, item.note]), [['document:v1:doc_old', 'key', '用户待整理']])
  assert.equal(board.inboxRevision, 5, 'the evidence box changed, so its revision moves')
})

test('a citation that leaves the board unchanged does not rewrite it or wake other sessions', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a')
  await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [] }, exec('a1', 7))
  const first = await store.cite('A', { sources: [{ source_id: 'doc_a' }] }, exec('c1', 7))
  assert.equal(first.staged, 1)
  const { commitSeq } = await store.watch('B', 0)
  for (const callId of ['c2', 'c3']) assert.equal((await store.cite('A', { sources: [{ source_id: 'doc_a' }] }, exec(callId, 7))).staged, 0)
  assert.equal((await store.watch('B', 0)).commitSeq, commitSeq, 'the library did not move')
})

test('a source received again unchanged between two identical citations does not rewrite the board', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a')
  await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [] }, exec('a1', 7))
  await store.cite('A', { sources: [{ source_id: 'doc_a', line_start: 2, line_end: 3 }] }, exec('c1', 7))
  const { commitSeq } = await store.watch('B', 0)
  // Reading the board or the source again re-delivers the same record under a new call.
  await new Promise(resolve => setTimeout(resolve, 5))
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a-again')
  await store.cite('A', { sources: [{ source_id: 'doc_a', line_start: 2, line_end: 3 }] }, exec('c2', 7))
  assert.equal((await store.watch('B', 0)).commitSeq, commitSeq, 'only bookkeeping changed, so the library did not move')
  // New reading still reaches the board.
  await store.recordSources('A', [read('doc_a', '甲', 30)], 'read-more')
  await store.cite('A', { sources: [{ source_id: 'doc_a', line_start: 25, line_end: 26 }] }, exec('c3', 7))
  assert.ok((await store.watch('B', 0)).commitSeq > commitSeq, 'a wider read range is a real change')
})

test('citing a source a live clue on the working board already cites leaves the evidence box alone', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲'), read('doc_b', '乙')], 'read')
  const started = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1', 7))
  const cited = await store.cite('A', { sources: [{ source_id: 'doc_a', line_start: 2, line_end: 3 }, { source_id: 'doc_b' }] }, exec('c1', 7))
  assert.equal(cited.staged, 1, 'only the source not yet on the board is staged')
  const inbox = await store.inspect('A', { board_id: started.board_id, section: 'inbox' })
  assert.deepEqual(inbox.items.map(item => [item.source_id, item.clueIds.length > 0]), [['document:v1:doc_a', true], ['document:v1:doc_b', false]])
})

test('a document not on the board, cited under two releases in one board turn, takes one evidence slot', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  const v2 = uid => ({ ...read(uid, '甲'), id: `document:v2:${uid}`, dataVersion: 'v2' })
  await store.recordSources('A', [read('doc_x', '甲')], 'read-v1')
  await store.recordSources('A', [v2('doc_x')], 'read-v2')
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [] }, exec('a1', 3))
  const first = await store.cite('A', { sources: [{ source_id: 'document:v2:doc_x' }] }, exec('c1', 3))
  const second = await store.cite('A', { sources: [{ source_id: 'document:v1:doc_x' }] }, exec('c2', 3))
  assert.equal(first.staged + second.staged, 1)
  assert.equal((await store.read('A', { board_id: board.board_id })).board.evidenceInbox.length, 1)
})

test('a board that cannot move to the library stays in its session, which still loads, and moves on a later load', async t => {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const legacy = legacyPortfolio('old')
  legacy.boards.push({ ...structuredClone(legacy.boards[0]), id: 'B-second', title: '第二块' })
  const name = `prts_inv_${hash('old').slice(0, 32)}`
  const blocked = `prts_board_${hash('B-second').slice(0, 32)}`
  let failing = true
  const facility = memoryFacility({ [name]: portfolioSchema.parse(legacy) }, (domain, op) => failing && domain === blocked && op === 'put')
  const warnings = []
  const first = createInvestigationStore(facility, { logger: { warn: message => warnings.push(message) } })
  await first.prepare('old')
  assert.deepEqual(facility.values.get(name).boards.map(board => board.id), ['B-second'], 'only the board that failed stays behind')
  assert.equal(facility.values.get(name).migrations.includes(LIBRARY_MIGRATION), false)
  assert.deepEqual(first.peek('old').boards.map(board => board.id).sort(), ['B-old', 'B-second'], 'the Agent still sees both')
  assert.match(warnings.join('\n'), /B-second/)
  // Session writes keep the board that has not moved yet.
  await first.recordSources('old', [read('doc_new', '新资料')], 'read-new')
  assert.deepEqual(facility.values.get(name).boards.map(board => board.id), ['B-second'])
  await first.close()
  failing = false
  const second = createInvestigationStore(facility)
  t.after(() => second.close())
  await second.prepare('old')
  assert.deepEqual(facility.values.get(name).boards, [])
  assert(facility.values.get(name).migrations.includes(LIBRARY_MIGRATION))
  assert.deepEqual((await second.read('old')).boards.map(row => row.id).sort(), ['B-old', 'B-second'])
})

test('a damaged library index is repaired from its readable rows and the original is kept', async t => {
  const facility = memoryFacility()
  const first = createInvestigationStore(facility)
  await first.recordSources('A', [read('doc_a', '甲')], 'read-a')
  const made = await first.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))
  await first.close()
  const library = facility.values.get('prts_inv_library')
  library.boards.push({ id: 'B-broken', title: 42 })
  const second = createInvestigationStore(facility, { logger: { warn: () => {} } })
  t.after(() => second.close())
  const listed = await second.read('A')
  assert.deepEqual(listed.boards.map(row => row.id), [made.board_id])
  assert.equal((await second.read('A', { board_id: made.board_id })).board.clues[0].title, '甲证据')
})

test('the legacy scan failing does not fail preparing a session', async t => {
  const store = createInvestigationStore(memoryFacility(), { legacySessions: async () => { throw new Error('storage directory unreadable') }, logger: { warn: () => {} } })
  t.after(() => store.close())
  await store.prepare('A')
  assert.deepEqual((await store.read('A')).boards, [])
})

test('a board over its size limit sheds saved reading no citation needs, instead of refusing every write', async t => {
  const store = createInvestigationStore(memoryFacility(), { boardBytes: 60000 })
  t.after(() => store.close())
  const page = (start, text) => ({ ...read('doc_big', '长篇'), lineStart: start, lineEnd: start, content: text })
  await store.recordSources('A', [page(2, '被引用的第二行'), page(3, '无关'.repeat(12000))], 'read')
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('引用', 'doc_big', { sources: [{ source_id: 'doc_big', line_start: 2, line_end: 2, quote: '被引用的第二行' }] })] }, exec('a1'))
  const saved = await store.read('A', { board_id: board.board_id })
  assert.equal(saved.board.clues.length, 1)
  const stored = saved.sources.find(source => source.documentUid === 'doc_big')
  assert.deepEqual(stored.fragments.map(f => f.content), ['被引用的第二行'], 'the cited page is kept, the rest of the reading is not')
  assert.deepEqual(stored.ranges.map(r => [r.start, r.end]).sort(), [[2, 2], [3, 3]], 'read ranges stay, so verified lines remain citable')
})

test('board records beyond the open limit are closed when idle and reopen on demand', async t => {
  const open = new Set()
  const base = memoryFacility()
  const facility = { values: base.values, async open(spec) {
    const domain = await base.open(spec)
    if (spec.name.startsWith('prts_board_')) {
      assert(!open.has(spec.name), `${spec.name} opened twice`)
      open.add(spec.name)
    }
    return { ...domain, close: async () => { open.delete(spec.name) } }
  } }
  const store = createInvestigationStore(facility)
  t.after(() => store.close())
  await store.recordSources('A', [read('doc_a', '甲')], 'read-a')
  const ids = []
  for (let i = 0; i < 40; i++) ids.push((await store.update('A', { new_board: { title: `板 ${i}`, objective: '目标' }, clues: [clue(`线索 ${i}`, 'doc_a')] }, exec(`a${i}`, i))).board_id)
  for (const id of ids) await store.read('A', { board_id: id })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert(open.size <= 32, `at most 32 board records stay open (${open.size})`)
  assert.equal((await store.read('A', { board_id: ids[0] })).board.clues[0].title, '线索 0', 'a closed record reopens')
})

test('a user edit on a shared board is noticed by the other sessions working on it', async t => {
  const store = createInvestigationStore(memoryFacility())
  t.after(() => store.close())
  for (const session of ['A', 'B']) await store.recordSources(session, [read('doc_a', '甲')], `read-${session}`)
  const board = await store.update('A', { new_board: { title: '话题', objective: '目标' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))
  await store.update('B', { board_id: board.board_id, expected_revision: 1, clues: [clue('乙证据', 'doc_a')] }, exec('b1', 2))
  assert.equal(store.reviewSummary('B').pending_count, 0)
  await store.edit('A', { board_id: board.board_id, mutation_id: 'u1', changes: [{ client_key: 'k', title: '用户补充', summary: '', kind: 'question' }] })
  for (let i = 0; i < 50 && !store.reviewSummary('B').pending_count; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert(store.reviewSummary('B').pending_count >= 1, 'B is told about the user change')
  const notices = store.peek('B').attention.filter(item => item.board_id === board.board_id)
  assert(notices.some(item => item.action === 'added' && item.title === '用户补充'))
})

test('evidence notices naming board-numbered sources of an earlier build are dropped', async t => {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const legacy = legacyPortfolio('old')
  legacy.attention = [{ key: JSON.stringify(['inbox', 'B-old', 'S0123456789ab']), area: 'inbox', board_id: 'B-old', item_id: 'S0123456789ab', title: '旧', action: 'add', revision: 2, updated_at: 't' }]
  const store = createInvestigationStore(memoryFacility({ [`prts_inv_${hash('old').slice(0, 32)}`]: portfolioSchema.parse(legacy) }))
  t.after(() => store.close())
  await store.prepare('old')
  assert.equal(store.reviewSummary('old').pending_count, 0)
})


/** Sessions named `<owner>:<n>`; the host-side scope is the owner. Unknown sessions have none. */
const ownerScope = owners => sessionId => owners.get(sessionId)

test('scoped libraries: sessions of one scope share boards; another scope can neither list, read nor write them', async t => {
  const owners = new Map([['alice-1', 'alice'], ['alice-2', 'alice'], ['bob-1', 'bob']])
  const facility = memoryFacility()
  const store = createInvestigationStore(facility, { sessionScope: ownerScope(owners) })
  t.after(() => store.close())
  await store.recordSources('alice-1', [read('doc_a', '甲')], 'read-a')
  const board = await store.update('alice-1', { new_board: { title: '塔露拉', objective: '整理转变' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))

  // The same scope shares the library, as the unscoped store does for every session.
  assert.deepEqual((await store.read('alice-2')).boards.map(row => row.id), [board.board_id])
  assert.equal((await store.read('alice-2', { board_id: board.board_id })).board.clues.length, 1)

  // Another scope: an empty library, and the board id it learns elsewhere opens nothing.
  assert.deepEqual((await store.read('bob-1')).boards, [])
  assert.deepEqual((await store.inspect('bob-1', {})).boards, [])
  await assert.rejects(store.read('bob-1', { board_id: board.board_id }), { code: 'INVESTIGATION_NOT_FOUND' })
  await assert.rejects(store.inspect('bob-1', { board_id: board.board_id, section: 'clues' }), { code: 'INVESTIGATION_NOT_FOUND' })
  await store.recordSources('bob-1', [read('doc_b', '乙')], 'read-b')
  await assert.rejects(store.update('bob-1', { board_id: board.board_id, expected_revision: 1, clues: [clue('越权', 'doc_b')] }, exec('b1', 3)),
    { code: 'INVESTIGATION_NOT_FOUND' })
  await assert.rejects(store.open('bob-1', { mode: 'resume', board_id: board.board_id }, exec('b2', 3)), { code: 'INVESTIGATION_NOT_FOUND' })
  assert.equal((await store.read('alice-1', { board_id: board.board_id })).board.clues.length, 1, 'the refused writes left the board alone')

  // Bob's own board lives in his library only.
  const own = await store.update('bob-1', { new_board: { title: '乙话题', objective: '目标' }, clues: [clue('乙证据', 'doc_b')] }, exec('b3', 3))
  assert.deepEqual((await store.read('alice-1')).boards.map(row => row.id), [board.board_id])
  assert.deepEqual((await store.read('bob-1')).boards.map(row => row.id), [own.board_id])
  // Nothing went to the shared library, and each scope has its own index.
  assert.equal(facility.values.get('prts_inv_library'), undefined)
  assert.equal([...facility.values.keys()].filter(name => name.startsWith('prts_inv_library_')).length, 2)
  // Session records keep the scope key, not the host's scope text.
  const recorded = [...facility.values.values()].find(value => value?.sessionId === 'alice-1')
  assert.match(recorded.scope, /^[0-9a-f]{32}$/)
  assert(!JSON.stringify(recorded).includes('"alice"'))
})

test('scoped libraries: a session without a scope is refused, and a recorded scope cannot change', async t => {
  const owners = new Map([['alice-1', 'alice']])
  const facility = memoryFacility()
  const store = createInvestigationStore(facility, { sessionScope: ownerScope(owners) })
  t.after(() => store.close())
  await assert.rejects(store.read('stranger'), { code: 'INVESTIGATION_SCOPE_MISSING' })
  await assert.rejects(store.recordSources('stranger', [read('doc_a', '甲')], 'r'), { code: 'INVESTIGATION_SCOPE_MISSING' })
  await store.read('alice-1')
  owners.set('alice-1', 'mallory')
  await assert.rejects(store.read('alice-1'), { code: 'INVESTIGATION_SCOPE_MISMATCH' }, 'a live session the host moves is refused')
  await store.close()
  // After a restart the recorded scope still decides.
  const reopened = createInvestigationStore(facility, { sessionScope: ownerScope(owners) })
  await assert.rejects(reopened.read('alice-1'), { code: 'INVESTIGATION_SCOPE_MISMATCH' })
  owners.set('alice-1', 'alice')
  assert.deepEqual((await reopened.read('alice-1')).boards, [])
  await reopened.close()
  // A scoped record opened by a store that shares one library is refused as well.
  const shared = createInvestigationStore(facility)
  await assert.rejects(shared.read('alice-1'), { code: 'INVESTIGATION_SCOPE_MISMATCH' })
  await shared.close()
})

test('scoped libraries: a write wakes the watchers of its scope only', async t => {
  const owners = new Map([['alice-1', 'alice'], ['alice-2', 'alice'], ['bob-1', 'bob']])
  const store = createInvestigationStore(memoryFacility(), { sessionScope: ownerScope(owners) })
  t.after(() => store.close())
  await store.recordSources('alice-1', [read('doc_a', '甲')], 'read-a')
  const before = { alice: (await store.watch('alice-2', 0)).commitSeq, bob: (await store.watch('bob-1', 0)).commitSeq }
  const settle = promise => Promise.race([promise.then(() => 'woke'), new Promise(resolve => setTimeout(() => resolve('quiet'), 300))])
  const alice = settle(store.watch('alice-2', before.alice)), bob = settle(store.watch('bob-1', before.bob))
  await store.update('alice-1', { new_board: { title: '话题', objective: '目标' }, clues: [clue('甲证据', 'doc_a')] }, exec('a1'))
  assert.deepEqual([await alice, await bob], ['woke', 'quiet'])
})

test('one storage facility serves either one shared library or scoped libraries, never both', async () => {
  const facility = memoryFacility()
  const shared = acquireInvestigationStore(facility, {})
  assert.throws(() => acquireInvestigationStore(facility, { sessionScope: () => 'x' }), { code: 'INVESTIGATION_SCOPE_CONFLICT' })
  const again = acquireInvestigationStore(facility, {})
  assert.equal(again.service, shared.service)
  await again.release(); await shared.release()
})

test('a reopened store lists the library to a session that has not read any board yet', async () => {
  const facility = memoryFacility()
  // A per-user library (boardLibrary: scoped), as on a multi-user server.
  const sessionScope = () => 'site-user'
  const first = createInvestigationStore(facility, { sessionScope })
  const made = await first.createUserBoard('writer', { mutation_id: 'm1', title: '手动板' })
  await first.close()
  // A fresh process: the reader's first request is a listing, before any board was opened.
  const reopened = createInvestigationStore(facility, { sessionScope })
  const listed = await reopened.read('reader')
  assert.deepEqual(listed.boards.map(row => row.id), [made.board_id])
  assert.deepEqual((await reopened.inspect('agent', {})).boards.map(row => row.id), [made.board_id])
  await reopened.close()
})

test('mergeScopes folds one scope\'s boards into another\'s, for open sessions too', async t => {
  const owners = new Map([['guest-1', 'guest'], ['acct-1', 'acct']])
  const store = createInvestigationStore(memoryFacility(), { sessionScope: ownerScope(owners) })
  t.after(() => store.close())
  const guestBoard = await store.createUserBoard('guest-1', { mutation_id: 'g', title: '访客板' })
  const accountBoard = await store.createUserBoard('acct-1', { mutation_id: 'a', title: '账号板' })
  // The host reassigns the guest's session first, then folds the library.
  owners.set('guest-1', 'acct')
  assert.deepEqual(await store.mergeScopes('guest', 'acct'), { moved: 1 })
  const listed = (await store.read('acct-1')).boards.map(row => row.id).sort()
  assert.deepEqual(listed, [guestBoard.board_id, accountBoard.board_id].sort())
  // The guest's open session now sees the account's library, and can still edit its board.
  assert.equal((await store.read('guest-1')).boards.length, 2)
  assert.equal((await store.read('guest-1', { board_id: guestBoard.board_id })).title, '访客板')
  // A second merge moves nothing; merging a scope into itself is a no-op.
  assert.deepEqual(await store.mergeScopes('guest', 'acct'), { moved: 0 })
  assert.deepEqual(await store.mergeScopes('acct', 'acct'), { moved: 0 })
})

test('deleteScope erases a scope\'s boards and session records, and leaves other scopes alone', async t => {
  const owners = new Map([['gone-1', 'gone'], ['kept-1', 'kept']])
  const facility = memoryFacility()
  const store = createInvestigationStore(facility, { sessionScope: ownerScope(owners) })
  t.after(() => store.close())
  const gone = await store.createUserBoard('gone-1', { mutation_id: 'g', title: '要删除的板' })
  const kept = await store.createUserBoard('kept-1', { mutation_id: 'k', title: '保留的板' })
  assert.deepEqual(await store.deleteScope('gone', ['gone-1']), { boards: 1, sessions: 1 })
  assert.deepEqual((await store.read('gone-1')).boards, [])
  await assert.rejects(store.read('gone-1', { board_id: gone.board_id }), { code: 'INVESTIGATION_NOT_FOUND' })
  // The board record itself is empty, not only unlisted.
  assert.equal([...facility.values.entries()].some(([, value]) => JSON.stringify(value ?? '').includes('要删除的板')), false)
  assert.equal((await store.read('kept-1', { board_id: kept.board_id })).title, '保留的板')
})

test('a board saved before the material levels opens with its evidence box as levels: pending and promoted stay in, removed stay out, clue sources are related', async t => {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const legacy = legacyPortfolio('lv')
  const extra = id => ({ ...legacy.sources[0], id, sourceId: `document:v1:doc_${id}`, documentUid: `doc_${id}`, documentId: `story:doc_${id}`, title: `资料${id}` })
  legacy.sources.push(extra('R0002'), extra('R0003'), extra('R0004'))
  legacy.nextSource = 5
  const entry = (source_id, status, addedBy, removedBy) => ({ source_id, note: `${status} note`, status, addedBy, addedAt: 't', updatedAt: 't', clueIds: [], ...(removedBy ? { removedBy } : {}) })
  legacy.boards[0].evidenceInbox = [entry('R0002', 'pending', 'user'), entry('R0003', 'promoted', 'agent'), entry('R0004', 'removed', 'agent', 'user')]
  const store = createInvestigationStore(memoryFacility({ [`prts_inv_${hash('lv').slice(0, 32)}`]: portfolioSchema.parse(legacy) }))
  t.after(() => store.close())
  const view = await store.read('lv', { board_id: 'B-lv' })
  const title = id => view.sources.find(s => s.id === id)?.title
  const levels = Object.fromEntries(view.materials.map(m => [title(m.source_id), [m.level, m.levelBy]]))
  assert.deepEqual(levels, { 资料R0002: ['key', 'user'], 资料R0003: ['related', 'agent'], 资料R0004: [null, 'user'], 旧资料: ['related', 'agent'] })
  assert.equal(view.board.materialsVersion, 1)
  assert.ok(view.board.evidenceInbox.every(item => item.status === undefined), 'the old status field is gone after migration')
})
