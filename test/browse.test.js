import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowseError, browseNode, browseTree, locateDocument } from '../src/browse.js'
import { createSharedState } from '../src/state.js'
import { buildApi } from '../src/ui.js'

const story = (id, fields) => ({ document_id: `story:${id}`, source_story_id: id, document_type: 'story', document_kind: 'story', line_count: 10, ...fields })
const efFragment = (collection, name, source, content, scene, kindLabel) => ({
  document_id: `endfield:story:${source}`, source_story_id: source, game: 'endfield', document_type: 'story', document_kind: 'story',
  collection_type: 'mission', collection_id: collection, collection_name: name, content_type: content, kind_label: kindLabel,
  display_title: `${name} · ${kindLabel} ${scene}`, extensions: { endfield: { scene } }, line_count: 3,
})
const DOCUMENTS = [
  // Main chapter 1 is listed before chapter 0 to prove chapters sort by number.
  story('obt/main/level_main_01-01_beg', { collection_id: 'event:main_1', document_category: 'main', story_code: '1-1', story_name: '训练', part_type: 'before', part_label: '行动前', sequence_index: 1 }),
  story('obt/main/level_main_00-01_beg', { collection_id: 'event:main_0', document_category: 'main', story_code: '0-1', story_name: '坍塌', part_type: 'before', part_label: '行动前', sequence_index: 1 }),
  story('obt/main/level_main_00-01_end', { collection_id: 'event:main_0', document_category: 'main', story_code: '0-1', story_name: '坍塌', part_type: 'after', part_label: '行动后', sequence_index: 2 }),
  story('obt/main/level_main_01_chapter_recap', { collection_id: 'main:1', document_category: 'main', part_type: 'body', part_label: '正文', sequence_index: 1 }),
  story('[uc]info/obt/main/level_main_00-01_end', { collection_id: 'main:00', document_category: 'main', document_kind: 'synopsis', part_label: '行动后', line_count: 2 }),
  // Two SideStories whose release order is the reverse of their id order.
  story('activities/act12side/level_01_beg', { collection_id: 'event:act12side', document_category: 'activity', activity_id: 'act12side', activity_name: '多索雷斯假日', story_code: 'DH-1', story_name: '意外入选', part_type: 'before', part_label: '行动前', sequence_index: 1 }),
  story('activities/a001/level_a001_01_beg', { collection_id: 'event:1stact', document_category: 'activity', activity_id: 'a001', activity_name: '骑兵与猎人', story_code: 'GT-1', story_name: '日正当中', part_type: 'before', part_label: '行动前', sequence_index: 1 }),
  story('activities/act12side/guide/a', { collection_id: 'event:act12side', document_category: 'activity', activity_id: 'act12side', activity_name: '多索雷斯假日', story_name: '活动教程', part_type: 'body', part_label: '正文', sequence_index: 5 }),
  story('activities/act12side/guide/b', { collection_id: 'event:act12side', document_category: 'activity', activity_id: 'act12side', activity_name: '多索雷斯假日', story_name: '活动教程', part_type: 'body', part_label: '正文', sequence_index: 6 }),
  { document_id: 'character:char_002_amiya:archives', document_type: 'character', document_kind: 'character_material', document_category: '干员档案', char_id: 'char_002_amiya', character_name: '阿米娅', sequence_index: 3, line_count: 100 },
  { document_id: 'character:char_002_amiya:voices', document_type: 'character', document_kind: 'character_material', document_category: '干员语音', char_id: 'char_002_amiya', character_name: '阿米娅', sequence_index: 5, line_count: 80 },
  efFragment('e1m1', '基地解围', 'dlg_e1m1_2', 'dialogue', 2, '对话'),
  efFragment('e1m1', '基地解围', 'misc_dlg_e1m1_1d2', 'dialogue', 1, '对话'),
  efFragment('e1m1', '基地解围', 'dlg_e1m1_1', 'dialogue', 1, '对话'),
  efFragment('e1m1', '基地解围', 'cutscene_e1m1_1', 'cutscene', 1, '过场'),
  efFragment('sm1l1m1', '无色印记·发现', 'dlg_sm1l1m1_1', 'dialogue', 1, '对话'),
]
const RESOURCES = {
  storyReview: { entries: {
    main_0: { name: '黑暗时代·上', type: 'main' }, main_1: { name: '黑暗时代·下', type: 'main' },
    '1stact': { name: '骑兵与猎人', type: 'side', start: 1559181600 }, act12side: { name: '多索雷斯假日', type: 'side', start: 1627963200 },
  } },
  mainline: { chapters: [{ id: 'chapter1-process1', order: 1, chapter_title: '帷幕下的天空', title: '碎裂大地', missions: [{ id: 'e1m1', name: '基地解围', order: 1 }] }], mission_metadata: [] },
}
const makeStore = (dataVersion = 'v1', documents = DOCUMENTS) => ({ dataVersion, documents: new Map(documents.map(document => [document.document_id, { document }])) })
const options = { resources: RESOURCES }
const titles = result => result.items.map(item => item.title)

