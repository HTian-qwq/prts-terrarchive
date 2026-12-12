/**
 * Browsable catalog of the installed corpus: every document placed once in a game → section →
 * group tree, built from catalog metadata only (no text shards are read). Reading order inside a
 * section ("story order") drives the reader's previous / next document.
 *
 * Order sources, surfaced per node as `order`:
 * - official: the corpus' own sequence_index from game tables (storySort, character manifest…)
 * - release: Arknights story_review_table start times (resources/arknights-story-review.json)
 * Top-level groups carry `section`: 'official' (game text, official publications) or 'compiled' (wiki and
 * reference material compiled by PRTS.chat); official sections come first.
 * - official (Endfield main story): the game's chapter table, through resources/endfield-mainline.json
 *   (bin/build-mainline-catalog.py); a catalog built from community lists is surfaced as 'community'
 * - curated (Endfield fragments inside a mission): a hand-checked reading order carried by the corpus
 *   (extensions.endfield.order with evidence 'manual'); fragments the corpus could only arrange by
 *   default stay 'inferred'
 * - inferred: id / natural-title order where no source exists
 * - alphabetical: name lists (operators, entities…)
 */
import { readFileSync } from 'node:fs'
import { END_FIELD_CONTENT_TYPE_ORDER, documentGame, naturalCompare, naturalDocumentTitle, operatorRecordSegment } from './store.js'

const loadJson = (name) => JSON.parse(readFileSync(new URL(`../resources/${name}`, import.meta.url), 'utf8'))
let defaultResources = null
const resources = () => (defaultResources ??= {
  storyReview: loadJson('arknights-story-review.json'),
  mainline: loadJson('endfield-mainline.json'),
})

const collator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' })
const byName = (a, b) => collator.compare(a.title, b.title)
const bySequence = (a, b) => (a.seq ?? 0) - (b.seq ?? 0) || naturalCompare(a.sortKey ?? a.title, b.sortKey ?? b.title)
const clean = (value) => String(value ?? '').trim()
const segmentId = (value) => encodeURIComponent(clean(value) || '_').replace(/%/g, '~')
const isInfoPath = (value) => clean(value).startsWith('[uc]info/')

export const BROWSE_GAMES = Object.freeze({ arknights: { id: 'ak', title: '明日方舟' }, endfield: { id: 'ef', title: '明日方舟：终末地' } })

class Tree {
  constructor(dataVersion) {
    this.dataVersion = dataVersion
    this.nodes = new Map()
    this.leaves = new Map()
    /** Documents shown inside another leaf (introductions) → that leaf's document id. */
    this.aliases = new Map()
    this.root = this.group(null, '', '资料浏览')
  }
  /** Creates (or returns) a child group; ids are parent path + one stable segment. */
  group(parent, segment, title, extra = {}) {
    const id = parent ? (parent.id ? `${parent.id}/${segmentId(segment)}` : segmentId(segment)) : ''
    let node = this.nodes.get(id)
    if (!node) {
      node = { id, title, parent, items: [], count: 0, ...extra }
      this.nodes.set(id, node)
      if (parent) parent.items.push(node)
    }
    return node
  }
  leaf(parent, document, title, extra = {}) {
    const leaf = { documentId: document.document_id, title, parent, kind: leafKind(document),
      source: clean(document.source_story_id).split('/').at(-1) || clean(document.document_id).split(/[:/]/u).at(-1),
      lines: Number(document.line_count) || 0, seq: Number(document.sequence_index) || 0,
      // The game image a page is shown with (an item icon, an enemy portrait), when the corpus names one.
      ...(clean(document.extensions?.endfield?.image) ? { image: clean(document.extensions.endfield.image) } : {}),
      // What the game shows on the page beside its text (an item's rarity, the icons of its obtain ways).
      ...(document.extensions?.endfield?.page ? { page: document.extensions.endfield.page } : {}), ...extra }
    parent.items.push(leaf)
    this.leaves.set(leaf.documentId, leaf)
    return leaf
  }
}

function leafKind(document) {
  if (document.document_type === 'story') return 'original_story'
  if (document.document_type === 'character') return 'character_bundle'
  if (document.document_type === 'entity') return 'entity_profile'
  if (document.document_type === 'reference') return 'timeline'
  return 'reviewed_wiki'
}

/** A node's sort key: groups use their own `seq`, or the smallest sequence among their leaves. */
function finalize(node) {
  let count = 0, first = Infinity
  for (const item of node.items) {
    if (item.items) { finalize(item); count += item.count; first = Math.min(first, item.seq ?? item.firstSeq ?? Infinity) }
    else { count += 1; first = Math.min(first, item.seq ?? Infinity) }
  }
  node.count = count
  node.firstSeq = first
  // Siblings must be distinguishable: a repeated title gains its source file's short name.
  const seen = new Map()
  for (const item of node.items) if (!item.items) seen.set(item.title, (seen.get(item.title) ?? 0) + 1)
  for (const item of node.items) if (!item.items && seen.get(item.title) > 1 && item.source) item.title = `${item.title} · ${item.source}`
  const sorter = node.sort === 'name' ? byName
    : node.sort === 'release' ? (a, b) => (a.release ?? Infinity) - (b.release ?? Infinity) || naturalCompare(a.sortKey ?? a.title, b.sortKey ?? b.title)
      : node.sort === 'given' ? null
        : (a, b) => (a.seq ?? a.firstSeq ?? Infinity) - (b.seq ?? b.firstSeq ?? Infinity) || naturalCompare(a.sortKey ?? a.title, b.sortKey ?? b.title)
  if (sorter) node.items.sort(sorter)
}

function partTitle(document) {
  return clean(document.part_label) || clean(document.part_type) || '正文'
}

/** Strips the natural title's leading context that the tree path already shows. */
function trimmedTitle(document, ...prefixes) {
  let title = clean(document.display_title)
  if (!title || isInfoPath(title) || title === clean(document.path) || title === clean(document.source_story_id)) title = naturalDocumentTitle(document)
  for (const prefix of prefixes.filter(Boolean)) {
    for (const separator of [' · ', ' / ']) if (title.startsWith(`${prefix}${separator}`)) title = title.slice(prefix.length + separator.length)
  }
  return title || document.document_id
}

