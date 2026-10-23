import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { executeSearch, resourceMatches } from '../src/search.js'
import { projectSearch } from '../src/search-projection.js'
import { naturalDocumentTitle } from '../src/store.js'

function fakeStore(records, { dataVersion = 'a'.repeat(64) } = {}) {
  const documents = new Map()
  const documentOrder = []
  records.forEach((record, ordinal) => {
    const id = record.document.document_id
    documentOrder.push(id)
    documents.set(id, { packId: record.packId || 'official_game',
      document: record.document, speakers: record.speakers || [], ordinal })
  })
  const secret = Buffer.alloc(32, 7)
  return {
    dataVersion,
    documents,
    documentOrder,
    hasTrigramIndex: false,
    async ready() {},
    orderedDocumentIds(ids = null) {
      if (ids == null) return [...documentOrder]
      const selected = new Set(ids)
      return documentOrder.filter((id) => selected.has(id))
    },
    documentOrdinal(id) { return documents.get(id)?.ordinal ?? null },
    isPreferredNaturalDocument() { return true },
    async getDocument(id) {
      const record = records[documents.get(id)?.ordinal]
      return record ? { record, packId: 'official_game' } : null
    },
    async *iterateDocuments({ documentIds = null, predicate = null } = {}) {
      const ids = documentIds == null ? documentOrder : this.orderedDocumentIds(documentIds)
      for (const id of ids) {
        const record = records[documents.get(id)?.ordinal]
        if (record && (!predicate || predicate(record.document, record.speakers || []))) yield record
      }
    },
    async getOrCreateCursorSecret() { return secret },
  }
}

function story(index, text) {
  return {
    document: {
      document_id: `story-${index}`, document_type: 'story', document_kind: 'story',
      document_category: 'main', activity_name: '测试活动', story_code: `T-${index}`,
      story_name: `测试篇章 ${index}`, display_title: `测试篇章 ${index}`,
    },
    speakers: [],
    lines: [{ line_number: 1, line_type: 'narration', speaker_raw: '', text }],
  }
}

function endfieldStory(index, text) {
  return {
    document: {
      game: 'endfield', document_id: `endfield:story:dlg-test-${index}`,
      document_type: 'story', document_kind: 'story', document_category: 'endfield_original',
      resource_type: 'original_story', content_type: 'dialogue',
      collection_name: '测试任务', mission_title: '测试任务',
      story_key: `dlg-test-${index}`, display_title: `测试任务 · 对话 ${index}`,
    },
    speakers: ['管理员'],
    lines: [{ line_number: 1, line_type: 'dialogue', speaker_raw: '管理员', text }],
  }
}

function characterActivity(id, characterName, activityName, text) {
  return { document: {
    document_id: id, document_type: 'knowledge', document_kind: 'wiki',
    document_category: 'char_v3', resource_type: 'character_activity_wiki',
    wiki_role: 'character_activity', display_title: `${characterName} × ${activityName}`,
    character_name: characterName, activity_name: activityName,
    path: `char_v3/prompt_${id}.txt#activity=${encodeURIComponent(activityName)}`,
    sequence_index: 1,
  }, speakers: [], lines: [
    { line_number: 1, line_type: 'knowledge', speaker_raw: '', text: '<相关剧情总结>' },
    { line_number: 2, line_type: 'knowledge', speaker_raw: '', text },
    { line_number: 3, line_type: 'knowledge', speaker_raw: '', text: '</相关内容>' },
  ] }
}

function legacyCharacterActivities(firstText = '火山独有正文', secondText = '旅梦独有正文') {
  return { document: { document_id: 'legacy-character-activities', document_type: 'knowledge',
    document_kind: 'wiki', document_category: 'char_v3', display_title: '火山',
    character_name: '', activity_name: '', path: 'char_v3/prompt_test.txt' }, speakers: [],
    lines: ['名称:测试角色', '不属于活动的角色档案', '<所有相关的活动剧情总结>',
      '<活动名称>火山</活动名称>', '<相关内容>', '<相关剧情总结>', firstText, '</相关内容>',
      '<活动名称>火山旅梦</活动名称>', '<相关内容>', '<相关剧情总结>', secondText,
      '</相关内容>', '</所有相关的活动剧情总结>'].map((text, index) => ({
      line_number: index + 1, line_type: 'knowledge', speaker_raw: '', text })) }
}

test('重复 Wiki 字段完整查询返回同一文档的全部同名字段', async () => {
  const store = fakeStore([legacyCharacterActivities()])
  const result = await executeSearch(store, { character_names: ['测试角色'],
    wiki_sections: ['相关剧情总结'] })
  assert.equal(result.documents.length, 1)
  assert.equal(result.documents[0].section_content.completeness, 'complete')
  assert.deepEqual(result.documents[0].section_content.blocks.map((block) => block.text),
    ['火山独有正文', '旅梦独有正文'])
  assert.equal(result.page.exhausted, true)
})

