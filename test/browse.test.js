import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowseError, browseNode, browseTree, locateDocument, groupFragments } from '../src/browse.js'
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
  // A fragment the game names keeps that name (a note, a letter), after its type.
  { ...efFragment('e1m1', '基地解围', 'text_e1m1_1', 'popup_text', 1, '弹出文本'), display_title: '基地解围 · 巨兽研究天师的留言' },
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
  assert.deepEqual(titles(mission), ['对话 1', '对话 1d2', '对话 2', '过场 1', '弹出文本 · 巨兽研究天师的留言'],
    'scene variants follow their base scene within a content type; a named fragment keeps its name')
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

test('Endfield compiled material is split into the same four sections as Arknights', () => {
  const know = (id, fields) => ({ document_id: `endfield:knowledge:${id}`, game: 'endfield', document_type: 'knowledge', document_kind: 'wiki',
    collection_type: 'knowledge_group', line_count: 3, ...fields })
  const storyPart = (id, category, series, name, part, sequence) => know(id, { resource_type: 'story_wiki', wiki_role: 'story',
    document_category: category, activity_id: series, activity_name: name, display_title: `${name} · ${part}`, sequence_index: sequence })
  const documents = [
    efFragment('e1m1', '基地解围', 'dlg_e1m1_1', 'dialogue', 1, '对话'),
    // Story summaries: parts arrive in pack (alphabetical) order, series in an arbitrary one.
    storyPart('s1', '主线剧情', 'e12', '入丹青', '关键人物', 1), storyPart('s2', '主线剧情', 'e12', '入丹青', '剧情总结', 2),
    storyPart('s3', '主线剧情', 'e1', '基地解围', '剧情总结', 3),
    storyPart('s4', '个人剧情', 'c28m1', '跟着红色的影子', '剧情总结', 4), storyPart('s7', '个人剧情', 'c27', '风平水不静', '剧情总结', 7),
    storyPart('s8', '个人剧情', 'c1', 'c1m1', '剧情总结', 8),
    storyPart('s5', '区域剧情', 'map01_lv002', '谷地通道', '剧情总结', 5), storyPart('s6', '区域剧情', 'map01lv002', '谷地通道', '剧情总结', 6),
    // One character: page parts and what they did in a story; the Endministrator has two ids.
    know('c1', { resource_type: 'character_wiki', wiki_role: 'character', document_category: '角色百科', char_id: 'chr_0005_chen', character_name: '陈千语', display_title: '陈千语 · 角色点评', sequence_index: 10 }),
    know('c2', { resource_type: 'character_wiki', wiki_role: 'character', document_category: '角色百科', char_id: 'chr_0005_chen', character_name: '陈千语', display_title: '陈千语 · 简要介绍', sequence_index: 11 }),
    know('c3', { resource_type: 'character_activity_wiki', wiki_role: 'character_activity', document_category: '角色活动梳理', char_id: 'chr_0005_chen', character_name: '陈千语', activity_name: '入丹青', display_title: '陈千语 · 活动：入丹青', sequence_index: 1 }),
    know('c4', { resource_type: 'character_wiki', wiki_role: 'character', document_category: '角色百科', char_id: 'chr_0002_endminm', character_name: '管理员', display_title: '管理员 · 简要介绍' }),
    know('c5', { resource_type: 'character_wiki', wiki_role: 'character', document_category: '角色百科', char_id: 'chr_0003_endminf', character_name: '管理员', display_title: '管理员 · 详细介绍' }),
    know('c6', { resource_type: 'character_wiki', wiki_role: 'character', document_category: '角色百科', char_id: 'aji', character_name: '阿吉', display_title: '阿吉 · 简要介绍' }),
    // Entities, a story point filed under a mission id, and a reference.
    know('n1', { resource_type: 'knowledge', document_category: '地点', display_title: '世代摇篮 · 基本描述' }),
    know('n2', { resource_type: 'knowledge', document_category: '支线剧情', display_title: 'c28m1 · 基础资料' }),
    know('n3', { resource_type: 'knowledge', document_category: '新出现的分类', display_title: '某物 · 基本描述' }),
    { ...know('r1', { resource_type: 'reference', document_category: '人工审校关系表', display_title: '关系表' }), document_type: 'reference', document_kind: 'relationship_catalog', collection_type: 'reference_group' },
  ]
  const resources = { ...RESOURCES, mainline: {
    chapters: [
      { id: 'p1', order: 2, title: '碎裂大地', summary_series: ['e1'], missions: [{ id: 'e1m1', name: '基地解围', order: 1 }] },
      { id: 'p2', order: 3, title: '浊色天幕', summary_series: ['e1'], missions: [] },
      { id: 'p8', order: 8, title: '阋墙', summary_series: ['c27'], missions: [] },
      { id: 'p13', order: 13, title: '离渊', summary_series: ['e12'], missions: [] },
    ],
    character_episodes: [{ id: 'chr_0028_wulfa_e1', title: '洛茜', episode_label: '篇章Ⅰ', episode_title: '红骑士', missions: [{ id: 'c28m1', name: '跟着红色的影子' }] }],
    mission_metadata: [{ id: 'c28m1', name: '跟着红色的影子' }],
  } }
  const store = makeStore('ef-compiled', documents)
  const scoped = { resources }
  const list = (node) => browseNode(store, { node }, scoped).items
  const labelled = (node) => list(node).map(item => [item.title, item.subtitle ?? ''])

  const sections = list('ef')
  assert.deepEqual(sections.filter(item => item.section === 'compiled').map(item => item.title), ['剧情 Wiki', '角色 Wiki', '实体资料', '参考资料'])
  assert.equal(sections.some(item => item.title === '审校知识库'), false)
  assert.deepEqual(titles(browseNode(store, { node: 'ef/wiki-stories' }, scoped)), ['主线', '干员个人剧情', '区域'], 'a fixed order; empty groups are not listed')
  // Main summaries follow the processes they cover, and say which.
  assert.deepEqual(labelled('ef/wiki-stories/main'), [['基地解围', '碎裂大地、浊色天幕'], ['入丹青', '离渊']])
  assert.deepEqual(titles(browseNode(store, { node: 'ef/wiki-stories/main/e12' }, scoped)), ['剧情总结', '关键人物'], 'parts in reading order, not pack order')
  assert.deepEqual(labelled('ef/wiki-stories/character'), [['跟着红色的影子', '洛茜 · 篇章Ⅰ'], ['风平水不静', '主线 · 阋墙'], ['c1m1', '']],
    'episodes in opening order (also when filed under the first mission), then main-story character missions, then the rest')
  assert.deepEqual(labelled('ef/wiki-stories/region'), [['谷地通道', 'map01_lv002'], ['谷地通道', 'map01lv002']], 'same title, told apart')

  assert.deepEqual(titles(browseNode(store, { node: 'ef/wiki-characters' }, scoped)), ['干员', '其他角色'])
  assert.deepEqual(titles(browseNode(store, { node: 'ef/wiki-characters/operators' }, scoped)).sort(), ['管理员', '陈千语'], 'one row per name')
  const chen = list('ef/wiki-characters/operators').find(item => item.title === '陈千语')
  assert.deepEqual(titles(browseNode(store, { node: chen.id }, scoped)), ['简要介绍', '角色点评', '活动 · 入丹青'], 'the page in its own order, then the stories')
  assert.deepEqual(titles(browseNode(store, { node: 'ef/wiki-characters/others' }, scoped)), ['阿吉'])

  assert.deepEqual(titles(browseNode(store, { node: 'ef/entities' }, scoped)), ['地点', '支线剧情点', '新出现的分类'], 'unknown categories keep their name, last')
  assert.deepEqual(labelled('ef/entities/side-stories'), [['跟着红色的影子', 'c28m1']], 'a story point shows the mission name')
  assert.deepEqual(titles(browseNode(store, { node: 'ef/references' }, scoped)), ['关系表'])
  // Every compiled document is placed exactly once.
  const tree = browseTree(store, resources)
  assert.equal(documents.filter(d => d.document_id.startsWith('endfield:knowledge:')).every(d => tree.leaves.has(d.document_id)), true)
})

