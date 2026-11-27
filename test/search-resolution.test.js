import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executeSearch, warmNearMissIndex } from '../src/search.js'
import { nearMissIndex } from '../src/near-miss-index.js'
import { prepareEntityRecognition } from '../src/entity-recognizer.js'
import { CorpusStore } from '../src/store.js'
import { projectSearch } from '../src/search-projection.js'

const groups = [{ canonical: '阿米娅', aliases: ['阿米娅', '小兔子'], games: ['arknights'] }]

function story(index, text = '阿米娅在罗德岛。') {
  return { document: { document_id: `story-${index}`, document_type: 'story',
    document_kind: 'story', document_category: 'main', story_code: `T-${index}`,
    story_name: `测试篇章 ${index}`, display_title: `测试篇章 ${index}` },
  speakers: [], lines: [{ line_number: 1, line_type: 'narration', speaker_raw: '', text }] }
}

// 只替代资料包 I/O，保留真实 Store 的 reset、版本/范围与检索算法。
function storeFor(records = [], aliases = groups) {
  const store = new CorpusStore({ releasesDir: '/unused-search-resolution-test' })
  store.dataVersion = 'a'.repeat(64)
  store._loaded = true
  store._aliasGroups = aliases
  store.ready = async () => {}
  store.getDocumentByPath = async () => null
  for (const [ordinal, record] of records.entries()) {
    const id = record.document.document_id
    store.documents.set(id, { packId: 'official_game', document: record.document,
      speakers: [], ordinal })
    store.documentOrder.push(id)
  }
  store.getDocument = async (id) => {
    const record = records[store.documents.get(id)?.ordinal]
    return record ? { record, packId: 'official_game' } : null
  }
  store.iterateDocuments = async function* ({ documentIds = null, predicate = null } = {}) {
    for (const id of this.orderedDocumentIds(documentIds)) {
      const record = records[this.documents.get(id)?.ordinal]
      if (record && (!predicate || predicate(record.document, []))) yield record
    }
  }
  store.getOrCreateCursorSecret = async () => Buffer.alloc(32, 7)
  return store
}

function assertSuccess(value) {
  assert.equal(value.error, undefined, JSON.stringify(value.error))
  assert.ok(Array.isArray(value.documents))
}

async function allPages(store, args) {
  const titles = []
  const cursors = new Set()
  const pages = []
  for (let count = 0; count < 10; count += 1) {
    const page = await executeSearch(store, args)
    assertSuccess(page)
    pages.push(page)
    titles.push(...page.documents.map((doc) => doc.title))
    if (page.page.exhausted) return { pages, titles }
    const cursor = page.page.next_cursor
    assert.equal(page.page.next_after, null, '改写请求的参数必须封存在游标里')
    assert.ok(cursor && !cursors.has(cursor), '续页必须推进而非回到第一页')
    cursors.add(cursor)
    assert.match(projectSearch(page, { args }), /继续时仅提交 cursor/u)
    args = { cursor }
  }
  assert.fail('分页链没有终止')
}

test('实体重搜的完整分页链不重不漏，续页绑定有效 query 与改写说明', async () => {
  const store = storeFor(Array.from({ length: 30 }, (_, i) => story(i)))
  await prepareEntityRecognition(store)
  const { pages, titles } = await allPages(store, { query: '阿米娅X是谁' })
  assert.equal(titles.length, 30)
  assert.equal(new Set(titles).size, 30)
  assert.ok(pages.length > 1)
  for (const page of pages) {
    assert.equal(page.entity_resolution.query.input, '阿米娅X是谁')
    assert.equal(page.entity_resolution.query.canonical, '阿米娅')
  }
  assert.equal(pages.at(-1).page.total_documents, 30)
})

test('改写 entity_names 后续页不依赖识别器重新预热', async () => {
  const records = Array.from({ length: 30 }, (_, i) => story(i))
  const store = storeFor(records)
  await prepareEntityRecognition(store)
  const first = await executeSearch(store, { entity_names: ['阿米娅X'] })
  assertSuccess(first)
  assert.ok(first.page.next_cursor)
  // 相同版本与安装范围下重开 Store，签名游标仍可直接恢复规范过滤条件。
  const reopened = storeFor(records)
  const second = await executeSearch(reopened, { cursor: first.page.next_cursor })
  assertSuccess(second)
  assert.ok(second.documents.length)
  const seen = new Set(first.documents.map((doc) => doc.title))
  assert.ok(second.documents.every((doc) => !seen.has(doc.title)))
  assert.equal(second.entity_resolution.entity_names[0].canonical, '阿米娅')
})