test('聚合 Wiki 字段受总输出预算约束，超长单行也必须标记为部分', async () => {
  const aggregate = await executeSearch(fakeStore([legacyCharacterActivities('甲'.repeat(7000), '乙'.repeat(7000))]),
    { character_names: ['测试角色'], wiki_sections: ['相关剧情总结'] })
  assert.equal(aggregate.documents[0].section_content.completeness, 'partial')
  assert.ok(aggregate.documents[0].section_content.blocks.reduce((size, block) => size + [...block.text].length, 0) <= 12000)
  assert.ok(aggregate.truncation_reasons.includes('section_content'))

  const single = await executeSearch(fakeStore([characterActivity('long-field', '测试角色', '火山', '甲'.repeat(12001))]),
    { character_names: ['测试角色'], wiki_sections: ['相关剧情总结'] })
  assert.equal(single.documents[0].section_content.completeness, 'partial')
  assert.equal([...single.documents[0].section_content.blocks[0].text].length, 12000)
  assert.match(projectSearch(single), /字段：相关剧情总结（部分）/u)
})

test('旧角色 Wiki 按活动块精确过滤正文、字段、目录和容器字段', async () => {
  const store = fakeStore([legacyCharacterActivities()])
  const filters = { resource_types: ['character_activity_wiki'], character_names: ['测试角色'],
    activity_names: ['火山旅梦'] }
  const catalog = await executeSearch(store, filters)
  assert.equal(catalog.documents.length, 1)
  const missing = await executeSearch(store, { ...filters, activity_names: ['未知活动'] })
  assert.equal(missing.documents.length, 0)
  const section = await executeSearch(store, { ...filters, wiki_sections: ['相关剧情总结'] })
  assert.deepEqual(section.documents[0].section_content.blocks.map((block) => block.text), ['旅梦独有正文'])
  const body = await executeSearch(store, { ...filters, query: '旅梦独有正文' })
  assert.equal(body.documents.length, 1)
  assert.ok(body.documents[0].matches.flatMap((match) => match.excerpt).every((line) => line.line >= 9))
  for (const query of ['火山独有正文', '不属于活动的角色档案']) {
    const excluded = await executeSearch(store, { ...filters, query })
    assert.equal(excluded.documents.length, 0, query)
  }
  const noPrefixMatch = await executeSearch(store, { ...filters, activity_names: ['火山'], query: '旅梦独有正文' })
  assert.equal(noPrefixMatch.documents.length, 0)
  const noForeignTitle = await executeSearch(store, { ...filters, activity_names: ['火山旅梦'], query: '^火山$', match_mode: 'regex' })
  assert.equal(noForeignTitle.documents.length, 0)
  const container = await executeSearch(store, { ...filters, wiki_sections: ['所有相关的活动剧情总结'] })
  const text = container.documents[0].section_content.blocks.map((block) => block.text).join('\n')
  assert.match(text, /旅梦独有正文/u)
  assert.doesNotMatch(text, /火山独有正文/u)
})

test('旧角色活动过滤不使用相邻活动作为 context_terms 证据', async () => {
  const result = await executeSearch(fakeStore([legacyCharacterActivities()]), {
    activity_names: ['火山'], query: '火山独有正文', context_terms: ['火山旅梦'],
  })
  assert.equal(result.documents.length, 0)
})

test('新版单活动与旧版多活动 Wiki 混合检索时目录、全文和完整字段分页不漏不重', async () => {
  const records = Array.from({ length: 15 }, (_, index) => {
    const record = index % 2
      ? characterActivity(`modern-${index}`, '测试角色', '火山旅梦', `旅梦独有正文 ${index}`)
      : legacyCharacterActivities(`火山独有正文 ${index}`, `旅梦独有正文 ${index}`)
    record.document.document_id = `mixed-wiki-${index}`
    record.document.sequence_index = index + 1
    return record
  })
  const excluded = characterActivity('other-event', '测试角色', '其他活动', '旅梦独有正文不属于选中活动')
  records.splice(5, 0, excluded)
  const store = fakeStore(records)
  const base = { resource_types: ['character_activity_wiki'], character_names: ['测试角色'],
    activity_names: ['火山旅梦'] }
  const expectedTitles = records.filter((record) => record !== excluded)
    .map((record) => naturalDocumentTitle(record.document))
  for (const options of [{}, { query: '旅梦独有正文' }, { wiki_sections: ['相关剧情总结'] }]) {
    const first = await executeSearch(store, { ...base, ...options })
    assert.equal(first.documents.length, 12)
    assert.equal(first.page.exhausted, false)
    assert.ok(first.page.next_after)
    const second = await executeSearch(store, { ...base, ...options, after: first.page.next_after })
    assert.equal(second.documents.length, 3)
    assert.equal(second.page.exhausted, true)
    const documents = [...first.documents, ...second.documents]
    assert.deepEqual(documents.map((document) => document.title), expectedTitles)
    if (options.wiki_sections) {
      assert.ok(documents.every((document) => document.section_content.completeness === 'complete'))
      assert.ok(documents.every((document) => document.section_content.blocks.length === 1))
    }
    if (options.query) {
      const excerpts = documents.flatMap((document) => document.matches.flatMap((match) => match.excerpt))
      assert.ok(excerpts.some((line) => line.text.includes('旅梦独有正文')))
      assert.ok(excerpts.every((line) => !line.text.includes('火山独有正文')))
    }
  }
})