test('Endfield: only missions are listed as missions; other original text has its own sections', () => {
  const ef = (collection, name, source, kind, content = 'dialogue') => ({ ...efFragment(collection, name, source, content, 1, kind), kind })
  const documents = [
    ef('sm1l1m1', '无色印记·发现', 'dlg_sm1l1m1_1', 'dlg'),
    ef('db01m1', '蚀像寻遗', 'dlg_db01m1_1', 'dlg'),
    ef('map01_lv001_env', '枢纽区·环境对白', 'env_map01_1', 'env', 'environment_talk'),
    ef('Chaucer', '', 'env_envTalk_Chaucer_01', 'env', 'environment_talk'),
    ef('topic_sns_chr_0005_chen', '陈千语', 'sns_topic_chr_0005_chen_1', 'sns', 'sns_chat'),
    ef('gift', '', 'misc_sim_gift_chen_give', 'dlg'), ef('gift', '', 'misc_sim_gift_chen_recv', 'dlg'),
    // One collection id, two kinds of text: the birthday mail and the battle lines part ways.
    ef('pelica', '佩丽卡', 'mail_happy_birthday_mail_2026', 'mail'), ef('pelica', '佩丽卡', 'responsive_pelica', 'responsive'),
    ef('ardelia', '神秘的少女{艾尔黛拉}', 'responsive_ardelia', 'responsive'),
    ef('wiki_group_monster_animal', '野外生物', 'wiki_eny_0007_mimicw', 'wiki'),
    ef('LoadingTipsTable', '', 'wiki_tip_tips_adventure_1', 'table_loadingtipstable'),
    ef('blackbox_mix', '反应池', 'dlg_blackbox_mix_1', 'dlg'),
    ef('somethingnew', '新出现的集合', 'dlg_somethingnew_1', 'dlg'),
  ]
  const store = makeStore('ef-official', documents)
  const scoped = { resources: { ...RESOURCES, mainline: { chapters: [], character_episodes: [], mission_metadata: [] } } }
  const list = (node) => titles(browseNode(store, { node }, scoped))
  assert.deepEqual(list('ef'), ['任务', '区域', '角色互动', '游戏内百科', '系统文本'])
  assert.deepEqual(list('ef/missions'), ['支线任务', '特殊行动', '其他任务文本'], 'an unknown collection is kept, at the end')
  assert.deepEqual(list('ef/missions/other'), ['新出现的集合'])
  assert.deepEqual(list('ef/regions'), ['地区剧情与环境对白', '零散环境对话'])
  assert.deepEqual(list('ef/regions/npc'), ['Chaucer'], 'a collection of ambient lines only is someone talking, not a mission')
  assert.deepEqual(list('ef/interactions'), ['通讯与动态', '赠礼', '战斗应答'])
  assert.equal(browseNode(store, { node: 'ef/interactions/gift' }, scoped).items.every(item => item.type === 'document'), true, 'one flat list')
  assert.deepEqual(list('ef/interactions/responsive').sort(), ['佩丽卡', '艾尔黛拉'], 'the name, not the label it is shown under')
  assert.deepEqual(list('ef/encyclopedia'), ['野外生物'], 'encyclopedia groups sit directly under the section')
  assert.deepEqual(list('ef/system'), ['加载提示', '邮件', '工业装置'])
  assert.deepEqual(list('ef/system/mail'), ['佩丽卡'])
  const tree = browseTree(store, scoped.resources)
  assert.equal(documents.every(document => tree.leaves.has(document.document_id)), true, 'every document is placed once')
})