test('the directory places every document once, with chapters, releases and missions in story order', () => {
  const store = makeStore()
  const tree = browseTree(store, RESOURCES)
  const synopsis = 'story:[uc]info/obt/main/level_main_00-01_end'
  assert.equal(tree.leaves.size + tree.aliases.size, DOCUMENTS.length, 'introductions are attached, everything else is a leaf')
  assert.deepEqual(titles(browseNode(store, {}, options)), ['明日方舟', '明日方舟：终末地'])
  assert.deepEqual(titles(browseNode(store, { node: 'ak/main' }, options)), ['黑暗时代·上', '黑暗时代·下'])
  assert.deepEqual(titles(browseNode(store, { node: 'ak/main/main_1' }, options)), ['章节回顾', '1-1 训练'], 'the recap joins its chapter first')
  assert.deepEqual(titles(browseNode(store, { node: 'ak/side' }, options)), ['骑兵与猎人', '多索雷斯假日'], 'SideStories follow release time')
  const stage = browseNode(store, { node: 'ak/main/main_0/0-1' }, options)
  assert.deepEqual(titles(stage), ['行动前', '行动后'])
  assert.equal(stage.items[1].synopsis_document_id, synopsis)
  assert.equal(stage.items[1].synopsis_lines, 2)
  assert.deepEqual(titles(browseNode(store, { node: 'ak/side/act12side/~E6~B4~BB~E5~8A~A8~E6~95~99~E7~A8~8B' }, options)), ['正文 · a', '正文 · b'], 'repeated titles gain their source name')
  assert.deepEqual(titles(browseNode(store, { node: 'ak/operators/char_002_amiya' }, options)), ['干员档案', '干员语音'])
  const mission = browseNode(store, { node: 'ef/main/chapter1-process1/e1m1' }, options)
  assert.deepEqual(titles(mission), ['对话 1', '对话 1d2', '对话 2', '过场 1'], 'scene variants follow their base scene within a content type')
  assert.equal(mission.node.order, 'inferred')
  assert.deepEqual(titles(browseNode(store, { node: 'ef/missions' }, options)), ['支线任务'])
})

test('reading order runs across stages and chapters; introductions locate to their story', () => {
  const store = makeStore()
  const after = locateDocument(store, 'story:obt/main/level_main_00-01_end', options)
  assert.deepEqual(after.path.map(step => step.title), ['明日方舟', '主线', '黑暗时代·上', '0-1 坍塌'])
  assert.equal(after.previous.document_id, 'story:obt/main/level_main_00-01_beg')
  assert.equal(after.next.document_id, 'story:obt/main/level_main_01_chapter_recap', 'the next chapter starts with its recap')
  assert.deepEqual(after.sequence, { id: 'ak/main', title: '主线', index: 1, total: 4 })
  assert.equal(locateDocument(store, 'story:[uc]info/obt/main/level_main_00-01_end', options).document.document_id, after.document.document_id)
  const operator = locateDocument(store, 'character:char_002_amiya:voices', options)
  assert.equal(operator.previous.document_id, 'character:char_002_amiya:archives', 'non-story lists step within their group')
  assert.equal(operator.next, null)
})