test('改写查询的游标仍校验签名、游戏权限、版本与安装范围', async () => {
  const store = storeFor(Array.from({ length: 30 }, (_, i) => story(i)))
  store.scopeFingerprint = 'initial-scope'
  await prepareEntityRecognition(store)
  const first = await executeSearch(store, { query: '阿米娅X是谁', games: ['arknights'] })
  assertSuccess(first)
  const cursor = first.page.next_cursor
  assert.ok(cursor)
  assert.equal((await executeSearch(store, { cursor }, { allowedGames: ['endfield'] }))
    .error.code, 'CURSOR_POLICY_MISMATCH')
  assert.equal((await executeSearch(store, { cursor: `${cursor}x` })).error.code, 'CURSOR_INVALID')
  store.dataVersion = 'b'.repeat(64)
  assert.equal((await executeSearch(store, { cursor })).error.code, 'CURSOR_VERSION_MISMATCH')
  store.dataVersion = 'a'.repeat(64)
  store.scopeFingerprint = 'changed-scope'
  assert.equal((await executeSearch(store, { cursor })).error.code, 'CURSOR_VERSION_MISMATCH')
})

test('冷启动返回的标题续页不因后台完成预热而改写 entity_names', async () => {
  const store = storeFor(Array.from({ length: 270 }, (_, i) => story(i)))
  const args = { entity_names: ['阿米娅X'] }
  const first = await executeSearch(store, args)
  assertSuccess(first)
  assert.equal(first.documents.length, 0)
  assert.ok(first.page.next_after)
  await prepareEntityRecognition(store)
  const second = await executeSearch(store, { ...args, after: first.page.next_after })
  assertSuccess(second)
  assert.equal(second.documents.length, 0)
  assert.equal(second.entity_resolution, undefined)
  assert.equal(second.page.exhausted, true)
})

test('空进度页不触发实体重搜，续页能找到第 270 篇的原串', async () => {
  const records = Array.from({ length: 270 }, (_, i) => story(i,
    i === 269 ? '阿米娅不存在' : '阿米娅在罗德岛。'))
  const store = storeFor(records)
  await prepareEntityRecognition(store)
  const args = { query: '阿米娅不存在' }
  const first = await executeSearch(store, args)
  assertSuccess(first)
  assert.equal(first.documents.length, 0)
  assert.equal(first.page.exhausted, false)
  assert.equal(first.entity_resolution, undefined)
  const second = await executeSearch(store, { ...args, after: first.page.next_after })
  assertSuccess(second)
  assert.equal(second.documents.length, 1)
  assert.match(second.documents[0].title, /269/u)
  assert.equal(second.entity_resolution, undefined)
})

test('原查询已有命中时，末尾空页也不从头实体重搜', async () => {
  const store = storeFor(Array.from({ length: 270 }, (_, i) => story(i,
    i < 12 ? '阿米娅原句' : '阿米娅在罗德岛。')))
  await prepareEntityRecognition(store)
  const args = { query: '阿米娅原句' }
  let value = await executeSearch(store, args)
  assertSuccess(value)
  assert.equal(value.documents.length, 12)
  for (let count = 0; !value.page.exhausted && count < 4; count += 1) {
    value = await executeSearch(store, { ...args, after: value.page.next_after })
    assertSuccess(value)
    assert.equal(value.documents.length, 0)
    assert.equal(value.entity_resolution, undefined)
  }
  assert.equal(value.page.exhausted, true)
})

test('正则查询保留锚点，完整零命中也不改写为实体字面', async () => {
  const store = storeFor([story(0)])
  await prepareEntityRecognition(store)
  const value = await executeSearch(store, { query: '^阿米娅不存在$', match_mode: 'regex' })
  assertSuccess(value)
  assert.equal(value.documents.length, 0)
  assert.equal(value.page.exhausted, true)
  assert.equal(value.entity_resolution, undefined)
})

test('普通搜索仍返回自然标题续页锚点', async () => {
  const store = storeFor(Array.from({ length: 30 }, (_, i) => story(i)))
  await prepareEntityRecognition(store)
  const value = await executeSearch(store, { query: '阿米娅' })
  assertSuccess(value)
  assert.ok(value.page.next_after)
  assert.equal(value.page.next_cursor, undefined)
})

test('零命中建议不推荐输入自身，写法接近时给出可复制的规范名', async () => {
  const store = storeFor([])
  await warmNearMissIndex(store)
  for (const query of ['阿米娅', '小兔子']) {
    const value = await executeSearch(store, { query })
    assertSuccess(value)
    assert.equal(value.suggestions, undefined)
  }
  const args = { query: '阿米', resource_types: ['story'] }
  const value = await executeSearch(store, args)
  assertSuccess(value)
  assert.equal(value.suggestions[0].canonical, '阿米娅')
  assert.match(projectSearch(value, { args }), /entity_names: \["阿米娅"\]/u)
})