const releaseLabel = (seconds) => {
  if (!seconds) return ''
  const date = new Date(seconds * 1000)
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

/** Names of system and tutorial collections whose ids are folder names. */
const COLLECTION_LABELS = Object.freeze({ record: '关卡记录', tutorial: '教学关卡', guide: '功能引导', legion: '保全派驻',
  sandboxperm: '生息演算', rune: '危机合约', other: '其他', tmp_test_visibility: '测试文本', 'event:main_0': '序章引导' })

function buildArknights(tree, root, documents, { storyReview }) {
  const review = storyReview.entries || {}
  // Two sections: the game's own text (and its official publications), then material compiled by PRTS.chat.
  const official = { section: 'official' }, compiled = { section: 'compiled' }
  const main = tree.group(root, 'main', '主线', { order: 'official', sequence: true, ...official })
  const side = tree.group(root, 'side', 'SideStory', { order: 'release', sequence: true, sort: 'release', ...official })
  const mini = tree.group(root, 'mini', '故事集', { order: 'release', sequence: true, sort: 'release', ...official })
  const otherActs = tree.group(root, 'other', '其他活动', { order: 'release', sequence: true, sort: 'release', ...official })
  const memory = tree.group(root, 'memory', '干员密录', { order: 'alphabetical', sequence: true, sort: 'name', ...official })
  const operators = tree.group(root, 'operators', '干员资料', { order: 'alphabetical', sort: 'name', ...official })
  const rogue = tree.group(root, 'rogue', '集成战略', { order: 'inferred', sequence: true, ...official })
  const system = tree.group(root, 'system', '系统文本', { order: 'inferred', sequence: true, ...official })
  const guide = tree.group(root, 'guide', '教程', { order: 'inferred', sequence: true, ...official })
  const journey = tree.group(root, 'journey', '大地巡旅', { order: 'official', subtitle: '官方出版物', ...official })
  const synopsesRoot = () => tree.group(root, 'synopses', '关卡简介', { order: 'inferred', ...official })
  const wikiStories = tree.group(root, 'wiki-stories', '剧情 Wiki', { order: 'release', sort: 'given', ...compiled })
  const wikiChars = tree.group(root, 'wiki-characters', '角色 Wiki', { order: 'alphabetical', sort: 'given', ...compiled })
  const entities = tree.group(root, 'entities', '实体资料', { order: 'alphabetical', sort: 'name', ...compiled })
  const references = tree.group(root, 'references', '参考资料', { order: 'official', ...compiled })
  // The story wiki mirrors the official story sections; the character wiki splits operators from other characters.
  const wikiSections = {
    main: tree.group(wikiStories, 'main', '主线', { order: 'official' }),
    side: tree.group(wikiStories, 'side', 'SideStory', { order: 'release', sort: 'release' }),
    mini: tree.group(wikiStories, 'mini', '故事集', { order: 'release', sort: 'release' }),
    memory: tree.group(wikiStories, 'memory', '干员密录', { order: 'alphabetical', sort: 'name' }),
    other: tree.group(wikiStories, 'other', '其他活动', { order: 'release', sort: 'release' }),
  }
  const wikiCharSections = {
    operators: tree.group(wikiChars, 'operators', '干员', { order: 'alphabetical', sort: 'name' }),
    others: tree.group(wikiChars, 'others', '其他角色', { order: 'alphabetical', sort: 'name' }),
  }

  const releaseByName = new Map()
  for (const entry of Object.values(review)) if (entry.name && entry.start && !releaseByName.has(entry.name)) releaseByName.set(entry.name, entry.start)

  const stories = [], synopses = [], archives = []
  for (const document of documents) {
    if (document.document_kind === 'synopsis') synopses.push(document)
    else if (document.document_kind === 'archive_text') archives.push(document)
    else stories.push(document)
  }
  // Operator records: story set id → operator, for the story wiki's 干员密录 section.
  const operatorOfSet = new Map()
  for (const d of stories) if (d.document_category === 'memory') operatorOfSet.set(clean(d.collection_id).replace(/^memory:/u, ''), { id: clean(d.char_id), name: clean(d.character_name) })
  // Integrated Strategies / system collections: when every title in one starts with the same topic
  // ("水月与深蓝之树 · …"), that topic names the group and is dropped from the leaf titles.
  const topicOf = new Map()
  for (const d of stories) {
    if (d.document_category !== 'rogue' && d.document_category !== 'system') continue
    const head = clean(d.display_title).split(' · ')[0]
    const known = topicOf.get(d.collection_id)
    topicOf.set(d.collection_id, known === undefined ? head : known === head ? head : null)
  }
  const storyBySource = new Map(stories.filter(d => d.document_type === 'story').map(d => [clean(d.source_story_id), d]))
  const synopsisOf = new Map()
  const orphanSynopses = []
  for (const synopsis of synopses) {
    const story = storyBySource.get(clean(synopsis.source_story_id).replace(/^\[uc\]info\//u, ''))
    if (story) { synopsisOf.set(story.document_id, synopsis); tree.aliases.set(synopsis.document_id, story.document_id) }
    else orphanSynopses.push(synopsis)
  }

  /** Activity groups: story collections sharing a name merge; the review table supplies type and time. */
  const activityNodes = new Map()
  const activityById = new Map()
  const activityNode = (document) => {
    const collection = clean(document.collection_id)
    // Main chapters are keyed by number: chapter recaps use a different collection id (main:9).
    const chapter = document.document_category === 'main' ? Number(collection.match(/^(?:event:)?main[_:](\d+)/u)?.[1]) : NaN
    const key = Number.isFinite(chapter) ? `main_${chapter}` : collection.replace(/^event:/u, '')
    const name = Number.isFinite(chapter) ? (review[key]?.name || `第 ${chapter} 章`) : clean(document.activity_name) || key
    let node = activityNodes.get(name)
    if (!node) {
      const entry = review[key]
      const type = entry?.type || 'other'
      const parent = document.document_category === 'main' ? main : type === 'side' ? side : type === 'mini' ? mini : otherActs
      node = tree.group(parent, key, name, {
        order: entry ? 'official' : 'inferred', sequence: true,
        subtitle: Number.isFinite(chapter) ? `第 ${chapter} 章` : releaseLabel(entry?.start),
        release: entry?.start ?? releaseByName.get(name), seq: Number.isFinite(chapter) ? chapter : undefined, sortKey: key,
      })
      activityNodes.set(name, node)
    } else if (!node.release && review[key]?.start) node.release = review[key].start
    if (document.activity_id) activityById.set(clean(document.activity_id), node)
    return node
  }

  for (const document of stories) {
    const category = document.document_category
    const synopsis = synopsisOf.get(document.document_id)
    const extra = synopsis ? { synopsisId: synopsis.document_id, synopsisLines: Number(synopsis.line_count) || 1 } : {}
    if (document.document_kind === 'tutorial') {
      const raw = clean(document.collection_id).replace(/^guide:(obt\/)?/u, '')
      const group = tree.group(guide, document.collection_id, COLLECTION_LABELS[raw] || raw || '教程')
      tree.leaf(group, document, trimmedTitle(document, '游戏教程文本'), extra)
    } else if (category === 'main' || category === 'activity') {
      const activity = activityNode(document)
      if (/chapter_recap/u.test(clean(document.source_story_id))) {
        const recap = tree.group(activity, 'recap', '章节回顾', { order: 'official', seq: 0 })
        tree.leaf(recap, document, partTitle(document), extra)
        continue
      }
      const code = clean(document.story_code), name = clean(document.story_name)
      const stageKey = code || name || clean(document.story_id) || document.document_id
      const stage = tree.group(activity, stageKey, [code, name].filter(Boolean).join(' ') || trimmedTitle(document, activity.title), { order: 'official' })
      tree.leaf(stage, document, partTitle(document), extra)
    } else if (category === 'memory') {
      const operator = tree.group(memory, document.char_id || document.character_name, clean(document.character_name) || clean(document.char_id), { order: 'official' })
      const set = tree.group(operator, document.collection_id, clean(document.story_name) || clean(document.activity_name) || '密录', { order: 'official' })
      const segment = operatorRecordSegment(document)
      tree.leaf(set, document, [segment ? `第 ${segment} 段` : '', partTitle(document)].filter(Boolean).join(' · '), extra)
    } else if (document.document_kind === 'character_material') {
      const operator = tree.group(operators, document.char_id || document.character_name, clean(document.character_name) || clean(document.char_id), { order: 'official' })
      tree.leaf(operator, document, clean(document.document_category) || partTitle(document), extra)
    } else if (category === 'rogue' || category === 'system') {
      const parent = category === 'rogue' ? rogue : system
      const topic = topicOf.get(document.collection_id)
      const named = topic && /[\u3400-\u9fff]/u.test(topic) && topic !== clean(document.display_title) ? topic : ''
      const raw = clean(document.collection_id).replace(/^(rogue|system):(obt\/)?/u, '')
      const label = named || COLLECTION_LABELS[raw] || raw || '其他'
      const group = tree.group(parent, document.collection_id, label)
      tree.leaf(group, document, trimmedTitle(document, '集成战略文本', `游戏系统文本 · ${label}`, named), extra)
    } else if (document.document_type === 'knowledge' && document.document_category === 'stories') {
      const id = clean(document.activity_id), entry = review[id]
      const kind = /^main_\d+$/u.test(id) ? 'main' : /^story_.+_set_\d+$/u.test(id) ? 'memory' : entry?.type === 'side' ? 'side' : entry?.type === 'mini' ? 'mini' : 'other'
      const chapter = kind === 'main' ? Number(id.slice(5)) : undefined
      const operator = kind === 'memory' ? operatorOfSet.get(id) : null
      const parent = operator?.name ? tree.group(wikiSections.memory, operator.id || operator.name, operator.name) : wikiSections[kind]
      tree.leaf(parent, document, clean(document.display_title) || naturalDocumentTitle(document), {
        release: entry?.start ?? releaseByName.get(clean(document.activity_name) || clean(document.display_title)),
        ...(Number.isFinite(chapter) ? { seq: chapter, subtitle: `第 ${chapter} 章` } : {}),
      })
    } else if (document.document_type === 'knowledge' && document.document_kind === 'wiki') {
      // One character: an overview (char_v3/<id>.txt), a names stub and per-activity notes (prompt_<id>.txt[#activity=…]).
      const path = clean(document.path)
      const charId = clean(document.char_id) || (/prompt_(.+?)\.txt/u.exec(path)?.[1] ?? '')
      const name = clean(document.character_name) || charId || '其他'
      const section = /^char_/u.test(charId) ? wikiCharSections.operators : wikiCharSections.others
      const character = tree.group(section, charId || name, name, { sort: 'given' })
      const activity = clean(document.activity_name)
      const [title, seq] = activity ? [`活动 · ${activity}`, 2] : /prompt_/u.test(path) ? ['名称与别名', 1] : ['角色总览', 0]
      tree.leaf(character, document, title, { seq })
    } else if (document.document_type === 'entity') {
      const group = tree.group(entities, document.document_category, clean(document.document_category) || '其他', { sort: 'name' })
      tree.leaf(group, document, clean(document.display_title) || naturalDocumentTitle(document))
    } else if (document.document_kind === 'terra_journey') {
      const category = clean(document.document_category)
      const group = tree.group(journey, category, category.replace(/^\d+_/u, '').replace(/_/gu, ' '), { sortKey: category })
      tree.leaf(group, document, clean(document.display_title) || naturalDocumentTitle(document))
    } else if (document.document_type === 'reference') {
      tree.leaf(references, document, naturalDocumentTitle(document))
    } else {
      const group = tree.group(root, 'misc', '其他资料', { order: 'inferred' })
      tree.leaf(group, document, naturalDocumentTitle(document))
    }
  }
  for (const document of archives) {
    const activity = activityById.get(clean(document.activity_id)) || tree.group(otherActs, document.collection_id, clean(document.activity_name) || '活动档案')
    const group = tree.group(activity, 'archive', '活动档案', { order: 'official', seq: Number.MAX_SAFE_INTEGER, aside: true })
    tree.leaf(group, document, clean(document.story_name) || trimmedTitle(document, clean(document.activity_name)), { subtitle: clean(document.part_label) })
  }
  // Characters' notes: overview, names, then activities in release order of their names.
  for (const section of Object.values(wikiCharSections)) for (const character of section.items) {
    character.items.sort((a, b) => (a.seq ?? 9) - (b.seq ?? 9)
      || (releaseByName.get(a.title.replace(/^活动 · /u, '')) ?? Infinity) - (releaseByName.get(b.title.replace(/^活动 · /u, '')) ?? Infinity)
      || naturalCompare(a.title, b.title))
  }
  if (orphanSynopses.length) {
    const group = synopsesRoot()
    for (const document of orphanSynopses) {
      const collection = tree.group(group, document.collection_id, clean(document.activity_name) || clean(document.collection_id))
      tree.leaf(collection, document, `${clean(document.source_story_id).split('/').pop()} · ${partTitle(document)}`)
    }
  }
}

// Where an Endfield collection of original text belongs. The corpus files every collection as a
// "mission"; only some are. [pattern on the collection key, section, group segment, group title, flat]
// A null segment puts the collection directly under the section; `flat` lists its documents
// without a group of their own. Keys of documents that are not story fragments carry their kind
// ("wiki:…", "mail:…", see ENDFIELD_KIND_CLASSES), so one sender's mails and battle lines part ways.
const ENDFIELD_COLLECTION_GROUPS = [
  [/^c\d/u, 'missions', 'character', '干员个人任务'],
  [/^a\d/u, 'missions', 'activity', '活动任务'],
  [/^sm\d/u, 'missions', 'side', '支线任务'],
  [/^gm\d/u, 'missions', 'grand', '大型支线'],
  [/^f\d/u, 'missions', 'facility', '建设与委托'],
  [/^m\d/u, 'missions', 'commission', '日常委托'],
  [/^e\d/u, 'missions', 'main-extra', '其他主线任务'],
  [/^d[bm]\d/u, 'missions', 'special', '特殊行动'],
  [/^map/u, 'regions', 'areas', '地区剧情与环境对白'],
  [/^indie_/u, 'regions', 'indie', '独立区域'],
  [/^topic_sns/u, 'interactions', 'sns', '通讯与动态'],
  [/^(gift|charGiftTalkid)$/u, 'interactions', 'gift', '赠礼', true],
  [/^greet$/u, 'interactions', 'greet', '问候', true],
  [/^talk$/u, 'interactions', 'talk', '闲谈', true],
  [/^rest$/u, 'interactions', 'rest', '休息', true],
  [/^work$/u, 'interactions', 'work', '工作', true],
  [/^continue_/u, 'interactions', 'continue', '后续对话'],
  [/^responsive:/u, 'interactions', 'responsive', '战斗应答'],
  [/^wiki:/u, 'encyclopedia', null, ''],
  [/^tips:/u, 'system', 'loading-tips', '加载提示', true],
  [/^training:/u, 'system', 'training-tips', '训练提示', true],
  [/^mail:/u, 'system', 'mail', '邮件'],
  [/^blackbox/u, 'system', 'blackbox', '工业装置'],
  [/^eny_/u, 'system', 'enemy', '敌方通讯'],
  [/^sr_/u, 'system', 'facility-locks', '舱室提示', true],
  [/^sns_test/u, 'system', 'test', '测试文本', true],
]
const ENDFIELD_KIND_CLASSES = { wiki: 'wiki', mail: 'mail', responsive: 'responsive', table_loadingtipstable: 'tips', table_trainingdeathtips: 'training' }
// A corpus that says where each text belongs (extensions.endfield.shelf) is followed as it is;
// the table above is only for corpora built before that. Shelf family -> section of the tree.
const ENDFIELD_SHELF_SECTIONS = { region: 'regions', interaction: 'interactions', encyclopedia: 'encyclopedia', system: 'system', item: 'items' }

/** "过场 2d1", "环境对话 10": the type plus the scene id, which tells variants of one scene apart.
 *  A fragment the game names (a note, a letter: "水火不容 · 巨兽研究天师的留言") is "弹出文本 · 巨兽研究天师的留言". */
function fragmentTitle(document) {
  const parts = clean(document.display_title).split(' · ')
  const label = clean(document.kind_label) || (parts.length > 1 ? parts.at(-1).replace(/\s*\d+$/u, '') : '') || clean(document.content_type)
  const tail = parts.length > 1 ? parts.at(-1) : ''
  const named = tail && !/\d$/u.test(tail) && tail !== label && !tail.startsWith(`${label} `)
  if (named) return label ? `${label} · ${tail}` : tail
  return [label, fragmentId(document)].filter(Boolean).join(' ') || document.document_id
}
/** The scene id; a source name like misc_dlg_e1m1_4d2 is more specific than its scene number 4. */
function fragmentId(document) {
  const scene = clean(document.extensions?.endfield?.scene)
  const tail = clean(document.source_story_id).split('_').at(-1)
  if (scene && scene !== '0') return tail.startsWith(scene) && tail.length > scene.length && /^\d/u.test(tail) ? tail : scene
  return /\d/u.test(tail) ? tail : ''
}

/** "版本 1.2「春晓时」": the public version a process or a character story arrived with. */
const versionLabel = (row) => row.version ? `版本 ${row.version}${row.version_title ? `「${row.version_title}」` : ''}` : ''
/** The catalog's mission order: the game's chapter table, or (older catalogs) a community list. */
const catalogOrder = (row) => row.mission_order_status === 'official_table_order' ? 'official' : 'community'

// Endfield's compiled material, in the same four sections as the Arknights side.
// [the pack's document_category, node segment, title]; categories not listed keep their own name, last.
const ENDFIELD_STORY_WIKI_GROUPS = [
  ['主线剧情', 'main', '主线'], ['支线剧情', 'side', '支线'], ['大型支线', 'grand', '大型支线'], ['个人剧情', 'character', '干员个人剧情'],
  ['活动剧情', 'activity', '活动'], ['区域剧情', 'region', '区域'], ['建设与委托', 'facility', '建设与委托'],
]
const ENDFIELD_ENTITY_GROUPS = [
  ['干员', 'operators', '干员'], ['NPC', 'npcs', 'NPC'], ['组织', 'organizations', '组织'], ['阵营', 'factions', '阵营'],
  ['地区', 'regions', '地区'], ['城市', 'cities', '城市'], ['地点', 'places', '地点'], ['事件', 'events', '事件'], ['概念', 'concepts', '概念'],
  // Graph points that stand for a story, not the story summaries of 剧情 Wiki.
  ['主线剧情', 'main-stories', '主线剧情点'], ['支线剧情', 'side-stories', '支线剧情点'],
]
// A story summary's parts in reading order; a part not listed follows in pack order.
const ENDFIELD_STORY_ASPECTS = ['剧情总结', '剧情高光', '关键人物', '角色剧情概括']
// A character page's parts, in the order the page itself is written.
const ENDFIELD_CHARACTER_ASPECTS = ['简要介绍', '相关角色', '详细介绍', '与管理员的互动', '专属道具', '剧情高光', '战斗表现', '相关活动', 'trivia', '角色点评']
const aspectSeq = (order, aspect) => { const index = order.indexOf(aspect); return index < 0 ? {} : { seq: index - order.length } }
const ENDFIELD_WIKI_ROLES = { story_wiki: 'story', character_wiki: 'character', character_activity_wiki: 'character_activity' }

function buildEndfield(tree, root, documents, { mainline }) {
  const main = tree.group(root, 'main', '主线', { order: mainline.chapters.every(c => catalogOrder(c) === 'official') ? 'official' : 'community', sequence: true, sort: 'given', section: 'official' })
  const missionRoot = tree.group(root, 'missions', '任务', { order: 'inferred', sort: 'given', section: 'official' })
  // Original text that is not a mission: what a place says, what characters say outside the story,
  // the game's own encyclopedia, and the texts of its systems.
  const sections = {
    missions: missionRoot,
    regions: tree.group(root, 'regions', '区域', { order: 'inferred', section: 'official' }),
    interactions: tree.group(root, 'interactions', '角色互动', { order: 'inferred', section: 'official' }),
    encyclopedia: tree.group(root, 'encyclopedia', '游戏内百科', { order: 'official', section: 'official' }),
    items: tree.group(root, 'items', '物品', { order: 'alphabetical', sort: 'name', section: 'official', subtitle: '百科未收录的物品说明' }),
    system: tree.group(root, 'system', '系统文本', { order: 'inferred', section: 'official' }),
  }
  // Collections whose place the corpus states: collection id -> the group they are listed in.
  const shelvedCollections = new Map()
  const shelve = (document, shelf) => {
    let parent = sections[ENDFIELD_SHELF_SECTIONS[shelf.family]]
    for (const group of Array.isArray(shelf.groups) ? shelf.groups : []) {
      // The encyclopedia's groups and the item types list their pages in the game's own order.
      parent = tree.group(parent, group.id, clean(group.title) || clean(group.id),
        { order: ['encyclopedia', 'item'].includes(shelf.family) ? 'official' : 'inferred', ...(Number.isFinite(group.order) ? { seq: group.order } : {}) })
    }
    if (shelf.collection) return shelvedCollections.set(document.collection_id, parent)
    // A page of its own (an encyclopedia entry, an item, a mail): listed by its name.
    tree.leaf(parent, document, clean(document.display_title) || naturalDocumentTitle(document), Number.isFinite(shelf.position) ? { seq: shelf.position } : {})
    return null
  }
  const archive = tree.group(root, 'archive', '官方档案', { order: 'official', section: 'official' })
  const characters = tree.group(root, 'characters', '角色档案', { order: 'alphabetical', sort: 'name', section: 'official' })
  const compiled = { section: 'compiled' }
  const wikiStories = tree.group(root, 'wiki-stories', '剧情 Wiki', { order: 'inferred', sort: 'given', ...compiled })
  const wikiChars = tree.group(root, 'wiki-characters', '角色 Wiki', { order: 'alphabetical', sort: 'given', ...compiled })
  const entities = tree.group(root, 'entities', '实体资料', { order: 'alphabetical', sort: 'given', ...compiled })
  const references = tree.group(root, 'references', '参考资料', { order: 'official', ...compiled })
  // Created up front so the sections list their groups in a fixed order; empty ones are pruned.
  const storyGroups = new Map(ENDFIELD_STORY_WIKI_GROUPS.map(([category, segment, title]) =>
    [category, tree.group(wikiStories, segment, title, { order: category === '主线剧情' ? 'official' : 'inferred' })]))
  const wikiCharSections = {
    operators: tree.group(wikiChars, 'operators', '干员', { order: 'alphabetical', sort: 'name' }),
    others: tree.group(wikiChars, 'others', '其他角色', { order: 'alphabetical', sort: 'name' }),
  }
  const entityGroups = new Map(ENDFIELD_ENTITY_GROUPS.map(([category, segment, title]) =>
    [category, tree.group(entities, segment, title, { sort: 'name' })]))
  // A main-story summary covers one series of missions, which can span processes: e1 is 碎裂大地 and 浊色天幕.
  const processesOfSeries = new Map()
  for (const chapter of [...mainline.chapters].sort((a, b) => a.order - b.order)) {
    for (const series of chapter.summary_series || []) processesOfSeries.set(series, [...(processesOfSeries.get(series) ?? []), chapter])
  }
  const missionNames = new Map((mainline.mission_metadata || []).map(mission => [mission.id, clean(mission.name)]))
  // A character-story summary is one series too (c28 for c28m1…): the character episode it belongs to, in opening order.
  const episodeOfSeries = new Map()
  for (const [index, story] of (mainline.character_episodes || []).entries()) {
    for (const mission of story.missions || []) {
      const series = clean(mission.id).replace(/m\d+.*$/u, '')
      if (series && !episodeOfSeries.has(series)) episodeOfSeries.set(series, { story, index })
    }
  }

  const addCompiled = (document) => {
    const [subject, ...rest] = clean(document.display_title).split(' · ')
    const aspect = rest.join(' · ')
    const category = clean(document.document_category)
    const role = clean(document.wiki_role) || ENDFIELD_WIKI_ROLES[clean(document.resource_type)] || ''
    if (document.document_type === 'reference') {
      tree.leaf(references, document, clean(document.display_title) || naturalDocumentTitle(document))
    } else if (role === 'story') {
      const parent = storyGroups.get(category) ?? tree.group(wikiStories, category || 'other', category || '其他剧情', { order: 'inferred' })
      const series = clean(document.activity_id), processes = processesOfSeries.get(series)
      // Some summaries are filed under their first mission (c6m1) rather than the series (c6).
      const episode = episodeOfSeries.get(series) ?? episodeOfSeries.get(series.replace(/m\d+.*$/u, ''))
      const processTitles = processes?.map(chapter => chapter.title).join('、')
      // Where the catalog places a summary it leads the list in that order; the rest follow by series id.
      const placed = category === '主线剧情' && processes ? { seq: processes[0].order, subtitle: processTitles }
        : category === '个人剧情' && episode ? { seq: episode.index, subtitle: [episode.story.title, episode.story.episode_label].filter(Boolean).join(' · ') }
          // A character mission that is part of a main-story process (风平水不静 in 阋墙) has no episode of its own.
          : category === '个人剧情' && processes ? { seq: 1e6 + processes[0].order, subtitle: `主线 · ${processTitles}` }
            : ['主线剧情', '个人剧情'].includes(category) ? { seq: Number.MAX_SAFE_INTEGER } : {}
      const story = tree.group(parent, series || subject, clean(document.activity_name) || subject, { sortKey: series || subject, ...placed })
      tree.leaf(story, document, aspect || '正文', aspectSeq(ENDFIELD_STORY_ASPECTS, aspect))
    } else if (role === 'character' || role === 'character_activity') {
      const charId = clean(document.char_id), name = clean(document.character_name) || subject || charId || '其他'
      // One row per name: the Endministrator has several ids for the same pages.
      const character = tree.group(/^chr_\d+/u.test(charId) ? wikiCharSections.operators : wikiCharSections.others, name, name)
      const activity = clean(document.activity_name)
      // The character's own pages in pack order, then what they did in each story.
      if (role === 'character_activity') tree.leaf(character, document, `活动 · ${activity || aspect.replace(/^活动[：:]\s*/u, '')}`, { seq: 1e9 + (Number(document.sequence_index) || 0) })
      else tree.leaf(character, document, aspect || '正文', aspectSeq(ENDFIELD_CHARACTER_ASPECTS, aspect))
    } else {
      const group = entityGroups.get(category) ?? tree.group(entities, category || 'other', category || '其他', { sort: 'name' })
      // Story points are filed under mission ids; show the mission's name when the catalog knows it.
      const named = missionNames.get(subject)
      const owner = aspect ? tree.group(group, subject, named || subject, named ? { subtitle: subject } : {}) : group
      tree.leaf(owner, document, aspect || subject || naturalDocumentTitle(document))
    }
  }

  const missions = new Map()
  for (const document of documents) {
    if (document.collection_type === 'mission') {
      const shelf = document.extensions?.endfield?.shelf
      const shelved = shelf && sections[ENDFIELD_SHELF_SECTIONS[shelf.family]] ? shelve(document, shelf) : undefined
      if (shelved === null) continue
      const kindClass = shelf ? '' : ENDFIELD_KIND_CLASSES[clean(document.kind)]
      const key = kindClass ? `${kindClass}:${document.collection_id}` : document.collection_id
      const list = missions.get(key) ?? []
      list.push(document)
      missions.set(key, list)
    } else if (document.collection_type === 'archive_group') {
      const group = tree.group(archive, document.document_category, clean(document.document_category) || '其他档案')
      tree.leaf(group, document, clean(document.display_title) || naturalDocumentTitle(document))
    } else if (document.collection_type === 'character_bundle') {
      const name = clean(document.character_name) || clean(document.char_id)
      const character = tree.group(characters, document.collection_id, name, { subtitle: clean(document.collection_id).split(':').pop() })
      tree.leaf(character, document, clean(document.document_category) || partTitle(document))
    } else {
      addCompiled(document)
    }
  }

  // Two summaries of one category can share a title (谷地通道 exists under two series ids): tell them apart.
  for (const group of wikiStories.items) {
    const titles = new Map()
    for (const story of group.items) titles.set(story.title, (titles.get(story.title) ?? 0) + 1)
    for (const story of group.items) if (titles.get(story.title) > 1 && !story.subtitle) story.subtitle = story.sortKey
  }

  const fragmentOrder = (document) => {
    const index = END_FIELD_CONTENT_TYPE_ORDER.indexOf(clean(document.content_type))
    return index < 0 ? END_FIELD_CONTENT_TYPE_ORDER.length : index
  }
  // Without a position from the corpus: by content type, then by id. Not a reading order.
  const byTypeThenId = (a, b) => fragmentOrder(a) - fragmentOrder(b)
    || naturalCompare(fragmentId(a), fragmentId(b))
    || naturalCompare(a.source_story_id || a.display_title, b.source_story_id || b.display_title)
    || naturalCompare(a.document_id, b.document_id)
  /** A fragment's place inside its own mission, when the corpus carries a story order. */
  const placeOf = (document, mission) => {
    const order = document.extensions?.endfield?.order
    return order && order.mission_id === mission ? order : null
  }
  const addMission = (parent, id, title, extra = {}) => {
    const docs = missions.get(id)
    if (!docs) return null
    missions.delete(id)
    const placed = docs.filter(document => placeOf(document, id))
      .sort((a, b) => (Number(a.sequence_index) || 0) - (Number(b.sequence_index) || 0) || naturalCompare(a.document_id, b.document_id))
    const unplaced = docs.filter(document => !placeOf(document, id)).sort(byTypeThenId)
    // Only a hand-checked order is a reading order; a default arrangement is shown but not claimed.
    const curated = placed.length > 0 && placed.every(document => placeOf(document, id).evidence === 'manual')
    // `joined`: the fragments of a mission are one text cut into pieces; a reader shows them one after another.
    const node = tree.group(parent, id, title || clean(docs[0].collection_name) || id, { order: curated ? 'curated' : 'inferred', sort: 'given', sortKey: id, joined: true, ...extra })
    for (const document of placed) tree.leaf(node, document, fragmentTitle(document))
    if (curated && unplaced.length) {
      // Ambient lines and other fragments nothing places in the mission: kept apart from the reading order.
      const aside = tree.group(node, 'unplaced', '未定位片段', { order: 'inferred', sort: 'given', joined: true, subtitle: '环境对白等，没有先后依据' })
      for (const document of unplaced) tree.leaf(aside, document, fragmentTitle(document))
    } else {
      for (const document of unplaced) tree.leaf(node, document, fragmentTitle(document))
    }
    return node
  }

  for (const chapter of [...mainline.chapters].sort((a, b) => a.order - b.order)) {
    const chapterNode = tree.group(main, chapter.id, [chapter.chapter_title, chapter.title].filter(Boolean).join(' · '),
      { order: catalogOrder(chapter), sequence: true, sort: 'given',
        // "第二章 进程Ⅲ · 版本 1.1「新潮起，故渊离」": the game's own numbering, then the version that brought it
        subtitle: [[chapter.chapter_label, chapter.process_label].filter(Boolean).join(' '), versionLabel(chapter)].filter(Boolean).join(' · ') })
    const ordered = [...(chapter.missions || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    // Missions follow the community order; fragments inside a mission stay 'inferred'.
    for (const mission of ordered) addMission(chapterNode, mission.id, mission.name)
    for (const mission of chapter.unresolved_missions || []) addMission(chapterNode, mission.id ?? mission, mission.name)
  }
  // Character stories as the mission log groups them (the chapter table's character episodes), in the order they opened.
  for (const story of mainline.character_episodes || []) {
    if (!(story.missions || []).some(mission => missions.has(mission.id))) continue
    const group = tree.group(missionRoot, 'character', '干员个人任务', { order: 'release', sequence: true, sort: 'given' })
    const node = tree.group(group, story.id, [story.title, story.episode_title].filter(Boolean).join(' · '),
      { order: story.source === 'game_asset' ? 'official' : 'inferred', sequence: true, sort: 'given',
        subtitle: [story.episode_label, versionLabel(story)].filter(Boolean).join(' · ') })
    for (const mission of story.missions) addMission(node, mission.id, mission.name)
  }
  const metadata = new Map((mainline.mission_metadata || []).map(m => [m.id, m]))
  // Groups are created in the table's order (empty ones are pruned), then every remaining collection takes its place.
  const groupOf = ([, section, segment, title], index) => segment
    ? tree.group(sections[section], segment, title, { order: 'inferred', sort: 'given', seq: index, ...(section === 'missions' ? { sequence: true } : {}) })
    : sections[section]
  const groups = new Map(ENDFIELD_COLLECTION_GROUPS.map((rule, index) => [rule, groupOf(rule, index)]))
  const loose = tree.group(sections.regions, 'npc', '零散环境对话', { order: 'inferred', sort: 'given', seq: ENDFIELD_COLLECTION_GROUPS.length })
  const other = tree.group(missionRoot, 'other', '其他任务文本', { order: 'inferred', sequence: true, sort: 'given' })
  for (const key of [...missions.keys()].sort(naturalCompare)) {
    const docs = missions.get(key)
    const named = (id) => { const name = clean(docs[0].collection_name).replace(/^.*\{(.+)\}$/u, '$1'); return metadata.get(id)?.name || (name && name !== id ? name : id) }
    if (shelvedCollections.has(key)) { addMission(shelvedCollections.get(key), key, named(key)); continue }
    const rule = ENDFIELD_COLLECTION_GROUPS.find(([pattern]) => pattern.test(key))
    // A collection of nothing but ambient lines that no rule names is a character talking somewhere, not a mission.
    const parent = rule ? groups.get(rule) : docs.every(document => clean(document.kind) === 'env') ? loose : other
    const id = key.replace(/^[a-z]+:/u, '')
    if (rule?.[4]) {
      missions.delete(key)
      for (const document of docs.sort(byTypeThenId)) tree.leaf(parent, document, fragmentTitle(document))
    } else {
      // "神秘的少女{艾尔黛拉}" is how the corpus writes a speaker shown under another label: `named` keeps the name.
      addMission(parent, key, named(id))
    }
  }
}

/** Builds the full tree for the store's current release. */
export function buildBrowseTree(store, resourceOverride = null) {
  const res = resourceOverride || resources()
  const tree = new Tree(store.dataVersion)
  const byGame = { arknights: [], endfield: [] }
  for (const entry of store.documents.values()) byGame[documentGame(entry.document)]?.push(entry.document)
  for (const [game, info] of Object.entries(BROWSE_GAMES)) {
    if (!byGame[game].length) continue
    const root = tree.group(tree.root, info.id, info.title, { game, sort: 'given' })
    if (game === 'arknights') buildArknights(tree, root, byGame[game], res)
    else buildEndfield(tree, root, byGame[game], res)
  }
  // Drop empty sections so every listed group leads to at least one document.
  const prune = (node) => { node.items = node.items.filter(item => !item.items || (prune(item), item.items.length)) }
  prune(tree.root)
  // Each game lists its official sections before the compiled ones (groups created late, like 关卡简介, move up).
  for (const game of tree.root.items) {
    const rank = (item) => item.section === 'compiled' ? 1 : 0
    game.items = game.items.map((item, index) => [item, index]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([item]) => item)
  }
  finalize(tree.root)
  tree.sequences = new Map()
  const collect = (node, sequence) => {
    const own = node.sequence && !sequence ? [] : sequence
    for (const item of node.items) {
      if (item.items) collect(item, item.aside ? null : own)
      else if (own) { item.sequence = own; item.position = own.length; own.push(item) }
    }
  }
  collect(tree.root, null)
  return tree
}

/**
 * The fragments of a document's joined group that follow it (`direction: 'next'`) or come before
 * it ('previous', nearest first), for a reader that shows a mission as one text.
 */
export function groupFragments(store, documentId, { direction = 'next', allowedGames = ['arknights', 'endfield'], resources: override } = {}) {
  const tree = browseTree(store, override)
  const id = String(documentId)
  const leaf = tree.leaves.get(id) || tree.leaves.get(tree.aliases.get(id))
  if (!leaf) throw new BrowseError('DOCUMENT_NOT_FOUND', '目录中没有这篇资料')
  const game = gameOf(leaf.parent)
  if (game && !allowedGames.includes(game)) throw new BrowseError('GAME_DISABLED', '该游戏资料当前未启用')
  if (!leaf.parent.joined) return []
  const fragments = leaf.parent.items.filter(item => !item.items)
  const index = fragments.indexOf(leaf)
  return (direction === 'previous' ? fragments.slice(0, index).reverse() : fragments.slice(index + 1)).map(leafView)
}

const trees = new WeakMap()
/** The cached tree for this store and release; rebuilt when the release changes. */
export function browseTree(store, resourceOverride = null) {
  const cached = trees.get(store)
  if (cached && cached.dataVersion === store.dataVersion) return cached
  const tree = buildBrowseTree(store, resourceOverride)
  trees.set(store, tree)
  return tree
}

const pathOf = (node) => {
  const path = []
  for (let current = node; current && current.id; current = current.parent) path.unshift({ id: current.id, title: current.title })
  return path
}
const gameOf = (node) => { let current = node; while (current?.parent?.id) current = current.parent; return current?.game }
const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase()

/**
 * A group as a list row. `count` is every document below it; `children` is what the group lists
 * directly (chapters of a section, stages of a chapter) and `child_groups` how many of those are
 * groups themselves. A reader that wants "18 chapters" rather than "427 documents" uses `children`
 * when all of them are groups.
 */
const groupView = (node) => ({ type: 'group', id: node.id, title: node.title, ...(node.subtitle ? { subtitle: node.subtitle } : {}), count: node.count,
  children: node.items.length, child_groups: node.items.reduce((total, item) => total + (item.items ? 1 : 0), 0),
  ...(node.order ? { order: node.order } : {}), ...(node.section ? { section: node.section } : {}) })
const leafView = (leaf) => ({ type: 'document', id: `doc:${leaf.documentId}`, document_id: leaf.documentId, title: leaf.title,
  ...(leaf.subtitle ? { subtitle: leaf.subtitle } : {}), kind: leaf.kind, lines: leaf.lines, ...(leaf.image ? { image: leaf.image } : {}),
  // Which kind of page the document is ("item"), so a reader can draw the right sheet before it has read it.
  ...(leaf.page?.kind ? { page_kind: leaf.page.kind } : {}), ...(leaf.synopsisId ? { synopsis_document_id: leaf.synopsisId, synopsis_lines: leaf.synopsisLines } : {}) })

export class BrowseError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

/**
 * Lists one node's children. `node` is a group id ('' for the game list); `filter` matches the
 * children's titles; `offset`/`limit` page the (filtered) list.
 */
export function browseNode(store, { node = '', filter = '', offset = 0, limit = 100 } = {}, { allowedGames = ['arknights', 'endfield'], resources: override } = {}) {
  const tree = browseTree(store, override)
  const target = tree.nodes.get(String(node))
  if (!target) throw new BrowseError('NODE_NOT_FOUND', '目录节点不存在，资料可能已更新，请返回上一级')
  const game = gameOf(target)
  if (game && !allowedGames.includes(game)) throw new BrowseError('GAME_DISABLED', '该游戏资料当前未启用')
  let items = target.id === '' ? target.items.filter(item => allowedGames.includes(item.game)) : target.items
  const query = normalize(filter).trim()
  if (query) items = items.filter(item => normalize(`${item.title} ${item.subtitle ?? ''}`).includes(query))
  const start = Math.max(0, Math.trunc(Number(offset) || 0))
  const size = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)))
  const page = items.slice(start, start + size)
  return {
    data_version: tree.dataVersion,
    node: { id: target.id, title: target.title, ...(target.subtitle ? { subtitle: target.subtitle } : {}), ...(target.order ? { order: target.order } : {}), count: target.count,
      children: target.items.length, child_groups: target.items.reduce((total, item) => total + (item.items ? 1 : 0), 0), path: pathOf(target) },
    items: page.map(item => item.items ? groupView(item) : leafView(item)),
    total: items.length,
    next_offset: start + page.length < items.length ? start + page.length : null,
  }
}

/** Where a document sits in the tree, and its previous / next document in story order. */
export function locateDocument(store, documentId, { allowedGames = ['arknights', 'endfield'], resources: override } = {}) {
  const tree = browseTree(store, override)
  const id = String(documentId)
  const leaf = tree.leaves.get(id) || tree.leaves.get(tree.aliases.get(id))
  if (!leaf) throw new BrowseError('DOCUMENT_NOT_FOUND', '目录中没有这篇资料')
  const game = gameOf(leaf.parent)
  if (game && !allowedGames.includes(game)) throw new BrowseError('GAME_DISABLED', '该游戏资料当前未启用')
  const siblings = leaf.sequence || leaf.parent.items.filter(item => !item.items)
  const index = leaf.sequence ? leaf.position : siblings.indexOf(leaf)
  const neighbor = (item) => item ? { document_id: item.documentId, title: item.title, context: item.parent.title,
    ...(item.page?.kind ? { page_kind: item.page.kind } : {}) } : null
  let section = leaf.parent
  while (leaf.sequence && section && !(section.sequence && !section.parent?.sequence)) section = section.parent
  // A joined group (a mission): where this fragment is in it, and the documents before and after the
  // whole group. A neighbouring mission is entered at its first fragment.
  const fragments = leaf.parent.joined ? leaf.parent.items.filter(item => !item.items) : null
  const entry = (item) => (item?.parent.joined ? item.parent.items.find(other => !other.items) : item) ?? null
  const group = fragments?.length > 1 ? {
    id: leaf.parent.id, title: leaf.parent.title, index: fragments.indexOf(leaf), total: fragments.length,
    previous: neighbor(entry(siblings[siblings.indexOf(fragments[0]) - 1])),
    next: neighbor(siblings[siblings.indexOf(fragments.at(-1)) + 1]),
  } : null
  return {
    data_version: tree.dataVersion,
    document: { ...leafView(leaf), ...(leaf.page ? { page: leaf.page } : {}) },
    ...(group ? { group } : {}),
    path: pathOf(leaf.parent),
    order: leaf.parent.order || section?.order || 'inferred',
    sequence: { id: (leaf.sequence ? section : leaf.parent)?.id ?? '', title: (leaf.sequence ? section : leaf.parent)?.title ?? '', index, total: siblings.length },
    previous: neighbor(siblings[index - 1]),
    next: neighbor(siblings[index + 1]),
  }
}