test('旧签名游标也按活动块过滤并聚合重复 Wiki 字段', async () => {
  const store = fakeStore([legacyCharacterActivities()])
  const request = { query: '', filters: { ...emptySearchFilters(),
    character_names: ['测试角色'], wiki_sections: ['相关剧情总结'] },
    match_mode: 'literal', context_terms: [] }
  const aggregate = await executeSearch(store, { cursor: legacySearchCursor(store, request) })
  assert.equal(aggregate.documents.length, 1)
  assert.deepEqual(aggregate.documents[0].section_content.blocks.map((block) => block.text),
    ['火山独有正文', '旅梦独有正文'])
  request.filters.activity_names = ['火山旅梦']
  const filtered = await executeSearch(store, { cursor: legacySearchCursor(store, request) })
  assert.deepEqual(filtered.documents[0].section_content.blocks.map((block) => block.text), ['旅梦独有正文'])
})

test('regex 模式只接受线性子集并在进入 RegExp.test 前拒绝 ReDoS', async () => {
  const store = fakeStore([story(0, `共同检索词 ${'a'.repeat(200)}!`)])
  const valid = await executeSearch(store, { query: '^共同[检索]{2}词', match_mode: 'regex' })
  assert.equal(valid.error, undefined)
  assert.equal(valid.documents.length, 1)

  for (const unsafe of ['(a|aa)+$', '^(.|..)+X$', 'a+', 'a?', 'a{1,3}', 'a|b']) {
    const started = performance.now()
    const result = await executeSearch(store, { query: unsafe, match_mode: 'regex' })
    assert.equal(result.error.code, 'REGEX_REJECTED', unsafe)
    assert.ok(performance.now() - started < 500, `unsafe pattern was not rejected promptly: ${unsafe}`)
  }
})

test('全部公开资料类型都有可读且带类型的自然标题', () => {
  const titles = [
    naturalDocumentTitle({ document_type: 'story', document_category: 'main',
      activity_name: '孤星', story_code: 'CW-ST-4', story_name: '孤星', part_label: '行动后' }),
    naturalDocumentTitle({ document_type: 'story', document_category: 'memory',
      character_name: '凯尔希', activity_name: '未尽之愿', story_name: '未尽之愿',
      source_story_id: 'memory/char_003_kalts_1', part_label: '正文' }),
    naturalDocumentTitle({ document_type: 'story', document_category: 'rogue',
      collection_id: 'rogue:month_chat', sequence_index: 7, part_label: '正文' }),
    naturalDocumentTitle({ document_type: 'character', display_title: '凯尔希 / 干员档案' }),
    naturalDocumentTitle({ document_type: 'knowledge', document_kind: 'wiki',
      display_title: '孤星', path: 'stories/lone_trail.txt' }),
    naturalDocumentTitle({ document_type: 'knowledge', document_kind: 'wiki',
      display_title: '恶兆湍流', path: 'char_v3/prompt_char_003.txt', sequence_index: 17 }),
    naturalDocumentTitle({ document_type: 'knowledge', document_kind: 'wiki',
      display_title: '空活动角色', path: 'char_v3/prompt_empty.txt', wiki_role: 'other' }),
    naturalDocumentTitle({ document_type: 'knowledge', document_kind: 'terra_journey',
      display_title: '移动城市的建造模式' }),
    naturalDocumentTitle({ document_type: 'entity', display_title: '乌萨斯' }),
    naturalDocumentTitle({ document_type: 'reference', display_title: 'terra_timeline' }),
  ]
  assert.deepEqual(titles, [
    '孤星 · CW-ST-4 · 行动后',
    '凯尔希 · 干员密录 · 未尽之愿 · 第 1 段 · 正文',
    '集成战略文本 · month_chat · 第 7 篇 · 正文',
    '凯尔希 / 干员档案', '孤星 / 活动 Wiki', '恶兆湍流 / 角色活动 Wiki · 第 17 篇',
    '空活动角色 / 审校资料',
    '移动城市的建造模式 / 大地巡旅', '乌萨斯 / 实体资料', '泰拉年表',
  ])
  assert.ok(titles.every((title) => title && title !== '正文'))
})

test('联合搜索默认同时返回两款游戏，并用同一参数按游戏、集合和内容类型过滤', async () => {
  const store = fakeStore([
    story(0, '共同检索词出现在泰拉'),
    endfieldStory(0, '共同检索词出现在塔卫二'),
  ])
  const both = await executeSearch(store, { query: '共同检索词', resource_types: ['original_story'] })
  assert.equal(both.error, undefined)
  assert.deepEqual(new Set(both.documents.map((item) => item.game)), new Set(['arknights', 'endfield']))
  assert.match(both.documents.find((item) => item.game === 'endfield').title, /^终末地 · /)
  assert.equal(both.documents.find((item) => item.game === 'endfield').matches[0].evidence_kind,
    'official_canonical')

  const scoped = await executeSearch(store, {
    query: '共同检索词', games: ['endfield'], resource_types: ['original_story'],
    content_types: ['dialogue'], collection_names: ['测试任务'],
  })
  assert.equal(scoped.error, undefined)
  assert.deepEqual(scoped.documents.map((item) => item.game), ['endfield'])
})

