import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSharedState } from '../src/state.js'
import { createInvestigationStore } from '../src/investigation-store.js'
import { mountInvestigationTools } from '../src/investigation-tools.js'

function memoryFacility() {
  const values = new Map()
  return { async open(spec) {
    let tail = Promise.resolve()
    const table = { get: () => values.get(spec.name), put: async (_key, value) => { values.set(spec.name, structuredClone(value)) },
      update(_key, operation) {
        const promise = tail.then(async () => {
          const value = operation(values.get(spec.name)); spec.tables.portfolios.valueSchema.parse(value)
          values.set(spec.name, structuredClone(value)); return structuredClone(value)
        })
        tail = promise.catch(() => {}); return promise
      } }
    return { table: () => table, close: async () => {} }
  } }
}

function mount(service) {
  const tools = new Map(), contexts = new Map(), hooks = new Map()
  const register = map => entry => {
    assert(!map.has(entry.name), `duplicate registration: ${entry.name}`)
    map.set(entry.name, entry)
    return () => map.delete(entry.name)
  }
  const stop = mountInvestigationTools({
    tools: { register: register(tools) }, systemPrompt: { context: register(contexts) },
    on: (name, handler) => hooks.set(name, handler),
  }, service)
  return { tools, contexts, hooks, stop }
}