test('建议与识别索引在 reset / 切版 / 同版本安装范围变化时重建', async () => {
  const store = storeFor([])
  const first = await warmNearMissIndex(store)
  assert.equal(first.get('阿米娅').canonical, '阿米娅')
  // 真实 reset 清空别名组，但旧派生索引不得继续可见。
  store.reset()
  assert.equal(nearMissIndex(store), null)
  store.dataVersion = 'b'.repeat(64)
  store._loaded = true
  store._aliasGroups = [{ canonical: '新实体', aliases: ['新实体'], games: ['endfield'] }]
  const second = await warmNearMissIndex(store)
  assert.equal(second.has('阿米娅'), false)
  assert.equal(second.has('新实体'), true)
  store.scopeFingerprint = 'another-scope'
  assert.equal(nearMissIndex(store), null)
  store._aliasGroups = [{ canonical: '安装范围实体', aliases: ['安装范围实体'], games: ['endfield'] }]
  const third = await warmNearMissIndex(store)
  assert.equal(third.has('新实体'), false)
  assert.equal(third.has('安装范围实体'), true)
})

test('切版期间旧预热任务完成不能覆盖新索引或新任务', async () => {
  const store = storeFor([])
  const pending = Promise.withResolvers()
  store.ready = () => pending.promise
  const oldTask = warmNearMissIndex(store)
  store.reset()
  store.dataVersion = 'b'.repeat(64)
  store._loaded = true
  store._aliasGroups = [{ canonical: '新实体', aliases: ['新实体'], games: ['endfield'] }]
  store.ready = async () => {}
  const index = await warmNearMissIndex(store)
  pending.resolve()
  await oldTask
  assert.equal(nearMissIndex(store), index)
  assert.equal(index.has('阿米娅'), false)
  assert.equal(index.has('新实体'), true)
})

test('预热失败有诊断且可重试，同一代次只警告一次', async (t) => {
  const store = storeFor([])
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args))
  store.ready = async () => { throw new Error('fixture preparation failure') }
  assert.equal(await warmNearMissIndex(store), null)
  assert.equal(await warmNearMissIndex(store), null)
  assert.equal(warnings.length, 1)
  store.ready = async () => {}
  assert.ok((await warmNearMissIndex(store)).has('阿米娅'))
})

test('character_names 的旧称经别名表收敛到归属角色展示名', async () => {
  const wiki = (index, name) => ({ document: { document_id: `wiki-${index}`, document_type: 'knowledge',
    document_kind: 'wiki', document_category: '角色', resource_type: 'character_wiki', game: 'endfield',
    character_name: name, display_title: `终末地 · ${name} · 简要介绍` },
  speakers: [], lines: [{ line_number: 1, line_type: 'knowledge', speaker_raw: '', text: `${name}的简介。` }] })
  const store = storeFor([wiki(1, '明河'), wiki(2, '小刻')],
    [{ canonical: '明河', aliases: ['明河', '夜明河'], games: ['endfield'] }])
  await prepareEntityRecognition(store)
  const value = await executeSearch(store, { character_names: ['夜明河'] })
  assertSuccess(value)
  assert.deepEqual(value.documents.map((doc) => doc.title), ['终末地 · 明河 · 简要介绍'])
  assert.equal(value.entity_resolution.character_names[0].input, '夜明河')
  assert.equal(value.entity_resolution.character_names[0].canonical, '明河')
  assert.match(projectSearch(value, { args: { character_names: ['夜明河'] } }), /补充规范名「明河」/u)
})

test('character_names 不被其他游戏的同名昵称改写', async () => {
  const doc = (index, name, game) => ({ document: { document_id: `wiki-${index}`, document_type: 'knowledge',
    document_kind: 'wiki', document_category: '角色', resource_type: 'character_wiki', game,
    character_name: name, display_title: `${name} · 简要介绍` },
  speakers: [], lines: [{ line_number: 1, line_type: 'knowledge', speaker_raw: '', text: `${name}。` }] })
  const store = storeFor([doc(1, '小刻', 'endfield'), doc(2, '刻俄柏', 'arknights')],
    [{ canonical: '刻俄柏', aliases: ['刻俄柏', '小刻'], games: ['arknights'] }])
  await prepareEntityRecognition(store)
  const endfield = await executeSearch(store, { games: ['endfield'], character_names: ['小刻'] })
  assertSuccess(endfield)
  assert.deepEqual(endfield.documents.map((d) => d.title), ['终末地 · 小刻 · 简要介绍'])
  assert.equal(endfield.entity_resolution, undefined)
  const both = await executeSearch(store, { character_names: ['小刻'] })
  assertSuccess(both)
  assert.ok(both.documents.some((d) => d.title === '终末地 · 小刻 · 简要介绍'), '原名必须保留')
})
