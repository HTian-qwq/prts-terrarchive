// A board's material in three layers (docs/rhine-interaction-flow.md, 资料层级): the archive rack holds
// what the board's investigation found, the evidence box what PRTS read and what is related or key,
// and the clue board what was organised. A level the user sets stands; PRTS only raises levels.
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { createInvestigationStore } from '../src/investigation-store.js'

function memoryFacility(seed = {}) {
  const values = new Map(Object.entries(seed))
  return { values, async open(spec) {
    let tail = Promise.resolve()
    const schema = Object.values(spec.tables)[0].valueSchema ?? z.any()
    const table = { get: () => values.get(spec.name), put: async (_k, v) => { values.set(spec.name, structuredClone(schema.parse(v))) },
      update(_k, op) { const p = tail.then(async () => { const v = schema.parse(op(values.get(spec.name))); values.set(spec.name, structuredClone(v)); return structuredClone(v) }); tail = p.catch(() => {}); return p },
      delete: async () => values.delete(spec.name) }
    return { table: () => table, close: async () => {} }
  } }
}
const exec = (callId, turnId = 1) => ({ callId, turnId })
const found = (uid, title) => ({ id: `document:v1:${uid}`, documentUid: uid, dataVersion: 'v1', title, state: 'found', excerpt: `${title}的摘要` })
const read = (uid, title) => ({ ...found(uid, title), state: 'read', agentRead: true, lineStart: 1, lineEnd: 3, content: '第一行\n第二行\n第三行' })
const byTitle = async (s, session, boardId) => {
  const view = await s.read(session, { board_id: boardId })
  const title = id => view.sources.find(src => src.id === id)?.title
  return Object.fromEntries(view.materials.map(m => [title(m.source_id), { level: m.level, by: m.levelBy, clues: m.clueIds.length }]))
}

test('what a board turn finds goes on its archive rack, and what PRTS read into its evidence box, before and after the board is opened', async () => {
  const s = createInvestigationStore(memoryFacility())
  try {
    // Found and read before the turn writes the board: filed when it does.
    await s.recordSources('S', [found('doc_a', '甲'), read('doc_b', '乙')], 'search-1', 1)
    const b = await s.update('S', { new_board: { title: '调查', objective: '目标' }, clues: [] }, exec('u1'))
    assert.deepEqual(await byTitle(s, 'S', b.board_id), { 甲: { level: null, by: null, clues: 0 }, 乙: { level: 'read', by: 'agent', clues: 0 } })
    // Found during the turn after the board is open: filed at once.
    await s.recordSources('S', [found('doc_c', '丙'), read('doc_d', '丁')], 'search-2', 1)
    await s.flushReceipts('S')
    const after = await byTitle(s, 'S', b.board_id)
    assert.equal(after.丙.level, null); assert.equal(after.丁.level, 'read')
    // Another turn's finds, with no board in that turn, stay off the board.
    await s.endTurn('S', 1, 'completed')
    await s.recordSources('S', [found('doc_e', '戊')], 'search-3', 2)
    await s.flushReceipts('S')
    assert.equal((await byTitle(s, 'S', b.board_id)).戊, undefined)
    const row = (await s.read('S')).boards.find(x => x.id === b.board_id)
    assert.equal(row.materialCount, 4); assert.equal(row.boxCount, 2)
  } finally { await s.close() }
})