test('board tools are default tools: skin changes neither remove them nor block execution', async t => {
  const home = await mkdtemp(join(tmpdir(), 'prts-default-tools-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const shared = createSharedState({ configPath: join(home, 'config.json'), releasesDir: home })
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  const { tools, contexts, hooks, stop } = mount(service)
  const agent = { session: { id: 'session' } }
  hooks.get('agent/inbox/claimed')({ agent, turn: 1 })
  for (const uiSkin of ['harness', 'prts-agent', 'endfield-aic', 'rhine-lab']) {
    await shared.saveConfig({ uiSkin })
    assert.equal(tools.size, 6, `${uiSkin} keeps all board tools and cite_sources`)
  }
  assert(!contexts.has('prts-terrarchive:conversation-interface'), 'no prompt forbids boards in ordinary skins')
  await shared.saveConfig({ uiSkin: 'harness' })
  const opened = await tools.get('investigation_open').execute({ mode: 'new', title: '目标', objective: '核验', reason: '测试' }, { agent, callId: 'open' })
  assert.match(opened.board_id, /^B-/)
  stop()
  assert.equal(tools.size, 0, 'disposing the owner removes every registration')
  assert.equal(contexts.size, 0)
})

test('ordinary sessions carry no board prompt; it appears only once a board or user change exists', async t => {
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  const { contexts, hooks, stop } = mount(service)
  t.after(stop)
  const agent = { session: { id: 'session' } }
  const provider = contexts.get('prts-terrarchive:investigations')
  await service.prepare('session')
  hooks.get('tools/result')({ agent, name: 'web_search', callId: 'search' }, { value: { sources: [{ url: 'https://example.com', title: '资料' }] } })
  await service.prepare('session')
  assert.equal((await service.read('session', { section: 'sources' })).sources.length, 1, 'passive receipts are still recorded')
  assert.equal(provider.text({ scope: agent }), '', 'receipts alone do not add workflow pressure')
  await service.createUserBoard('session', { mutation_id: 'user', title: '用户板' })
  const text = provider.text({ scope: agent })
  assert.match(text, /仅当当前问题延续某块板的目标/)
  assert.match(text, /user_changes/)
  assert.doesNotMatch(text, /prts-investigation/, 'the prompt does not order the skill to be loaded')
})

test('clues cite sources by document_uid or title, preferring read copies; true ambiguity names the R numbers', async t => {
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  const read = (uid, title, version = 'v1') => ({ id: `document:${version}:${uid}`, documentUid: uid, documentId: `story:${uid}`, dataVersion: version, title,
    state: 'read', agentRead: true, lineStart: 1, lineEnd: 50, content: Array.from({ length: 50 }, (_, i) => `第${i + 1}行`).join('\n') })
  await service.recordSources('s', [read('doc_a', '怒号光明 · R8-5 · 寒冷，来自知觉 · 行动后'), read('doc_b', '急性衰竭 · 4-10 · 灯火将熄 · 行动后')], 'read-1')
  await service.recordSources('s', [{ id: 'hit', documentUid: 'doc_b', documentId: 'story:doc_b', dataVersion: 'v1', title: '急性衰竭 · 4-10 · 灯火将熄 · 行动后', state: 'found', excerpt: '命中' }], 'search-1')
  const clue = (key, source_id) => ({ client_key: key, kind: 'excerpt', title: key, summary: key, interpretation: 'observation', sources: [{ source_id, line_start: 2, line_end: 3 }] })
  const result = await service.update('s', { new_board: { title: '板', objective: '目标' }, clues: [
    clue('by-uid', 'doc_a'), clue('by-title', '急性衰竭 · 4-10 · 灯火将熄 · 行动后'), clue('by-loose-title', '怒号光明/R8-5/寒冷，来自知觉/行动后'),
  ] }, { callId: 'u', turnId: 1 })
  const board = (await service.read('s', { board_id: result.board_id })).board
  const ids = Object.fromEntries(board.clues.map(c => [c.title, c.sources[0].source_id]))
  assert.equal(ids['by-uid'], ids['by-loose-title'], 'uid and loosely written title reach the same source')
  assert.notEqual(ids['by-title'], ids['by-uid'])
  assert.match(ids['by-title'], /^S[0-9a-f]{12}$/, 'board clues cite library source ids')
  await service.recordSources('s', [read('doc_a', '怒号光明 · R8-5 · 寒冷，来自知觉 · 行动后', 'v2')], 'read-2')
  await assert.rejects(service.update('s', { board_id: result.board_id, expected_revision: result.revision, clues: [clue('ambiguous', 'doc_a')] }, { callId: 'u2', turnId: 1 }),
    error => error.code === 'INVESTIGATION_SOURCE_AMBIGUOUS' && /R\d{4}《怒号光明/.test(error.message))
})

test('update creates a board atomically with new_board, and writes may omit run_id', async t => {
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  const exec = (callId, turnId = 3) => ({ callId, turnId })
  const question = { client_key: 'q', kind: 'question', title: '疑问', summary: '待核对', interpretation: 'question', status: 'unresolved' }
  await assert.rejects(service.update('session', { new_board: { title: '失败', objective: '不应留下空板' },
    clues: [{ id: 'C999', title: '不存在' }] }, exec('bad')), error => error.code === 'INVESTIGATION_CLUE_MISSING'
    && /新调查板也未创建/.test(error.message) && error.details.board_created === false)
  assert.equal((await service.read('session')).boards.length, 0, 'a rejected batch leaves no empty board behind')
  await assert.rejects(service.update('session', { clues: [question] }, exec('none')), { code: 'INVESTIGATION_NOT_FOUND' })

  const created = await service.update('session', { new_board: { title: '大事件', objective: '整理时间线' }, clues: [question] }, exec('first'))
  assert.equal(created.board_created, true)
  assert.equal(created.revision, 1)
  assert.equal(Object.keys(created.created_ids).length, 1)
  const run = service.peek('session').runs.find(r => r.id === created.run_id)
  assert.equal(run.turnId, '3'); assert.equal(run.status, 'running')

  // A later turn continues the board with board_id + expected_revision only.
  const next = await service.update('session', { board_id: created.board_id, expected_revision: 1,
    clues: [{ ...question, client_key: 'q2', title: '第二个疑问' }] }, exec('second', 4))
  assert.equal(next.revision, 2)
  assert.notEqual(next.run_id, created.run_id)
  await assert.rejects(service.update('session', { board_id: created.board_id, expected_revision: 1, clues: [] }, exec('stale', 4)),
    { code: 'INVESTIGATION_CONFLICT' }, 'continuing an existing board still guards against stale revisions')
  const published = await service.publish('session', { board_id: created.board_id, expected_revision: 2, title: '结论', summary: '摘要',
    markdown: '正文', clue_ids: Object.values(next.created_ids) }, exec('publish', 4))
  assert.equal(published.version, 1)
  assert.match(published.message, /完整回答仍直接写在对话中/)
  assert.equal(service.peek('session').runs.filter(r => r.turnId === '4' && r.status === 'running').length, 1, 'one turn binds one running run')
})

test('cite_sources records the answer sources per turn and stages them into the board the turn works on', async t => {
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  const read = (uid, title) => ({ id: `document:v1:${uid}`, documentUid: uid, documentId: `story:${uid}`, dataVersion: 'v1', title,
    state: 'read', agentRead: true, lineStart: 1, lineEnd: 20, content: Array.from({ length: 20 }, (_, i) => `第${i + 1}行`).join('\n') })
  await service.recordSources('s', [read('doc_a', '甲'), read('doc_b', '乙')], 'read-1')
  // A plain answer: no board, only the turn's reference list.
  const plain = await service.cite('s', { sources: [{ source_id: 'doc_a', line_start: 2, line_end: 4, note: '台词出处' }] }, { callId: 'c1', turnId: 1 })
  assert.deepEqual(plain, { turn: '1', cited: 1 })
  await service.cite('s', { sources: [{ source_id: '乙' }] }, { callId: 'c2', turnId: 1 })
  await assert.rejects(service.cite('s', { sources: [{ source_id: 'doc_a', line_start: 30, line_end: 31 }] }, { callId: 'c3', turnId: 1 }),
    { code: 'INVESTIGATION_SOURCE_UNREAD' }, 'declared lines must have been read')
  let listing = await service.read('s')
  assert.deepEqual(listing.citations.map(row => [row.turn, row.sources.map(ref => [ref.source.title, ref.line_start ?? null, ref.note ?? null])]),
    [['1', [['甲', 2, '台词出处'], ['乙', null, null]]]], 'repeat calls in a turn merge into one list')
  // A turn working on a board: the same sources enter its evidence box once.
  const board = await service.update('s', { new_board: { title: '话题', objective: '目标' }, clues: [] }, { callId: 'u', turnId: 2 })
  const staged = await service.cite('s', { sources: [{ source_id: 'doc_a', note: '关键证据' }, { source_id: 'doc_b' }] }, { callId: 'c4', turnId: 2 })
  assert.equal(staged.board_id, board.board_id); assert.equal(staged.staged, 2)
  const again = await service.cite('s', { sources: [{ source_id: 'doc_a' }] }, { callId: 'c5', turnId: 2 })
  assert.equal(again.staged, 0, 'a source already in the box is not added twice')
  const inbox = (await service.read('s', { board_id: board.board_id })).board.evidenceInbox
  assert.deepEqual(inbox.map(item => [item.status, item.addedBy, item.note]), [['pending', 'agent', '关键证据'], ['pending', 'agent', '回答用到的资料']])
  listing = await service.read('s')
  assert.deepEqual(listing.citations.map(row => row.turn), ['1', '2'])
})

test('summaries listed by corpus_navigate are recorded as found sources and can be declared without lines', async t => {
  const { investigationSources } = await import('../src/investigation-tools.js')
  const value = { data_version: 'v1', entries: [{ title: '碎裂大地', chapter_number: 1, process_number: 1, summaries: [
    { title: '碎裂大地 · 剧情总结', document: { document_id: 'endfield:knowledge:summary_e1', document_uid: 'doc_summary_e1', title: '终末地 · 碎裂大地 · 剧情总结' } },
    { title: '同名梗概', read: { title: '同名梗概', mode: 'document' } },
  ] }] }
  const sources = investigationSources('corpus_navigate', value)
  assert.deepEqual(sources.map(s => [s.documentUid, s.state, s.title]), [['doc_summary_e1', 'found', '终末地 · 碎裂大地 · 剧情总结']], 'ambiguous summaries carry no document and are skipped')
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  await service.recordSources('s', sources, 'navigate-1')
  assert.deepEqual(await service.cite('s', { sources: [{ source_id: 'doc_summary_e1', note: '确认任务所属进程' }] }, { callId: 'c', turnId: 1 }), { turn: '1', cited: 1 })
  await assert.rejects(service.cite('s', { sources: [{ source_id: 'doc_summary_e1', line_start: 1, line_end: 2 }] }, { callId: 'c2', turnId: 1 }),
    { code: 'INVESTIGATION_SOURCE_UNREAD' }, 'a listed summary is not read text')
})