test('历史签名游标不能在配置收紧后续读已禁用游戏', async () => {
  const store = fakeStore([
    story(0, '共同检索词出现在泰拉'),
    endfieldStory(0, '共同检索词出现在塔卫二'),
  ])
  const filters = Object.fromEntries([
    'resource_types', 'character_names', 'story_names', 'activity_names', 'entity_names',
    'speakers', 'wiki_sections', 'games', 'content_types', 'collection_names',
  ].map((field) => [field, []]))
  filters.games = ['arknights', 'endfield']
  const body = Buffer.from(JSON.stringify({
    v: 2, tool: 'corpus_search', data_version: store.dataVersion, offset: 0,
    request: { query: '共同检索词', filters, match_mode: 'literal', context_terms: [] },
  })).toString('base64url')
  const signature = createHmac('sha256', Buffer.alloc(32, 7)).update(body).digest('base64url')
  const result = await executeSearch(store, { cursor: `${body}.${signature}` },
    { allowedGames: ['arknights'] })
  assert.equal(result.error.code, 'CURSOR_POLICY_MISMATCH')
})

test('v2 窄资料类型仍参与 character_bundle 与 reviewed_wiki 合集过滤', async () => {
  const records = [
    { document: { ...endfieldStory(0, '角色档案正文').document,
      document_id: 'endfield:character:test:profiles', document_type: 'character',
      document_category: '角色档案', document_kind: 'profiles',
      resource_type: 'character_profile', character_name: '提弗洛斯' },
      speakers: [], lines: [{ line_number: 1, speaker_raw: '', text: '角色档案正文' }] },
    { document: { ...endfieldStory(1, '审校资料正文').document,
      document_id: 'endfield:knowledge:test', document_type: 'knowledge',
      document_category: '角色 Wiki', document_kind: 'wiki',
      resource_type: 'knowledge' }, speakers: [],
      lines: [{ line_number: 1, speaker_raw: '', text: '审校资料正文' }] },
  ]
  const store = fakeStore(records)
  const bundle = await executeSearch(store, { query: '角色档案正文',
    resource_types: ['character_bundle'] })
  assert.equal(bundle.documents.length, 1)
  const reviewed = await executeSearch(store, { query: '审校资料正文',
    resource_types: ['reviewed_wiki'] })
  assert.equal(reviewed.documents.length, 1)
})

test('角色活动块与普通角色 Wiki 互斥，活动展示名执行精确过滤', async () => {
  const finalWiki = { document: {
    document_id: 'wiki-character', document_type: 'knowledge', document_kind: 'wiki',
    document_category: 'char_v3', resource_type: 'character_wiki', wiki_role: 'character',
    display_title: '测试角色', character_name: '测试角色', activity_name: '',
    path: 'char_v3/char_test.txt', sequence_index: 1,
  }, speakers: [], lines: [
    { line_number: 1, line_type: 'knowledge', speaker_raw: '', text: '角色总览唯一内容' },
  ] }
  const volcano = characterActivity('wiki-volcano', '测试角色', '火山', '火山唯一内容')
  const dream = characterActivity('wiki-volcano-dream', '测试角色', '火山旅梦', '旅梦唯一内容')
  const other = characterActivity('wiki-other-character', '其他角色', '火山', '其他角色内容')
  const store = fakeStore([finalWiki, volcano, dream, other])

  const activity = await executeSearch(store, { resource_types: ['character_activity_wiki'],
    character_names: ['测试角色'], activity_names: ['火山'] })
  assert.equal(activity.error, undefined)
  assert.deepEqual(activity.documents.map((item) => item.activity_name), ['火山'])
  assert.deepEqual(activity.documents.map((item) => item.character_name), ['测试角色'])

  const noCrossEvent = await executeSearch(store, { query: '旅梦唯一内容',
    resource_types: ['character_activity_wiki'], character_names: ['测试角色'],
    activity_names: ['火山'] })
  assert.equal(noCrossEvent.error, undefined)
  assert.deepEqual(noCrossEvent.documents, [])

  const character = await executeSearch(store, { resource_types: ['character_wiki'],
    character_names: ['测试角色'] })
  assert.equal(character.error, undefined)
  assert.deepEqual(character.documents.map((item) => item.title), ['测试角色 / 角色 Wiki'])
})