test('filtering, paging, disabled games and missing nodes', () => {
  const store = makeStore()
  const filtered = browseNode(store, { node: 'ak/side', filter: '多索' }, options)
  assert.deepEqual(titles(filtered), ['多索雷斯假日'])
  const page = browseNode(store, { node: 'ak/main/main_0/0-1', limit: 1 }, options)
  assert.equal(page.items.length, 1); assert.equal(page.next_offset, 1); assert.equal(page.total, 2)
  assert.equal(browseNode(store, { node: 'ak/main/main_0/0-1', offset: 1, limit: 1 }, options).next_offset, null)
  const arknightsOnly = { ...options, allowedGames: ['arknights'] }
  assert.deepEqual(titles(browseNode(store, {}, arknightsOnly)), ['明日方舟'])
  assert.throws(() => browseNode(store, { node: 'ef/main' }, arknightsOnly), error => error instanceof BrowseError && error.code === 'GAME_DISABLED')
  assert.throws(() => locateDocument(store, 'endfield:story:dlg_e1m1_1', arknightsOnly), { code: 'GAME_DISABLED' })
  assert.throws(() => browseNode(store, { node: 'ak/nothing' }, options), { code: 'NODE_NOT_FOUND' })
  assert.throws(() => locateDocument(store, 'story:missing', options), { code: 'DOCUMENT_NOT_FOUND' })
})

test('the cached tree follows the installed release', () => {
  const store = makeStore()
  const first = browseTree(store, RESOURCES)
  assert.equal(browseTree(store, RESOURCES), first)
  store.dataVersion = 'v2'
  store.documents.delete('character:char_002_amiya:voices')
  const second = browseTree(store, RESOURCES)
  assert.notEqual(second, first)
  assert.equal(browseNode(store, { node: 'ak/operators/char_002_amiya' }, options).total, 1)
})

test('browse and locate routes respect enabled games and release versions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prts-browse-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const shared = createSharedState({ configPath: join(dir, 'config.json'), releasesDir: dir })
  await shared.loadConfig()
  // The routes use the shipped resources; this store only holds documents those resources do not need.
  shared.store = { ...makeStore(), ready: async () => {} }
  const api = buildApi(shared)
  const root = await api.call('POST', '/api/prts-corpus/archive/browse', {})
  assert.equal(root.status, 200)
  assert.deepEqual(titles(root.json), ['明日方舟', '明日方舟：终末地'])
  const located = await api.call('POST', '/api/prts-corpus/archive/locate', { document_id: 'character:char_002_amiya:archives' })
  assert.equal(located.status, 200)
  assert.equal(located.json.next.document_id, 'character:char_002_amiya:voices')
  const stale = await api.call('POST', '/api/prts-corpus/archive/browse', { node: 'ak', data_version: 'old' })
  assert.equal(stale.status, 409)
  assert.match(JSON.stringify(stale.json), /资料版本已变更/)
  const missing = await api.call('POST', '/api/prts-corpus/archive/browse', { node: 'ak/nothing' })
  assert.equal(missing.status, 404)
  await shared.saveConfig({ enabledGames: ['arknights'] })
  assert.deepEqual(titles((await api.call('POST', '/api/prts-corpus/archive/browse', {})).json), ['明日方舟'])
  const disabled = await api.call('POST', '/api/prts-corpus/archive/browse', { node: 'ef' })
  assert.equal(disabled.status, 403)
  assert.match(JSON.stringify(disabled.json), /未启用/)
})