test('Endfield: a corpus that states each text\'s shelf is followed as it is', () => {
  const shelved = (collection, name, source, kind, title, shelf, content = 'dialogue') => ({
    ...efFragment(collection, name, source, content, 1, kind), kind, display_title: title, extensions: { endfield: { scene: 1, shelf } } })
  const group = (id, title, order) => ({ id, title, ...(order ? { order } : {}) })
  const documents = [
    shelved('e1m1', '基地解围', 'dlg_e1m1_1', 'dlg', '基地解围 · 对话 1', { family: 'mission', groups: [], collection: true }),
    // Two encyclopedia categories arrive out of order; pages carry their own position.
    shelved('wiki_group_item_gift', '干员礼物', 'wiki_item_gift_2', 'wiki', '岳研茶盒', { family: 'encyclopedia', collection: false, position: 2,
      groups: [group('wiki_type_item', '物品图鉴', 3), group('wiki_group_item_gift', '干员礼物', 1)] }),
    shelved('wiki_group_item_gift', '干员礼物', 'wiki_item_gift_1', 'wiki', '谷地特产', { family: 'encyclopedia', collection: false, position: 1,
      groups: [group('wiki_type_item', '物品图鉴', 3), group('wiki_group_item_gift', '干员礼物', 1)] }),
    shelved('wiki_group_monster_animal', '野外生物', 'wiki_eny_1', 'wiki', '潜地虬兽', { family: 'encyclopedia', collection: false, position: 1,
      groups: [group('wiki_type_monster', '威胁图鉴', 1), group('wiki_group_monster_animal', '野外生物', 1)] }),
    shelved('item_type:任务物品', '任务物品', 'item_quest_chip', 'item', '贵重芯片', { family: 'item', collection: false, position: 1, groups: [group('item_type:任务物品', '任务物品', 2)] }),
    shelved('gift', '洁尔佩塔', 'misc_sim_gift_aglina_give', 'dlg', '送出礼物', { family: 'interaction', collection: false, groups: [group('gift', '赠礼', 2), group('aglina', '洁尔佩塔')] }),
    shelved('topic_sns_chr_0004_pelica', '佩丽卡', 'sns_topic_1', 'sns', '美食邀请', { family: 'interaction', collection: false, position: 1, groups: [group('sns', '通讯与动态', 1), group('sns_chr_0004_pelica', '佩丽卡')] }, 'sns_chat'),
    // A collection with a place of its own: its fragments stay fragments.
    shelved('eny_0045_agtrinit', '三位一体', 'radio_eny_0045_agtrinit_1', 'radio', '三位一体 · 无线电 1', { family: 'system', collection: true, groups: [group('enemy', '敌方通讯', 5)] }, 'radio'),
    shelved('pelica', '佩丽卡', 'mail_birthday', 'mail', '生日贺函·2026', { family: 'system', collection: false, groups: [group('mail', '邮件', 3), group('sender:佩丽卡', '佩丽卡')] }),
    shelved('map01_lv001_env', '枢纽区·环境对白', 'env_map01_1', 'env', '枢纽区·环境对白 · 环境对话 1', { family: 'region', collection: true, groups: [group('areas', '地区剧情与环境对白', 1)] }, 'environment_talk'),
  ]
  const store = makeStore('ef-shelves', documents)
  const scoped = { resources: { ...RESOURCES, mainline: { chapters: [], character_episodes: [], mission_metadata: [{ id: 'e1m1', name: '基地解围' }] } } }
  const list = (node) => titles(browseNode(store, { node }, scoped))
  assert.deepEqual(list('ef'), ['任务', '区域', '角色互动', '游戏内百科', '物品', '系统文本'])
  assert.deepEqual(list('ef/encyclopedia'), ['威胁图鉴', '物品图鉴'], 'categories in the game\'s order')
  const gifts = browseNode(store, { node: 'ef/encyclopedia' }, scoped).items[1]
  const giftGroup = browseNode(store, { node: gifts.id }, scoped).items[0]
  assert.deepEqual(titles(browseNode(store, { node: giftGroup.id }, scoped)), ['谷地特产', '岳研茶盒'], 'pages by name, in the group\'s own order')
  assert.deepEqual(list('ef/items'), ['任务物品'])
  assert.deepEqual(list('ef/interactions'), ['通讯与动态', '赠礼'])
  assert.deepEqual(list('ef/system'), ['邮件', '敌方通讯'])
  const enemy = browseNode(store, { node: 'ef/system' }, scoped).items[1]
  assert.deepEqual(titles(browseNode(store, { node: enemy.id }, scoped)), ['三位一体'])
  const enemyCollection = browseNode(store, { node: enemy.id }, scoped).items[0]
  assert.deepEqual(titles(browseNode(store, { node: enemyCollection.id }, scoped)), ['radio 1'], 'fragments keep the fragment title (the fixture labels kinds by their id)')
  assert.deepEqual(list('ef/regions'), ['地区剧情与环境对白'])
  assert.deepEqual(list('ef/missions'), ['其他主线任务'], 'a mission is still arranged by the mission catalog and its id')
  const tree = browseTree(store, scoped.resources)
  assert.equal(documents.every(document => tree.leaves.has(document.document_id)), true)
  assert.equal(locateDocument(store, 'endfield:story:wiki_item_gift_2', scoped).path.map(step => step.title).join(' / '), '明日方舟：终末地 / 游戏内百科 / 物品图鉴 / 干员礼物')
  // A page names the game image it is shown with; the list row and the located document carry it.
  const iconStore = makeStore('ef-icons', documents.map(document => document.source_story_id === 'wiki_item_gift_2'
    ? { ...document, extensions: { endfield: { ...document.extensions.endfield, image: 'item_gift_jinlong_1', page: { kind: 'item', rarity: 5, obtain_icons: ['icon_tips_payshop'] } } } } : document))
  const rows = browseNode(iconStore, { node: giftGroup.id }, scoped).items
  assert.deepEqual(rows.map(item => item.image ?? ''), ['', 'item_gift_jinlong_1'])
  assert.equal(locateDocument(iconStore, 'endfield:story:wiki_item_gift_2', scoped).document.image, 'item_gift_jinlong_1')
  // The page facts come with the located document only; list rows stay light.
  assert.deepEqual(locateDocument(iconStore, 'endfield:story:wiki_item_gift_2', scoped).document.page, { kind: 'item', rarity: 5, obtain_icons: ['icon_tips_payshop'] })
  assert.equal(rows.some(item => 'page' in item), false)
  // Rows and neighbours say which kind of page a document is, so the right sheet can be drawn from the click.
  assert.deepEqual(rows.map(item => item.page_kind ?? ''), ['', 'item'])
  assert.equal(locateDocument(iconStore, 'endfield:story:wiki_item_gift_1', scoped).next.page_kind, 'item')
  assert.equal('page_kind' in locateDocument(iconStore, 'endfield:story:wiki_item_gift_2', scoped).previous, false)
})