test('短查询按结构化过滤后的 pack 范围使用 unigram/bigram 倒排', async () => {
  const official = story(0, '血魔也可能出现在其他资料包')
  official.packId = 'official_game'
  const activity = characterActivity('wiki-amiya-event', '阿米娅', '恶兆湍流', '血魔大君')
  activity.packId = 'reviewed_wiki'
  const store = fakeStore([official, activity])
  const observed = []
  store.findDocumentsByNgrams = async (_grams, runtime) => {
    observed.push(runtime.packIds)
    return [activity.document.document_id]
  }
  store.findDocumentsByShortLiteral = async () => {
    assert.fail('reviewed_wiki 的 v2 bigram 倒排可用时不应扫描正文分片')
  }

  const result = await executeSearch(store, { query: '血魔',
    resource_types: ['character_activity_wiki'], character_names: ['阿米娅'],
    activity_names: ['恶兆湍流'] })
  assert.equal(result.error, undefined)
  assert.deepEqual(result.documents.map((item) => item.character_name), ['阿米娅'])
  assert.ok(observed.length >= 1)
  assert.ok(observed.every((packIds) => Array.isArray(packIds)
    && packIds.length === 1 && packIds[0] === 'reviewed_wiki'))
})

test('查询与正式档案标题完全相同时官方档案优先于正文提及', async () => {
  const ordinary = endfieldStory(0, '很多人都曾经提到世代摇篮')
  const archive = { document: {
    game: 'endfield', document_id: 'endfield:archive:generation-cradle',
    document_type: 'knowledge', document_kind: 'official_archive',
    document_category: '中枢档案', resource_type: 'archive', content_type: 'archive',
    display_title: '世代摇篮', collection_name: '中枢档案',
  }, speakers: [], lines: [{ line_number: 1, speaker_raw: '', text: '世代摇篮是正式档案。' }] }
  const result = await executeSearch(fakeStore([ordinary, archive]), { query: '世代摇篮' })
  assert.equal(result.documents[0].resource_type, 'archive')
  assert.equal(result.documents[0].title, '终末地 · 世代摇篮')
})

test('联合搜索按游戏交错候选，连续页面不会被一个游戏的高频资料占满', async () => {
  const records = [
    ...Array.from({ length: 20 }, (_, index) => story(index, `共同高频词 ${index}`)),
    ...Array.from({ length: 20 }, (_, index) => endfieldStory(index, `共同高频词 ${index}`)),
  ]
  const store = fakeStore(records)
  const first = await executeSearch(store, { query: '共同高频词' })
  assert.deepEqual(new Set(first.documents.map((item) => item.game)), new Set(['arknights', 'endfield']))
  assert.ok(first.page.next_after)

  const second = await executeSearch(store, {
    query: '共同高频词', after: first.page.next_after,
  })
  assert.deepEqual(new Set(second.documents.map((item) => item.game)), new Set(['arknights', 'endfield']))
  assert.equal(new Set([...first.documents, ...second.documents]
    .map((item) => `${item.game}\0${item.title}`)).size,
    first.documents.length + second.documents.length)
})

test('标题锚点按同一 Unicode 规则比较，全角标点不会让下一页失效', async () => {
  const records = Array.from({ length: 20 }, (_, index) => story(index, `标点翻页词 ${index}`))
  records[11].document.story_name = '走吧，走吧'
  records[11].document.display_title = '走吧，走吧'
  const store = fakeStore(records)
  const first = await executeSearch(store, { query: '标点翻页词' })
  assert.match(first.page.next_after.title, /，/u)
  const second = await executeSearch(store, {
    query: '标点翻页词', after: first.page.next_after,
  })
  assert.equal(second.error, undefined)
  assert.equal(second.documents.length, 8)
})

async function exhaust(store, request) {
  const pages = []
  let value = await executeSearch(store, request)
  for (let calls = 0; ; calls += 1) {
    assert.ok(calls < 100, 'title continuation chain did not exhaust')
    assert.equal(value.error, undefined)
    pages.push(value)
    if (value.page.exhausted) return pages
    assert.ok(value.page.next_after?.title)
    value = await executeSearch(store, { ...request, after: value.page.next_after })
  }
}

test('v4 可返回空进度页，并从下一未消费 ordinal 继续到精确穷尽', async () => {
  const records = Array.from({ length: 300 }, (_, index) =>
    story(index, index === 299 ? '最后一篇含有针尖' : '普通内容'))
  const store = fakeStore(records)
  const first = await executeSearch(store, { query: '针尖' })
  assert.deepEqual(first.documents, [])
  assert.equal(first.page.exhausted, false)
  assert.equal(first.page.total_relation, 'unknown')
  assert.equal(first.page.total_documents, undefined)
  assert.deepEqual(first.page.next_after,
    { data_version: store.dataVersion.slice(0, 12), resource_type: 'story',
      title: '测试活动 · T-255 · 测试篇章 255', position: 255 })
  assert.equal(first.page.next_cursor, undefined)

  const replay = await executeSearch(store, { query: '针尖' })
  assert.deepEqual(replay, first)

  const final = await executeSearch(store, { query: '针尖', after: first.page.next_after })
  assert.equal(final.page.exhausted, true)
  assert.equal(final.page.has_more, false)
  assert.equal(final.page.next_after, null)
  assert.equal(final.page.total_relation, 'unknown')
  assert.equal(final.page.total_documents, undefined)
  assert.deepEqual(final.documents.map((item) => item.title),
    ['测试活动 · T-299 · 测试篇章 299'])
})