test('official text comes before compiled material; the wikis mirror the official sections', () => {
  const memoryStory = story('obt/memory/story_absin_set_1_1', { collection_id: 'memory:story_absin_set_1', document_category: 'memory', char_id: 'char_405_absin', character_name: '苦艾', story_name: '向死寻生', part_label: '正文', sequence_index: 1 })
  const wiki = (id, fields) => ({ document_id: `client:reviewed_wiki:${id}`, document_type: 'knowledge', document_kind: 'wiki', line_count: 20, ...fields })
  const documents = [...DOCUMENTS, memoryStory,
    wiki('s0', { document_category: 'stories', activity_id: 'main_0', activity_name: '黑暗时代·上', display_title: '黑暗时代·上' }),
    wiki('s1', { document_category: 'stories', activity_id: '1stact', activity_name: '骑兵与猎人', display_title: '骑兵与猎人' }),
    wiki('s2', { document_category: 'stories', activity_id: 'story_absin_set_1', activity_name: '向死寻生', display_title: '向死寻生' }),
    wiki('c0', { document_category: 'char_v3', char_id: 'char_002_amiya', character_name: '阿米娅', display_title: '阿米娅', path: 'char_v3/char_002_amiya.txt' }),
    wiki('c1', { document_category: 'char_v3', character_name: '阿米娅', display_title: '阿米娅', path: 'char_v3/prompt_char_002_amiya.txt', line_count: 2 }),
    wiki('c2', { document_category: 'char_v3', character_name: '阿米娅', activity_name: '骑兵与猎人', display_title: '阿米娅 × 骑兵与猎人', path: 'char_v3/prompt_char_002_amiya.txt#activity=x' }),
    wiki('c3', { document_category: 'char_v3', char_id: 'extended_char_a_er_wa', character_name: '阿尔瓦', display_title: '阿尔瓦', path: 'char_v3/extended_char_a_er_wa.txt' }),
  ]
  const store = makeStore('v-sections', documents)
  const root = browseNode(store, { node: 'ak' }, options)
  const sections = root.items.map(item => item.section)
  assert.ok(sections.every(Boolean), 'every top-level group names its section')
  assert.equal(sections.lastIndexOf('official') < sections.indexOf('compiled'), true, 'official sections first')
  assert.deepEqual(titles(browseNode(store, { node: 'ak/wiki-stories' }, options)), ['主线', 'SideStory', '干员密录'])
  assert.deepEqual(titles(browseNode(store, { node: 'ak/wiki-stories/memory' }, options)), ['苦艾'], 'operator-record wikis are grouped by operator')
  assert.deepEqual(titles(browseNode(store, { node: 'ak/wiki-characters' }, options)), ['干员', '其他角色'])
  assert.deepEqual(titles(browseNode(store, { node: 'ak/wiki-characters/operators/char_002_amiya' }, options)), ['角色总览', '名称与别名', '活动 · 骑兵与猎人'],
    'a character\'s notes are named by what they are, not told apart by ids')
})

test('Endfield processes and character stories carry the game numbering and the version that brought them', () => {
  const documents = [
    efFragment('e7m1', '意外来袭', 'dlg_e7m1_1', 'dialogue', 1, '对话'),
    efFragment('c27m1', '风平水不静', 'dlg_c27m1_1', 'dialogue', 1, '对话'),
    efFragment('c28m2', '公爵与宝物', 'dlg_c28m2_1', 'dialogue', 1, '对话'),
    efFragment('c28m1', '跟着红色的影子', 'dlg_c28m1_1', 'dialogue', 1, '对话'),
    efFragment('c99m1', '未归入篇章的任务', 'dlg_c99m1_1', 'dialogue', 1, '对话'),
  ]
  const resources = { ...RESOURCES, mainline: {
    chapters: [{ id: 'chapter2-process3', order: 8, chapter_title: '临渊记', title: '阋墙', chapter_label: '第二章', process_label: '进程Ⅲ',
      version: '1.1', version_title: '新潮起，故渊离', mission_order_status: 'official_table_order',
      missions: [{ id: 'e7m1', name: '意外来袭', order: 1 }, { id: 'c27m1', name: '风平水不静', order: 2 }] }],
    character_episodes: [
      { id: 'chr_0028_wulfa_e1', title: '洛茜', episode_label: '篇章Ⅰ', episode_title: '红骑士', version: '1.1', version_title: '新潮起，故渊离', source: 'game_asset',
        missions: [{ id: 'c28m1', name: '跟着红色的影子', order: 1 }, { id: 'c28m2', name: '公爵与宝物', order: 2 }] },
      { id: 'chr_0031_mifu_e1', title: '弭弗', episode_label: '篇章Ⅰ', episode_title: '以拳问心', version: '1.3', missions: [{ id: 'c31m1', name: '疑云', order: 1 }] }],
    mission_metadata: [] } }
  const store = makeStore('v-ef', documents)
  const scoped = { resources }
  const main = browseNode(store, { node: 'ef/main' }, scoped)
  assert.equal(main.node.order, 'official', 'the order is the chapter table\'s')
  assert.deepEqual(main.items.map(item => [item.title, item.subtitle]), [['临渊记 · 阋墙', '第二章 进程Ⅲ · 版本 1.1「新潮起，故渊离」']])
  assert.deepEqual(titles(browseNode(store, { node: 'ef/main/chapter2-process3' }, scoped)), ['意外来袭', '风平水不静'], 'a character-linked mission stays in its process')
  const characters = browseNode(store, { node: 'ef/missions/character' }, scoped)
  assert.deepEqual(characters.items.map(item => [item.title, item.subtitle ?? '']), [['洛茜 · 红骑士', '篇章Ⅰ · 版本 1.1「新潮起，故渊离」'], ['未归入篇章的任务', '']],
    'stories first, in the order they opened; a story without installed text is not listed; other character missions follow')
  assert.deepEqual(titles(browseNode(store, { node: 'ef/missions/character/chr_0028_wulfa_e1' }, scoped)), ['跟着红色的影子', '公爵与宝物'], 'missions in the table\'s order')
})