test('levels: PRTS raises and never lowers; the user\'s level and removal stand; reading never brings removed material back', async () => {
  const s = createInvestigationStore(memoryFacility())
  try {
    await s.recordSources('S', [read('doc_a', '甲'), read('doc_b', '乙')], 'read', 1)
    const b = await s.update('S', { new_board: { title: '调查', objective: '目标' }, clues: [] }, exec('u'))
    const stage = (changes, rev, id) => s.stage('S', { board_id: b.board_id, expected_inbox_revision: rev, changes }, exec(id))
    const rev = async () => (await s.read('S', { board_id: b.board_id })).inboxRevision
    await stage([{ action: 'add', source_id: 'doc_a', level: 'key', note: '直接支撑结论' }, { action: 'add', source_id: 'doc_b' }], await rev(), 'st1')
    let m = await byTitle(s, 'S', b.board_id)
    assert.equal(m.甲.level, 'key'); assert.equal(m.乙.level, 'related')
    // PRTS does not lower its own level.
    await stage([{ action: 'add', source_id: 'doc_a', level: 'related' }], await rev(), 'st2')
    assert.equal((await byTitle(s, 'S', b.board_id)).甲.level, 'key')
    // The user lowers it; PRTS cannot raise it again.
    await s.editInbox('S', { board_id: b.board_id, mutation_id: 'lower', expected_inbox_revision: await rev(), action: 'level', source_id: 'doc_a', level: 'read' })
    await stage([{ action: 'add', source_id: 'doc_a', level: 'key' }], await rev(), 'st3')
    m = await byTitle(s, 'S', b.board_id)
    assert.deepEqual(m.甲, { level: 'read', by: 'user', clues: 0 })
    // The user takes 乙 out: it stays on the archive rack; PRTS may not put it back, nor may reading it again.
    await s.editInbox('S', { board_id: b.board_id, mutation_id: 'out', expected_inbox_revision: await rev(), action: 'remove', source_id: 'doc_b' })
    await assert.rejects(stage([{ action: 'add', source_id: 'doc_b' }], await rev(), 'st4'), e => e.code === 'INVESTIGATION_USER_EDIT')
    await s.recordSources('S', [read('doc_b', '乙')], 'reread', 1)
    await s.flushReceipts('S')
    assert.deepEqual((await byTitle(s, 'S', b.board_id)).乙, { level: null, by: 'user', clues: 0 })
    // PRTS may take its own material out, but not the user's.
    await assert.rejects(stage([{ action: 'remove', source_id: 'doc_a' }], await rev(), 'st5'), e => e.code === 'INVESTIGATION_USER_EDIT')
  } finally { await s.close() }
})

test('material a clue uses stays in the box, marked with the clue; the level filter and counts read the box', async () => {
  const s = createInvestigationStore(memoryFacility())
  try {
    await s.recordSources('S', [read('doc_a', '甲'), read('doc_b', '乙'), found('doc_c', '丙')], 'read', 1)
    const b = await s.update('S', { new_board: { title: '调查', objective: '目标' },
      clues: [{ client_key: 'k', title: '发现', sources: [{ source_id: 'doc_a', line_start: 1, line_end: 2 }] }] }, exec('u'))
    const m = await byTitle(s, 'S', b.board_id)
    assert.deepEqual(m.甲, { level: 'related', by: 'agent', clues: 1 }, 'used by a clue: related, still in the box')
    assert.equal(m.乙.level, 'read'); assert.equal(m.丙.level, null)
    const key = await s.inspect('S', { board_id: b.board_id, section: 'inbox', level: 'related' })
    assert.deepEqual(key.items.map(i => i.source_id), ['document:v1:doc_a'])
    assert.deepEqual(key.counts, { key: 0, related: 1, read: 1, archive: 3 })
    const box = await s.read('S', { board_id: b.board_id, section: 'inbox' })
    assert.equal(box.total, 2); assert.equal(box.pending_count, 1, 'read but not yet used')
    const archive = await s.read('S', { board_id: b.board_id, section: 'inbox', level: 'archive' })
    assert.equal(archive.total, 3)
    // A user who promotes material keeps it in the box.
    const added = await s.editInbox('S', { board_id: b.board_id, mutation_id: 'add', expected_inbox_revision: box.inbox_revision, action: 'add', source_id: 'doc_c', note: '我挑的' })
    await s.editInbox('S', { board_id: b.board_id, mutation_id: 'promote', expected_inbox_revision: added.inbox_revision, action: 'promote', source_id: 'doc_c',
      title: '用户整理', detail: '丙的摘要', kind: 'question', interpretation: 'question' })
    assert.deepEqual((await byTitle(s, 'S', b.board_id)).丙, { level: 'key', by: 'user', clues: 1 })
  } finally { await s.close() }
})