test('a mission is one text: its fragments, their place in it, and the missions around it', () => {
  const documents = [
    efFragment('gm01m15', '照常升起', 'dlg_gm01m15_1', 'dialogue', 1, '对话'),
    efFragment('gm01m16', '幻觉', 'dlg_gm01m16_1', 'dialogue', 1, '对话'),
    efFragment('gm01m16', '幻觉', 'dlg_gm01m16_2', 'dialogue', 2, '对话'),
    efFragment('gm01m16', '幻觉', 'radio_gm01m16_1', 'radio', 1, '无线电'),
    efFragment('gm01m17', '尾声', 'dlg_gm01m17_1', 'dialogue', 1, '对话'),
    efFragment('gm01m17', '尾声', 'dlg_gm01m17_2', 'dialogue', 2, '对话'),
  ]
  const store = makeStore('ef-joined', documents)
  const scoped = { resources: { ...RESOURCES, mainline: { chapters: [], character_episodes: [], mission_metadata: [] } } }
  const located = locateDocument(store, 'endfield:story:dlg_gm01m16_2', scoped)
  assert.deepEqual([located.group.title, located.group.index, located.group.total], ['幻觉', 1, 3])
  // Around the mission: the one before is entered at its first fragment, and so is the one after.
  assert.equal(located.group.previous.document_id, 'endfield:story:dlg_gm01m15_1')
  assert.equal(located.group.next.document_id, 'endfield:story:dlg_gm01m17_1')
  assert.equal(locateDocument(store, 'endfield:story:dlg_gm01m17_2', scoped).group.previous.document_id, 'endfield:story:dlg_gm01m16_1',
    'a neighbouring mission is entered at its first fragment')
  assert.equal(locateDocument(store, 'endfield:story:dlg_gm01m17_2', scoped).group.next, null)
  assert.equal('group' in locateDocument(store, 'endfield:story:dlg_gm01m15_1', scoped), false, 'a mission of one fragment is not a group to join')
  assert.deepEqual(groupFragments(store, 'endfield:story:dlg_gm01m16_1', scoped).map(part => part.document_id),
    ['endfield:story:dlg_gm01m16_2', 'endfield:story:radio_gm01m16_1'])
  assert.deepEqual(groupFragments(store, 'endfield:story:radio_gm01m16_1', { ...scoped, direction: 'previous' }).map(part => part.document_id),
    ['endfield:story:dlg_gm01m16_2', 'endfield:story:dlg_gm01m16_1'], 'nearest first')
  assert.deepEqual(groupFragments(store, 'endfield:story:dlg_gm01m15_1', scoped), [])
})