test('Endfield fragments follow the corpus story order; only a hand-checked order is called curated', () => {
  const placed = (collection, source, content, kindLabel, sequence, evidence) => ({
    ...efFragment(collection, '任务', source, content, 1, kindLabel), sequence_index: sequence,
    extensions: { endfield: { scene: 1, order: { mission_id: collection, step: sequence, evidence } } },
  })
  const documents = [
    // Curated mission: radio, then cutscene, then dialogue — the reverse of the content-type order.
    placed('e1m1', 'dlg_e1m1_1', 'dialogue', '对话', 3, 'manual'),
    placed('e1m1', 'cutscene_e1m1_1', 'cutscene', '过场', 2, 'manual'),
    placed('e1m1', 'radio_e1m1_1', 'radio', '无线电', 1, 'manual'),
    { ...efFragment('e1m1', '任务', 'env_e1m1_1', 'ambient', 1, '环境对话'), sequence_index: 4 },
    // A mission the corpus could only arrange by default.
    placed('e11m1', 'dlg_e11m1_1', 'dialogue', '对话', 2, 'default'),
    placed('e11m1', 'radio_e11m1_1', 'radio', '无线电', 1, 'source'),
    { ...efFragment('e11m1', '任务', 'env_e11m1_1', 'ambient', 1, '环境对话'), sequence_index: 3 },
  ]
  const resources = { ...RESOURCES, mainline: { chapters: [{ id: 'c1', order: 1, title: '章', missions: [
    { id: 'e1m1', name: '基地解围', order: 1 }, { id: 'e11m1', name: '长风破浪', order: 2 }] }], mission_metadata: [] } }
  const store = makeStore('order-v1', documents)
  const scoped = { resources }
  const sources = (node) => titles(browseNode(store, { node }, scoped))

  const curated = browseNode(store, { node: 'ef/main/c1/e1m1' }, scoped)
  assert.equal(curated.node.order, 'curated')
  assert.deepEqual(sources('ef/main/c1/e1m1'), ['无线电 1', '过场 1', '对话 1', '未定位片段'],
    'the reading order, then the fragments nothing places, kept apart')
  assert.equal(browseNode(store, { node: 'ef/main/c1/e1m1/unplaced' }, scoped).node.order, 'inferred')
  assert.deepEqual(sources('ef/main/c1/e1m1/unplaced'), ['环境对话 1'])

  const arranged = browseNode(store, { node: 'ef/main/c1/e11m1' }, scoped)
  assert.equal(arranged.node.order, 'inferred', 'a default arrangement is not claimed as a reading order')
  assert.deepEqual(sources('ef/main/c1/e11m1'), ['无线电 1', '对话 1', '环境对话 1'])

  const located = locateDocument(store, 'endfield:story:cutscene_e1m1_1', scoped)
  assert.equal(located.order, 'curated')
  assert.equal(located.previous.document_id, 'endfield:story:radio_e1m1_1')
  assert.equal(located.next.document_id, 'endfield:story:dlg_e1m1_1')
})

test('a group reports what it lists directly, apart from the documents below it', () => {
  const store = makeStore('counts-v1')
  const game = browseNode(store, { node: 'ak' }, options)
  const main = game.items.find(item => item.id === 'ak/main')
  // Two chapters hold four documents: a reader can say "2 chapters" instead of "4 documents".
  assert.deepEqual([main.count, main.children, main.child_groups], [4, 2, 2])
  const chapters = browseNode(store, { node: 'ak/main' }, options)
  assert.deepEqual([chapters.node.count, chapters.node.children, chapters.node.child_groups], [4, 2, 2])
  const chapter = chapters.items.find(item => item.title.includes('黑暗时代·上'))
  const stage = browseNode(store, { node: chapter.id }, options).items.find(item => item.type === 'group')
  const stageNode = browseNode(store, { node: stage.id }, options)
  // A stage lists documents only: its direct count is its document count.
  assert.equal(stageNode.node.child_groups, 0)
  assert.equal(stageNode.node.children, stageNode.node.count)
  assert.equal(stageNode.items.every(item => item.type === 'document'), true)
})