test('v4 多页结果按文档稳定归并，全链不重不漏', async () => {
  const store = fakeStore(Array.from({ length: 30 }, (_, index) => story(index, `命中 ${index}`)))
  const pages = await exhaust(store, { query: '命中' })
  assert.deepEqual(pages.map((page) => page.documents.length), [12, 12, 6])
  const titles = pages.flatMap((page) => page.documents.map((document) => document.title))
  assert.equal(new Set(titles).size, 30)
  assert.equal(pages.at(-1).page.total_relation, 'unknown')
  assert.ok(pages.slice(0, -1).every((page) => page.page.exhausted === false
    && page.truncation_reasons.includes('scan_incomplete')))
})

test('v4 使用资料类型与自然标题续页，且可与所有搜索条件一起提交', async () => {
  const store = fakeStore(Array.from({ length: 20 }, (_, index) => story(index, '命中')))
  const first = await executeSearch(store, { query: '命中' })
  assert.deepEqual(first.page.next_after,
    { data_version: store.dataVersion.slice(0, 12), resource_type: 'story',
      title: '测试活动 · T-11 · 测试篇章 11', position: 11 })
  const second = await executeSearch(store, {
    query: '命中', resource_types: ['story'], activity_names: ['测试活动'],
    after: first.page.next_after,
  })
  assert.equal(second.error, undefined)
  assert.deepEqual(second.documents.map((item) => item.title),
    Array.from({ length: 8 }, (_, index) => `测试活动 · T-${index + 12} · 测试篇章 ${index + 12}`))

  const invalid = await executeSearch(store, { query: '命中', after: { title: '缺少类型' } })
  assert.equal(invalid.error.code, 'INVALID_REQUEST')
  const missing = await executeSearch(store, { query: '命中',
    after: { data_version: store.dataVersion, resource_type: 'story',
      title: '不存在的资料', position: 999 } })
  assert.equal(missing.error.code, 'PAGE_ANCHOR_NOT_FOUND')

  const malformedVersion = await executeSearch(store, { query: '命中',
    after: { ...first.page.next_after, data_version: 'not-a-sha256' } })
  assert.equal(malformedVersion.error.code, 'INVALID_REQUEST')

  const oversizedPosition = await executeSearch(store, { query: '命中',
    after: { ...first.page.next_after, position: 10_000_001 } })
  assert.equal(oversizedPosition.error.code, 'INVALID_REQUEST')

  let candidateLookupCalled = false
  const orderedDocumentIds = store.orderedDocumentIds
  store.orderedDocumentIds = (...args) => {
    candidateLookupCalled = true
    return orderedDocumentIds.call(store, ...args)
  }
  const wrongVersion = await executeSearch(store, { query: '命中',
    after: { ...first.page.next_after, data_version: '0'.repeat(64) } })
  assert.equal(wrongVersion.error.code, 'PAGE_ANCHOR_VERSION_MISMATCH')
  assert.equal(candidateLookupCalled, false, '版本不匹配必须在候选扫描前拒绝')

  const previousVersion = store.dataVersion
  store.dataVersion = 'b'.repeat(64)
  const afterHotSwitch = await executeSearch(store, { query: '命中', after: first.page.next_after })
  assert.equal(afterHotSwitch.error.code, 'PAGE_ANCHOR_VERSION_MISMATCH')
  assert.equal(afterHotSwitch.data_version, store.dataVersion)
  assert.equal(candidateLookupCalled, false, '热切换后的旧锚点不得进入候选扫描')
  assert.notEqual(previousVersion, store.dataVersion)
})

test('极端合法过滤可随标题锚点重复提交，单项超长被拒绝', async () => {
  const store = fakeStore(Array.from({ length: 40 }, (_, index) => story(index, `命中 ${index}`)))
  const request = {
    query: '命中',
    activity_names: ['测试活动',
      ...Array.from({ length: 15 }, (_, index) => `填充${index}` + '雪'.repeat(500))],
  }
  const first = await executeSearch(store, request)
  assert.equal(first.error, undefined, JSON.stringify(first.error))
  assert.ok(first.documents.length > 0, '真实活动名应保留全部候选')
  assert.ok(first.page.next_after?.title)
  const second = await executeSearch(store, { ...request, after: first.page.next_after })
  assert.equal(second.error, undefined, JSON.stringify(second.error))

  const oversized = await executeSearch(store, {
    query: '命中', activity_names: ['测试活动', '雪'.repeat(513)],
  })
  assert.equal(oversized.error.code, 'INVALID_REQUEST')
  assert.match(oversized.error.message, /单项最长 512/)
})

test('搜索参数不是对象时走 INVALID_REQUEST 而非内部错误', async () => {
  const store = fakeStore([story(0, '命中')])
  for (const bad of [undefined, 'query', 42, ['query']]) {
    const result = await executeSearch(store, bad)
    assert.equal(result.error.code, 'INVALID_REQUEST', `args=${JSON.stringify(bad)}`)
  }
  assert.equal((await executeSearch(store, { cursor: 'x'.repeat(65_537) })).error.code, 'INVALID_REQUEST')
  assert.equal((await executeSearch(store, { query: '命中', context_terms: ['x'.repeat(513)] })).error.code,
    'INVALID_REQUEST')
})

function legacySearchCursor(store, request, offset = 0) {
  const body = Buffer.from(JSON.stringify({
    v: 2, tool: 'corpus_search', data_version: store.dataVersion, offset, request,
  })).toString('base64url')
  const signature = createHmac('sha256', Buffer.alloc(32, 7)).update(body).digest('base64url')
  return `${body}.${signature}`
}

function emptySearchFilters() {
  return Object.fromEntries([
    'resource_types', 'character_names', 'story_names', 'activity_names', 'entity_names',
    'speakers', 'wiki_sections', 'games', 'content_types', 'collection_names',
  ].map((field) => [field, []]))
}

test('旧排序游标的多页结果保持排序与完整性，不将排名偏移误作扫描锚点', async () => {
  const records = Array.from({ length: 40 }, (_, index) => {
    const record = story(index, '兼容查询原文')
    record.document.collection_id = `collection-${40 - index}`
    return record
  })
  const store = fakeStore(records)
  const request = { query: '兼容查询原文', filters: emptySearchFilters(),
    match_mode: 'literal', context_terms: [] }
  let cursor = legacySearchCursor(store, request)
  const titles = []
  while (cursor) {
    const value = await executeSearch(store, { cursor })
    assert.equal(value.error, undefined)
    assert.equal(value.page.next_after, null)
    titles.push(...value.documents.map(document => document.title))
    if (value.page.has_more) assert.match(projectSearch(value), /仅提交 cursor/u)
    cursor = value.page.next_cursor
    assert.ok(titles.length <= records.length)
  }
  assert.equal(new Set(titles).size, records.length)
  assert.deepEqual(titles, [...records].reverse().map(record => naturalDocumentTitle(record.document)))
})

test('短字面量预筛、标题续页和分页锚点共享同一请求 deadline 与 AbortSignal', async () => {
  const records = Array.from({ length: 20 }, (_, index) => story(index, `雪 ${index}`))
  const store = fakeStore(records)
  store.hasTrigramIndex = true
  store.packs = new Map([['official_game', {}]])
  const observed = []
  store.findDocumentsByShortLiteral = async (_query, runtime) => {
    observed.push(runtime)
    return [...store.documentOrder]
  }
  const controller = new AbortController()

  const first = await executeSearch(store, { query: '雪' }, { signal: controller.signal })
  assert.equal(first.error, undefined)
  assert.ok(first.page.next_after)
  assert.ok(observed.length >= 2, '扫描与 next_after 投影都应经过候选预筛')
  assert.ok(observed.every((item) => item.signal === controller.signal))
  assert.equal(new Set(observed.map((item) => item.deadline)).size, 1,
    '一次搜索的扫描与 next_after 投影必须共用绝对 deadline')

  observed.length = 0
  const second = await executeSearch(store, { query: '雪', after: first.page.next_after },
    { signal: controller.signal })
  assert.equal(second.error, undefined)
  assert.ok(observed.length >= 2, '分页锚点校验与本页扫描都应经过候选预筛')
  assert.ok(observed.every((item) => item.signal === controller.signal))
  assert.equal(new Set(observed.map((item) => item.deadline)).size, 1,
    '分页锚点校验不得重置本次请求的 deadline')

  observed.length = 0
  const legacyRequest = { query: '雪', filters: emptySearchFilters(),
    match_mode: 'literal', context_terms: [] }
  const legacy = await executeSearch(store, { cursor: legacySearchCursor(store, legacyRequest, 12) },
    { signal: controller.signal })
  assert.equal(legacy.error, undefined)
  assert.ok(observed.length >= 1, 'legacy 扫描应经过候选预筛')
  assert.ok(observed.every((item) => item.signal === controller.signal))
  assert.equal(new Set(observed.map((item) => item.deadline)).size, 1,
    'legacy 路径不得在内部重新获得 15 秒预算')
})

test('候选预筛等待期间取消会成为公开 CANCELLED，而非继续后台占用请求', async () => {
  const store = fakeStore([story(0, '雪')])
  store.hasTrigramIndex = true
  store.packs = new Map([['official_game', {}]])
  let observedRuntime = null
  store.findDocumentsByShortLiteral = (_query, runtime) => {
    observedRuntime = runtime
    return new Promise((_resolve, reject) => {
      runtime.signal.addEventListener('abort', () => reject(Object.assign(
        new Error('短字面量候选扫描已取消'), { code: 'CANCELLED' },
      )), { once: true })
    })
  }
  const controller = new AbortController()
  const pending = executeSearch(store, { query: '雪' }, { signal: controller.signal })
  await new Promise((resolve) => { setImmediate(resolve) })
  assert.equal(observedRuntime?.signal, controller.signal)
  assert.ok(Number.isFinite(observedRuntime?.deadline))
  controller.abort()
  const result = await pending
  assert.equal(result.error.code, 'CANCELLED')
})


test('same data_version scope changes reject public anchors, including after a store restart', async () => {
  const records = Array.from({ length: 30 }, (_, index) => story(index, 'scope pagination'))
  const scoped = (packIds) => Object.assign(fakeStore(records), {
    scopeFingerprint: createHash('sha256').update(JSON.stringify(packIds)).digest('hex'),
    installationId: 'installation-1', packs: new Map(packIds.map((id) => [id, {}])),
  })
  const original = scoped(['official_game'])
  const first = await executeSearch(original, { query: 'scope pagination' })
  assert.equal(first.error, undefined)
  assert.equal(first.page.next_after.position, 2 * 2 ** 32 + 11)
  assert.deepEqual(Object.keys(first.page.next_after).sort(),
    ['data_version', 'position', 'resource_type', 'title'])
  const resumed = await executeSearch(scoped(['official_game']), {
    query: 'scope pagination', after: first.page.next_after,
  })
  assert.equal(resumed.error, undefined)
  assert.equal(resumed.documents[0].title, naturalDocumentTitle(records[12].document))
  // Keep the exact same candidate at this ordinal: title/type checks alone
  // would accept this anchor even though its installation scope changed.
  const changed = scoped(['official_game', 'endfield_official_game'])
  const rejected = await executeSearch(changed, {
    query: 'scope pagination', after: first.page.next_after,
  })
  assert.equal(rejected.error.code, 'PAGE_ANCHOR_MISMATCH')
  assert.equal(changed.dataVersion, original.dataVersion)
  const unbound = await executeSearch(original, {
    query: 'scope pagination', after: { ...first.page.next_after, position: 11 },
  })
  assert.equal(unbound.error.code, 'PAGE_ANCHOR_MISMATCH')
})

test('signed legacy continuations bind full scopeFingerprint at unchanged data_version', async () => {
  const store = fakeStore(Array.from({ length: 30 }, (_, index) => story(index, 'signed scope')))
  store.scopeFingerprint = 'scope-one'
  store.packs = new Map([['official_game', {}]])
  const request = { query: 'signed scope', filters: emptySearchFilters(),
    match_mode: 'literal', context_terms: [] }
  const signV2 = (scope) => {
    const body = Buffer.from(JSON.stringify({ v: 2, tool: 'corpus_search',
      data_version: store.dataVersion, scope_fingerprint: scope, offset: 0, request,
    })).toString('base64url')
    return `${body}.${createHmac('sha256', Buffer.alloc(32, 7)).update(body).digest('base64url')}`
  }
  assert.equal((await executeSearch(store, { cursor: legacySearchCursor(store, request) }))
    .error.code, 'CURSOR_VERSION_MISMATCH')
  const first = await executeSearch(store, { cursor: signV2(store.scopeFingerprint) })
  assert.equal(first.error, undefined)
  assert.match(first.page.next_cursor, /^s3\./u)
  const second = await executeSearch(store, { cursor: first.page.next_cursor })
  assert.equal(second.error, undefined)
  store.scopeFingerprint = 'scope-two'
  assert.equal((await executeSearch(store, { cursor: first.page.next_cursor }))
    .error.code, 'CURSOR_VERSION_MISMATCH')
  assert.equal((await executeSearch(store, { cursor: signV2('scope-one') }))
    .error.code, 'CURSOR_VERSION_MISMATCH')
  // Historical s4 payloads have no scope slot and cannot prove their origin.
  const version = createHash('sha256').update(store.dataVersion).digest()
    .subarray(0, 12).toString('base64url')
  const encoded = deflateRawSync(Buffer.from(JSON.stringify([
    4, version, 2, 'historical-policy', 12, 12, ['signed scope', 0, 0, 0],
  ]))).toString('base64url')
  const body = `s4.${encoded}`
  const signature = createHmac('sha256', Buffer.alloc(32, 7)).update(body).digest()
    .subarray(0, 16).toString('base64url')
  assert.equal((await executeSearch(store, { cursor: `${body}.${signature}` }))
    .error.code, 'CURSOR_VERSION_MISMATCH')
})

test('activity_archive：档案正文独立成类，story 默认仍能命中', () => {
  const doc = (kind, category = 'activity', type = 'story') => ({
    document_type: type, document_kind: kind, document_category: category,
  })
  const archive = doc('archive_text')
  const story = doc('story')
  const memory = doc('story', 'memory')

  // 默认 story 收剧情 + 档案；original_story 只收纯剧本
  assert.equal(resourceMatches(archive, ['story']), true)
  assert.equal(resourceMatches(story, ['story']), true)
  assert.equal(resourceMatches(archive, ['original_story']), false)
  assert.equal(resourceMatches(story, ['original_story']), true)

  // 单独类型只命中档案正文，且不把密录算进来
  assert.equal(resourceMatches(archive, ['activity_archive']), true)
  assert.equal(resourceMatches(story, ['activity_archive']), false)
  assert.equal(resourceMatches(memory, ['activity_archive']), false)

  // 显式双选时按并集处理
  assert.equal(resourceMatches(memory, ['activity_archive', 'character_story']), true)
})
