/** Local tool inputs and read projections shared by the DSH and MCP adapters. */
import { assertCorpusVersion, corpusVersionSnapshot, documentGame, documentUid,
  naturalDocumentTitle, publicStoryStageCode, publicStoryPart,
  DATA_VERSION_REF_PATTERN, dataVersionMatches } from './store.js'
import { END_FIELD_STORY_CONTENT_TYPES, readContractFromCursor, projectReadPublic } from './read.js'
import { normalizeReadArguments, parseCitation, readTargets, readTargetError } from './read-args.js'
import { dropEmptyPlaceholders } from './tool-args.js'
import { WIKI_SECTION_VALUES } from './wiki.js'

/** ---- 模型可见参数（DSH ctx.tools 的 JSON Schema 子集：无 anyOf/$defs/pattern/数值边界） ---- */

const RESOURCE_TYPES = ['story', 'character_profile', 'character_module', 'character_voice',
  'character_skin', 'operator_record', 'character_bundle', 'character_wiki', 'story_wiki',
  'character_activity_wiki', 'reviewed_wiki',
  'terra_journey', 'entity_profile', 'reference',
  'original_story', 'activity_archive', 'archive', 'knowledge', 'wiki', 'character_story',
  'timeline']

const CONTENT_TYPES = ['dialogue', 'cutscene', 'radio', 'remote_comm', 'black_screen',
  'environment_talk', 'sns_topic', 'sns_chat', 'narration', 'archive', 'knowledge']

export const stringList = (description) => ({ type: 'array', items: { type: 'string' }, description })

export const SEARCH_PARAMETERS = {
  type: 'object', additionalProperties: false,
  properties: {
    cursor: { type: 'string', description: '原样复制 page.next_cursor 并单独提交；改写查询和旧会话使用此分页链' },
    query: { type: 'string', description: '短实体名、标题或原句片段；完整研究问题用 cloud_search' },
    resource_types: { type: 'array', items: { type: 'string', enum: RESOURCE_TYPES },
      description: '资料类型；character_bundle 聚合角色资料；activity_archive 取剧本以外的官方文本：明日方舟的活动档案正文（日记、任务简报、新闻、地标、探索日志），终末地的游戏内百科、物品说明、邮件与提示；story 默认已包含它们，original_story 不含' },
    games: { type: 'array', items: { type: 'string', enum: ['arknights', 'endfield'] },
      description: '游戏范围；省略时查询全部启用游戏' },
    content_types: { type: 'array', items: { type: 'string', enum: CONTENT_TYPES },
      description: '内容形式' },
    collection_names: stringList('活动或任务等上级集合展示名'),
    character_names: stringList('资料归属角色的展示名'),
    story_names: stringList('单关/单篇剧情名，如“鳞的记忆”；活动名不要填这里，改用 activity_names'),
    activity_names: stringList('活动或主线章节名，如“昨日海”'),
    wiki_sections: { type: 'array', items: { type: 'string', enum: WIKI_SECTION_VALUES },
      description: '限定 Wiki 标签字段' },
    entity_names: stringList('只返回出现指定实体的行'),
    speakers: stringList('说话人展示名，仅匹配亲口台词；自动展开已登记别名'),
    match_mode: { type: 'string', enum: ['literal', 'regex'],
      description: '默认 literal 连续字面匹配；regex 为受限正则' },
    context_terms: { type: 'array', items: { type: 'string' },
      description: '强约束：每个词都须出现在命中行前后 3 行内（非整篇共现），最多 8 个；不确定时省略' },
    after: { type: 'object', additionalProperties: false,
      description: '原样复制 page.next_after，保留原 query 和过滤条件；切版后重新搜索',
      required: ['data_version', 'resource_type', 'title', 'position'], properties: {
        data_version: { type: 'string',
          description: '原样复制上一页返回的资料版本，可为短版本号' },
        resource_type: { type: 'string', enum: RESOURCE_TYPES },
        title: { type: 'string' },
        position: { type: 'integer' },
      } },
  },
}

export const READ_PARAMETERS = {
  type: 'object',
  properties: {
    title: { type: 'string', description: '展示标题（可省略分隔符与 Wiki 序号后缀，找不到会列出候选）；与 document_uid 互斥；可配 line、section 或 mode=document，单独提供时从第 1 行读全文' },
    document_uid: { type: 'string',
      description: '仅复制搜索返回的 doc_ 开头同名消歧定位，替代 title；不能填展示标题，标题请用 title；可配合集 mode' },
    stage_code: { type: 'string', description: '明日方舟关卡代号，如 15-17、TW-ST-1' },
    story_part: { type: 'string', enum: ['', 'before', 'after', 'story'],
      description: '空或省略=不适用；依赖 stage_code，多篇时消歧：before=行动前，after=行动后，story=幕间；单篇可省略' },
    character_name: { type: 'string', description: '角色展示名；与 record_name 或 material 配合' },
    record_name: { type: 'string', description: '干员密录名；须配 character_name，多段时加 segment' },
    segment: { type: 'integer', description: '依赖 record_name 的密录段号，从 1 开始；其他定位请省略' },
    material: { type: 'string', enum: ['', 'profile', 'module', 'voice', 'skin', 'recruitment', 'potential'],
      description: '空或省略=不适用；依赖 character_name，读官方角色资料：档案/模组/语音/时装/招聘合同/信物。两款游戏通用（终末地如 {"character_name":"管理员","material":"profile"}）；活动、组织等实体资料用搜索返回的 title 读取' },
    game: { type: 'string', enum: ['', 'arknights', 'endfield'],
      description: '空或省略=不适用；依赖 character_name+material，仅角色资料同名时限定游戏' },
    activity_name: { type: 'string', description: '明日方舟活动展示名，配 mode=activity' },
    collection_name: { type: 'string', description: '终末地任务集合展示名，配 mode=collection' },
    content_types: { type: 'array', items: { type: 'string', enum: END_FIELD_STORY_CONTENT_TYPES },
      description: '终末地集合的内容形式过滤；续页保留' },
    line: { type: 'integer', description: '上下文中心行号（around 模式，默认前后各 3 行）；mode=document 不接受 line，连续读取请用 start_line' },
    start_line: { type: 'integer', description: '连续读取的起始行号，仅配 mode=document；page.continuation 里的续页参数就是它' },
    position: { type: 'integer', description: '合集续读位置，从 page.continuation 复制' },
    mode: { type: 'string', enum: ['', 'document', 'activity', 'collection'],
      description: '空或省略=不适用；document=单篇全文，activity=活动，collection=任务集合；document_uid、关卡、密录和角色资料默认单篇全文；显式 mode=document 全文优先于合法 section，并返回提示' },
    section: { type: 'string', enum: ['', ...WIKI_SECTION_VALUES], description: '空或省略=不适用；配 title 或 document_uid 读取 Wiki 标签字段；并非每篇都有全部字段，不确定时用 mode=document；显式全文优先于合法 section，并返回提示' },
    before: { type: 'integer', description: '前文行数，默认 3，上限 100' },
    after: { type: 'integer', description: '后文行数，默认 3，上限 100' },
    cursor: { type: 'string', description: '仅兼容旧会话游标' },
    data_version: { type: 'string', description: '续页调用给出的短版本号；可省略' },
    max_lines: { type: 'integer', description: '输出行数上限，默认 100，最大 500' },
    max_chars: { type: 'integer', description: '输出字符上限，默认 12000，最大 100000' },
    citation: { type: 'string',
      description: '检索结果给出的「句柄」，形如 doc_xxxxxxxxxxxxxxxx#L123 或 #L120-135；与 title/document_uid/line 等定位参数互斥，用于回到原文某几行' },
    reuse: { type: 'boolean',
      description: '默认 true：跳过"上文已可见"的行，只返回新增行。长会话或上文被压缩/折叠后看不到原文时传 false，强制重发本页全文' },
  },
  additionalProperties: false,
}

export const TIMELINE_PARAMETERS = {
  type: 'object', additionalProperties: false,
  properties: {
    query: { type: 'string', description: '事件正文短语，最多 200 字符' },
    activity_names: { type: 'array', items: { type: 'string' }, description: '活动展示名，最多 20 项' },
    entity_names: { type: 'array', items: { type: 'string' }, description: '实体展示名，自动展开别名，最多 20 项' },
    year_start: { type: 'integer', description: '起始年份，含边界' },
    year_end: { type: 'integer', description: '结束年份，含边界' },
    source_marker: { type: 'string', description: '反查来源时复制返回的年表出处标记' },
    max_results: { type: 'integer', description: '最多返回事件数，默认 20，上限 100' },
  },
}

export function scopeSearchArguments(rawArgs, enabledGames) {
  const args = dropEmptyPlaceholders(rawArgs)
  // 先做对象校验再做幂等哈希：JSON.stringify(undefined) 返回 undefined，
  // 直接 update 会抛 TypeError，绕过本工具的 INVALID_REQUEST 错误通道。
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('搜索参数必须是对象'),
      { code: 'INVALID_REQUEST', retryable: false })
  }
  if (args.cursor != null) return args
  const requestedGames = Array.isArray(args.games) ? args.games : enabledGames
  const games = requestedGames.filter((game) => enabledGames.includes(game))
  if (!games.length) {
    throw Object.assign(new Error('请求的游戏资料库未安装或当前未启用'),
      { code: 'INVALID_REQUEST', retryable: false })
  }
  return { ...args, games }
}

/** Resolve a tool call before host-specific read coverage and intent handling. */
export async function prepareReadCall(store, rawArgs, enabledGames) {
  let { args, guidance: argumentGuidance } = normalizeReadArguments(rawArgs,
    { sections: WIKI_SECTION_VALUES })
  // A title written without its activity or chapter prefix reads the one full title it completes.
  if (typeof args?.title === 'string' && args.document_uid === undefined) {
    const exact = await store.getDocumentByTitle(args.title.trim()).catch(() => true)
    const completions = exact ? [] : store.suffixTitleMatches?.(args.title) ?? []
    if (completions.length === 1) {
      argumentGuidance = [argumentGuidance, `标题补全：“${args.title.trim()}”不是完整标题，唯一匹配“${completions[0]}”，已按它读取。`].filter(Boolean).join('\n')
      args = { ...args, title: completions[0] }
    }
  }
  const snapshot = corpusVersionSnapshot(store)
  let contract
  try {
    contract = await modelReadToContract(args, store, enabledGames)
    assertCorpusVersion(store, snapshot)
    const inferred = contractNotes.get(contract)
    if (inferred) argumentGuidance = [argumentGuidance, inferred].filter(Boolean).join('\n')
  } catch (error) {
    assertCorpusVersion(store, snapshot)
    throw Object.assign(new Error(error.message),
      { code: error.code || 'INVALID_REQUEST', retryable: error.retryable ?? false })
  }
  if (contract.expected_data_version !== undefined) {
    if (!dataVersionMatches(contract.expected_data_version, store.dataVersion)) {
      throw Object.assign(new Error('续页所属资料版本与当前激活版本不一致，请重新读取'),
        { code: 'PACKAGE_VERSION_MISMATCH', retryable: true })
    }
    contract.expected_data_version = store.dataVersion
  }
  return { args, contract, argumentGuidance, snapshot }
}

/** 保留 UI 重放所需的稳定文档定位；renderRead 不把该字段送给模型。 */
export function projectReadToolValue(response, store) {
  const projected = projectReadPublic(response)
  const continuation = projected.page?.continuation
  if (continuation?.mode === 'document') {
    if (!continuation.stage_code && !continuation.record_name && !continuation.material
        && store.requiresDocumentUid?.(response.document?.document_id)) {
      projected.page.continuation = {
        document_uid: documentUid(response.document.document_id), mode: 'document',
        start_line: continuation.start_line, data_version: continuation.data_version,
      }
    }
    const uniqueStage = continuation.stage_code && continuation.story_part
      && store.hasUniqueStoryStage(response.document?.document_id)
    const uniqueRecord = continuation.record_name
      && store.hasUniqueOperatorRecord(response.document?.document_id)
    const uniqueMaterial = continuation.material
      && store.hasUniqueCharacterMaterial(response.document?.document_id)
    if (!projected.page.continuation.document_uid
        && (continuation.stage_code || continuation.record_name || continuation.material)
        && !uniqueStage && !uniqueRecord && !uniqueMaterial) {
      projected.page.continuation = {
        title: projected.primary.title, mode: 'document', start_line: continuation.start_line,
        data_version: continuation.data_version,
      }
    }
  }
  const sources = new Map()
  for (const source of response.stream?.sources || []) {
    if (source?.document_id) sources.set(String(source.document_id), { ...source })
  }
  for (const line of response.content?.format === 'lines' ? response.content.lines || [] : []) {
    const documentId = String(line.document_id || response.document?.document_id || '')
    if (!documentId) continue
    const location = store.documents.get(documentId)?.document || {}
    const current = sources.get(documentId) || {
      document_id: documentId,
      document_uid: documentUid(documentId),
      title: String(line.document_title || naturalDocumentTitle(location) || projected.primary?.title || ''),
      line_start: Number(line.line_number), line_end: Number(line.line_number),
    }
    current.line_start = Math.min(current.line_start, Number(line.line_number))
    current.line_end = Math.max(current.line_end, Number(line.line_number))
    sources.set(documentId, current)
  }
  if (!sources.size && response.document?.document_id) {
    sources.set(response.document.document_id, {
      document_id: String(response.document.document_id),
      document_uid: documentUid(response.document.document_id),
      title: String(projected.primary?.title || naturalDocumentTitle(response.document)),
      line_start: Number(projected.primary?.selection?.line_start || 1),
      line_end: Number(projected.primary?.selection?.line_end || 1),
    })
  }
  const allSources = [...sources.values()]
  return { ...projected, presentation: {
    document_id: String(response.document?.document_id ?? ''),
    data_version: String(response.data_version ?? ''),
    sources: allSources.slice(0, 128),
    sources_truncated: allSources.length > 128,
  } }
}

/** ---- 模型扁平参数 → 版本化 wire contract ---- */

/** corpus_read：将模型使用的自然定位器转换为版本化读取契约。 */
/** modelReadToContract 推断出的默认值说明；契约对象本身不允许携带额外字段。 */
const contractNotes = new WeakMap()

function withContractNote(contract, notes) {
  if (notes.length) contractNotes.set(contract, notes.join('\n'))
  return contract
}

/**
 * 明日方舟“活动”（activity_name）与终末地“任务集合”（collection_name）是同一种连续
 * 阅读入口，只是两款游戏的叫法不同。字段填反时，若名称只在另一款游戏中存在，就按
 * 实际资料改道并说明，而不是报“找不到”。
 */
function streamExists(lookup) {
  try { return lookup().length > 0 } catch { return true }
}
function rerouteStreamLocator(args, store, enabledGames, notes) {
  const swap = (from, to, mode, game) => {
    const name = String(args[from] ?? '').trim()
    if (!name || args[to] !== undefined || args.document_uid !== undefined || !enabledGames.includes(game)) return null
    const own = from === 'activity_name'
      ? enabledGames.includes('arknights') && streamExists(() => store.activityStoryDocuments({ activityName: name }))
      : enabledGames.includes('endfield') && streamExists(() => store.endfieldCollectionDocuments({ collectionName: name }))
    if (own) return null
    const other = to === 'collection_name'
      ? streamExists(() => store.endfieldCollectionDocuments({ collectionName: name }))
      : streamExists(() => store.activityStoryDocuments({ activityName: name }))
    if (!other) return null
    const { [from]: _drop, ...rest } = args
    notes.push(`定位改道：“${name}”是${game === 'endfield' ? '终末地任务集合' : '明日方舟活动'}，已按 ${to}+mode="${mode}" 读取。`)
    return { ...rest, [to]: name, ...(args.mode !== undefined ? { mode } : {}) }
  }
  return swap('activity_name', 'collection_name', 'collection', 'endfield')
    || swap('collection_name', 'activity_name', 'activity', 'arknights')
    || args
}

async function modelReadToContract(args = {}, store, enabledGames = ['arknights', 'endfield']) {
  const notes = []
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw Object.assign(new Error('读取参数必须是对象'), { code: 'INVALID_REQUEST' })
  }
  let expectedDataVersion
  if (args.data_version !== undefined) {
    expectedDataVersion = String(args.data_version)
    if (!DATA_VERSION_REF_PATTERN.test(expectedDataVersion)) {
      throw Object.assign(new Error('data_version 必须是续页结果给出的资料版本（至少 8 位小写十六进制，可省略）'),
        { code: 'INVALID_REQUEST' })
    }
  }
  const requireEnabled = (found) => {
    if (!found) return
    const game = documentGame(found.record.document)
    if (!enabledGames.includes(game)) {
      throw Object.assign(new Error(`当前未启用${game === 'endfield' ? '终末地' : '明日方舟'}资料`),
        { code: 'INVALID_REQUEST' })
    }
  }
  if (args.cursor !== undefined) {
    const allowed = new Set(['cursor', 'title', 'stage_code', 'story_part', 'mode',
      'max_lines', 'max_chars', 'data_version'])
    if (Object.keys(args).some((key) => !allowed.has(key))) {
      throw Object.assign(new Error('旧 cursor 只能附带定位器、mode=document、max_lines/max_chars'),
        { code: 'INVALID_REQUEST' })
    }
    const restored = readContractFromCursor(args.cursor)
    const restoredRecord = await store.getDocument(restored.locator.document_id)
    if (!restoredRecord) {
      throw Object.assign(new Error('cursor 指向的资料不存在'), { code: 'CURSOR_INVALID' })
    }
    requireEnabled(restoredRecord)
    if (args.mode !== undefined && args.mode !== 'document') {
      throw Object.assign(new Error('旧 cursor 只兼容 mode=document'), { code: 'INVALID_REQUEST' })
    }
    const hasCursorStageLocator = args.stage_code !== undefined || args.story_part !== undefined
    if (args.title !== undefined && hasCursorStageLocator) {
      throw Object.assign(new Error('title 与 stage_code/story_part 是两种定位方式，不能同时提供'),
        { code: 'INVALID_REQUEST' })
    }
    if (args.title !== undefined) {
      const record = await store.getDocumentByTitle(String(args.title).trim())
      if (!record || record.record.document.document_id !== restored.locator.document_id) {
        throw Object.assign(new Error('title 与 cursor 指向的资料不一致；请使用 cursor 对应的完整标题'),
          { code: 'INVALID_REQUEST' })
      }
    }
    if (hasCursorStageLocator) {
      if (!enabledGames.includes('arknights')) {
        throw Object.assign(new Error('关卡代号定位仅用于明日方舟，但当前未启用明日方舟资料'),
          { code: 'INVALID_REQUEST' })
      }
      const stageCode = publicStoryStageCode(args.stage_code, { relaxedInput: true })
      const storyPart = args.story_part === undefined ? '' : publicStoryPart(args.story_part)
      if (!stageCode || (args.story_part !== undefined && !storyPart)) {
        throw Object.assign(new Error('旧 cursor 使用关卡定位时必须提供有效的 stage_code/story_part'),
          { code: 'INVALID_REQUEST' })
      }
      const record = await store.getDocumentByStoryStage(stageCode, storyPart)
      if (!record || record.record.document.document_id !== restored.locator.document_id) {
        throw Object.assign(new Error('stage_code/story_part 与 cursor 指向的资料不一致'),
          { code: 'INVALID_REQUEST' })
      }
    }
    return { ...restored,
      ...(expectedDataVersion ? { expected_data_version: expectedDataVersion } : {}), limits: {
      ...restored.limits,
      ...(args.max_lines !== undefined ? { max_lines: args.max_lines } : {}),
      ...(args.max_chars !== undefined ? { max_chars: args.max_chars } : {}),
    } }
  }
  const allowed = new Set(['title', 'document_uid', 'stage_code', 'story_part', 'character_name', 'record_name',
    'segment', 'material', 'game', 'activity_name', 'collection_name', 'content_types',
    'line', 'start_line', 'position', 'mode', 'section', 'before', 'after', 'max_lines', 'max_chars',
    'reuse', 'citation', 'data_version'])
  const unsupported = Object.keys(args).filter((key) => !allowed.has(key))
  if (unsupported.length) {
    throw Object.assign(new Error(`corpus_read 不支持参数 ${unsupported.join('、')}；可用参数：${[...allowed].join('、')}。`), { code: 'INVALID_REQUEST' })
  }
  args = rerouteStreamLocator(args, store, enabledGames, notes)

  // 句柄是检索结果发出的重新取用凭据：展开成 document_uid + 起始行 + 行数，
  // 不让 Agent 为了拿 uid 先跑一次搜索。
  if (args.citation !== undefined) {
    const parsed = parseCitation(args.citation)
    if (!parsed) {
      throw Object.assign(new Error(
        'citation 格式应为 doc_<16位定位>#L<行号> 或 doc_<16位定位>#L<起始行>-<结束行>；请原样复制检索结果里的「句柄」。',
      ), { code: 'INVALID_REQUEST' })
    }
    const conflicts = ['title', 'document_uid', 'line', 'start_line', 'stage_code', 'story_part',
      'activity_name', 'collection_name', 'character_name', 'record_name', 'material']
      .filter((key) => args[key] !== undefined)
    if (conflicts.length) {
      throw Object.assign(new Error(
        `citation 已包含篇章与行号，不能再与 ${conflicts.join('、')} 同时提交。`,
      ), { code: 'INVALID_REQUEST' })
    }
    delete args.citation
    args.document_uid = parsed.documentUid
    args.mode = 'document'
    args.start_line = parsed.startLine
    args.max_lines = parsed.endLine - parsed.startLine + 1
  }

  const hasTitle = args.title !== undefined
  const hasDocumentUid = args.document_uid !== undefined
  const hasStageLocator = args.stage_code !== undefined
  const hasRecordLocator = args.record_name !== undefined
  const hasMaterialLocator = args.character_name !== undefined && args.material !== undefined
  const hasActivityLocator = args.activity_name !== undefined
  const hasCollectionLocator = args.collection_name !== undefined
  const locatorCount = readTargets(args).length
  if (locatorCount !== 1) {
    throw Object.assign(new Error(readTargetError(args)), { code: 'INVALID_REQUEST' })
  }
  if (args.story_part !== undefined && !hasStageLocator) {
    throw Object.assign(new Error('附属参数 story_part 依赖 stage_code；关卡读取请仅提交 {"stage_code":"15-17","story_part":"after"}，其他定位请省略 story_part'),
      { code: 'INVALID_REQUEST' })
  }
  if (args.segment !== undefined && !hasRecordLocator) {
    throw Object.assign(new Error('附属参数 segment 依赖 record_name；密录读取请仅提交 {"character_name":"角色名","record_name":"密录名","segment":1}，其他定位请省略 segment'),
      { code: 'INVALID_REQUEST' })
  }
  if (args.material !== undefined && args.character_name === undefined) {
    throw Object.assign(new Error('附属参数 material 依赖 character_name；角色资料读取请仅提交 {"character_name":"角色名","material":"profile"}，其他定位请省略 material'),
      { code: 'INVALID_REQUEST' })
  }
  // Validate before either the single-document or collection lookup, so a
  // display title in this field is not mistaken for missing corpus data.
  if (hasDocumentUid && (typeof args.document_uid !== 'string'
      || !/^doc_[A-Za-z0-9_-]{16}$/u.test(args.document_uid.trim()))) {
    throw Object.assign(new Error(
      'document_uid 必须是检索结果返回的 doc_ 定位（doc_ 后为 16 位字母、数字、_ 或 -），不能填写展示标题；展示标题请改填 title，例如 {"title":"完整展示标题","mode":"document"}。不要同时提交 title 和 document_uid。',
    ), { code: 'INVALID_REQUEST' })
  }
  if (args.character_name !== undefined && !hasRecordLocator && !hasMaterialLocator) {
    throw Object.assign(new Error('character_name 必须与 record_name 或 material 配合'),
      { code: 'INVALID_REQUEST' })
  }
  if (args.game !== undefined && !hasMaterialLocator) {
    throw Object.assign(new Error('game 只用于角色资料定位'), { code: 'INVALID_REQUEST' })
  }
  if (hasMaterialLocator && !['profile', 'module', 'voice', 'skin', 'recruitment', 'potential']
    .includes(args.material)) {
    throw Object.assign(new Error('material 仅支持 profile/module/voice/skin/recruitment/potential'),
      { code: 'INVALID_REQUEST' })
  }
  if (args.game !== undefined && !['arknights', 'endfield'].includes(args.game)) {
    throw Object.assign(new Error('game 仅支持 arknights 或 endfield'), { code: 'INVALID_REQUEST' })
  }
  const uidStreamMode = hasDocumentUid && (args.mode === 'activity' || args.mode === 'collection')
  if (args.content_types !== undefined && !(hasCollectionLocator || (hasDocumentUid && args.mode === 'collection'))) {
    throw Object.assign(new Error('content_types 只用于终末地 collection_name 连续阅读'),
      { code: 'INVALID_REQUEST' })
  }
  if (args.position !== undefined && !hasActivityLocator && !hasCollectionLocator && !uidStreamMode) {
    throw Object.assign(new Error('position 只用于活动或任务集合续读'), { code: 'INVALID_REQUEST' })
  }

  if (hasActivityLocator || hasCollectionLocator || uidStreamMode) {
    const expectedMode = hasActivityLocator ? 'activity'
      : hasCollectionLocator ? 'collection' : args.mode
    if (args.mode !== undefined && args.mode !== expectedMode) {
      if (uidStreamMode || args.mode !== (expectedMode === 'activity' ? 'collection' : 'activity')) {
        throw Object.assign(new Error(`${hasActivityLocator ? 'activity_name' : 'collection_name'} 必须使用 mode="${expectedMode}"`),
          { code: 'INVALID_REQUEST' })
      }
      notes.push(`读取方式：${hasActivityLocator ? 'activity_name' : 'collection_name'} 对应 mode="${expectedMode}"，已自动改用。`)
    }
    if (args.line !== undefined || args.section !== undefined || args.before !== undefined
        || args.after !== undefined) {
      throw Object.assign(new Error('活动/任务连续阅读不能与 line、section、before 或 after 同用'),
        { code: 'INVALID_REQUEST' })
    }
    const requiredGame = expectedMode === 'activity' ? 'arknights' : 'endfield'
    if (!enabledGames.includes(requiredGame)) {
      throw Object.assign(new Error(`当前未启用${requiredGame === 'arknights' ? '明日方舟' : '终末地'}资料`),
        { code: 'INVALID_REQUEST' })
    }
    const name = String(hasActivityLocator ? args.activity_name : args.collection_name || '').trim()
    let anchorDocumentId = ''
    if (hasDocumentUid) {
      const anchor = await store.getDocumentByUid(String(args.document_uid || '').trim())
      if (!anchor) throw Object.assign(new Error('document_uid 对应的资料不存在'),
        { code: 'DOCUMENT_NOT_FOUND' })
      requireEnabled(anchor)
      if (documentGame(anchor.record.document) !== requiredGame) {
        throw Object.assign(new Error(`该 document_uid 不属于${requiredGame === 'endfield' ? '终末地任务' : '明日方舟活动'}资料`),
          { code: 'INVALID_REQUEST' })
      }
      anchorDocumentId = anchor.record.document.document_id
    } else if (!name) {
      throw Object.assign(new Error('活动/任务集合名称不能为空'), { code: 'INVALID_REQUEST' })
    }
    // 在进入执行层前先做一次歧义检查，让工具调用直接给出可操作的错误。
    try {
      const docs = hasActivityLocator
        ? store.activityStoryDocuments({ activityName: name })
        : expectedMode === 'activity'
          ? store.activityStoryDocuments({ anchorDocumentId })
          : store.endfieldCollectionDocuments({ collectionName: name, anchorDocumentId,
              contentTypes: Array.isArray(args.content_types) ? args.content_types : [] })
      if (!docs.length) throw Object.assign(new Error(
        `本地资料包中找不到${expectedMode === 'activity' ? '活动' : '终末地集合'}${name ? `“${name}”` : ''}的剧情原文`,
      ), { code: 'DOCUMENT_NOT_FOUND' })
    } catch (error) {
      throw Object.assign(new Error(error.message), { code: error.code || 'DOCUMENT_AMBIGUOUS' })
    }
    return withContractNote({
      locator: hasDocumentUid ? { document_uid: String(args.document_uid).trim() }
        : { [hasActivityLocator ? 'activity_name' : 'collection_name']: name },
      selection: { mode: expectedMode, cursor: null,
        ...(args.position !== undefined ? { start_position: args.position } : {}),
        ...(args.content_types !== undefined ? { content_types: args.content_types } : {}) },
      ...(expectedDataVersion ? { expected_data_version: expectedDataVersion } : {}),
      limits: { ...(args.max_lines !== undefined ? { max_lines: args.max_lines } : {}),
        ...(args.max_chars !== undefined ? { max_chars: args.max_chars } : {}) },
    }, notes)
  }

  let locator
  if (hasStageLocator) {
    if (!enabledGames.includes('arknights')) {
      throw Object.assign(new Error('关卡代号定位仅用于明日方舟，但当前未启用明日方舟资料'),
        { code: 'INVALID_REQUEST' })
    }
    const stageCode = publicStoryStageCode(args.stage_code, { relaxedInput: true })
    const storyPart = args.story_part === undefined ? '' : publicStoryPart(args.story_part)
    if (!stageCode) {
      throw Object.assign(new Error('stage_code 必须是有效的明日方舟关卡代号，如 15-17、GT-3 或 BB-7'),
        { code: 'INVALID_REQUEST' })
    }
    if (args.story_part !== undefined && !storyPart) {
      throw Object.assign(new Error('story_part 仅支持 before（行动前）、after（行动后）或 story（纯剧情/幕间）'),
        { code: 'INVALID_REQUEST' })
    }
    if (args.section !== undefined) {
      throw Object.assign(new Error('关卡代号定位只读取官方剧情原文，不能与 Wiki section 同用'),
        { code: 'INVALID_REQUEST' })
    }
    let record
    try {
      record = await store.getDocumentByStoryStage(stageCode, storyPart)
    } catch (error) {
      // 同一关卡有行动前/行动后两篇时，未指定 story_part 默认先读行动前，
      // 并提示另一篇的读法，而不是直接报错让调用方重试。
      let fallback = null
      if (!storyPart && error.code === 'DOCUMENT_AMBIGUOUS') {
        for (const part of ['before', 'story', 'after']) {
          try {
            fallback = await store.getDocumentByStoryStage(stageCode, part)
          } catch {
            fallback = null
          }
          if (fallback) {
            const others = []
            for (const other of ['before', 'after', 'story'].filter((item) => item !== part)) {
              try {
                if (await store.getDocumentByStoryStage(stageCode, other)) others.push(other)
              } catch { /* 其余部分仍有歧义时不提示 */ }
            }
            const labels = { before: '行动前', after: '行动后', story: '纯剧情/幕间' }
            notes.push(`关卡定位：${stageCode} 有多篇剧情，未指定 story_part，已默认读取${labels[part]}。`
              + (others.length ? `另有${others.map((item) => `${labels[item]}（story_part="${item}"）`).join('、')}。` : ''))
            break
          }
        }
      }
      if (!fallback) {
        throw Object.assign(new Error(error.message),
          { code: error.code || 'DOCUMENT_AMBIGUOUS' })
      }
      record = fallback
    }
    if (!record) {
      // 关卡存在但请求的那部分不存在时，先说清这个关卡究竟有哪几篇；
      // 只有一篇时直接返回那篇并注明，别让调用方对着「找不到」猜。
      const labels = { before: '行动前', after: '行动后', story: '纯剧情/幕间' }
      const available = []
      for (const part of ['before', 'after', 'story']) {
        try {
          const found = await store.getDocumentByStoryStage(stageCode, part)
          if (found) available.push({ part, record: found })
        } catch { /* 该部分不存在 */ }
      }
      if (storyPart && available.length === 1 && available[0].part !== storyPart) {
        record = available[0].record
        notes.push(`关卡定位：${stageCode} 没有${labels[storyPart]}，只有${labels[available[0].part]}，已返回这一篇。`)
      } else {
        const partLabel = storyPart ? `的${labels[storyPart]}剧情` : '剧情'
        const hint = available.length
          ? `（该关卡现有：${available.map((item) => labels[item.part]).join('、')}）`
          : '（资料包内没有这个关卡代号）'
        throw Object.assign(new Error(
          `本地资料包中找不到关卡 ${stageCode}${partLabel}${hint}`,
        ), { code: 'DOCUMENT_NOT_FOUND' })
      }
    }
    requireEnabled(record)
    locator = { document_id: record.record.document.document_id }
  } else if (hasRecordLocator) {
    if (!enabledGames.includes('arknights')) {
      throw Object.assign(new Error('干员密录定位仅用于明日方舟，但当前未启用明日方舟资料'),
        { code: 'INVALID_REQUEST' })
    }
    const characterName = String(args.character_name ?? '').trim()
    const recordName = String(args.record_name ?? '').trim()
    if (!characterName || !recordName) {
      throw Object.assign(new Error('干员密录定位必须同时提供 character_name 和 record_name'),
        { code: 'INVALID_REQUEST' })
    }
    if (args.segment !== undefined && (!Number.isInteger(args.segment) || args.segment < 1)) {
      throw Object.assign(new Error('segment 必须是从 1 开始的整数'), { code: 'INVALID_REQUEST' })
    }
    let record
    try {
      record = await store.getOperatorRecord(characterName, recordName, args.segment)
    } catch (error) {
      throw Object.assign(new Error(error.message), { code: error.code || 'DOCUMENT_AMBIGUOUS' })
    }
    if (!record) throw Object.assign(new Error(
      `本地资料包中找不到干员“${characterName}”的密录“${recordName}”${args.segment ? `第 ${args.segment} 段` : ''}`,
    ), { code: 'DOCUMENT_NOT_FOUND' })
    locator = { document_id: record.record.document.document_id }
  } else if (hasMaterialLocator) {
    const characterName = String(args.character_name ?? '').trim()
    if (!characterName) throw Object.assign(new Error('角色资料定位必须提供 character_name'),
      { code: 'INVALID_REQUEST' })
    const requestedGames = args.game ? [args.game] : enabledGames
    if (requestedGames.some((game) => !enabledGames.includes(game))) {
      throw Object.assign(new Error('指定的角色资料模块当前未启用'), { code: 'INVALID_REQUEST' })
    }
    let record
    try {
      record = await store.getCharacterMaterial(characterName, args.material, requestedGames)
    } catch (error) {
      throw Object.assign(new Error(error.message), { code: error.code || 'DOCUMENT_AMBIGUOUS' })
    }
    if (!record) throw Object.assign(new Error(
      `本地资料包中找不到角色“${characterName}”的 ${args.material} 资料`,
    ), { code: 'DOCUMENT_NOT_FOUND' })
    requireEnabled(record)
    locator = { document_id: record.record.document.document_id }
  } else if (hasDocumentUid) {
    const uid = String(args.document_uid || '').trim()
    const record = await store.getDocumentByUid(uid)
    if (!record) throw Object.assign(new Error(`本地资料包中找不到 document_uid=${uid}`),
      { code: 'DOCUMENT_NOT_FOUND' })
    requireEnabled(record)
    locator = { document_uid: uid }
  } else {
    const title = String(args.title ?? '').trim()
    if (!title) throw Object.assign(new Error('title 不能为空'), { code: 'INVALID_REQUEST' })
    const record = await store.getDocumentByTitle(title)
    requireEnabled(record)
    if (record) {
      const resolvedTitle = naturalDocumentTitle(record.record.document)
      const exact = (store.naturalTitleIndex?.get(title)?.length || store.titleIndex?.get(title)?.length)
      if (!exact && resolvedTitle && resolvedTitle !== title) {
        notes.push(`标题匹配：未找到完全一致的标题，已按宽松匹配读取《${resolvedTitle}》。`)
      }
    }
    locator = { display_title: title }
  }
  const section = String(args.section ?? '').trim()
  if (section && !hasTitle && !hasDocumentUid) {
    throw Object.assign(new Error('section 只能与 title 或 document_uid 定位器一起使用'), { code: 'INVALID_REQUEST' })
  }
  const naturalDocumentLocator = hasDocumentUid || hasStageLocator || hasRecordLocator || hasMaterialLocator
  // 只给 title 时默认从头读全文（受 max_lines/max_chars 限制并给出续页），
  // 与关卡/密录/角色资料等其他直达定位保持一致。
  const mode = args.mode || (section ? 'section' : Number.isInteger(args.line) ? 'around'
    : naturalDocumentLocator || hasTitle ? 'document' : '')
  if (!mode) throw Object.assign(new Error(
    '请提供 line、section 或 mode="document"；max_lines/max_chars 只限制输出量，不能代替读取方式',
  ), { code: 'INVALID_REQUEST' })
  if (!['around', 'section', 'document'].includes(mode)) {
    throw Object.assign(new Error('mode 仅支持 document；line/section 会自动选择模式'),
      { code: 'INVALID_REQUEST' })
  }
  if (mode === 'around' && !Number.isInteger(args.line)) {
    throw Object.assign(new Error('around 模式必须提供整数 line'), { code: 'INVALID_REQUEST' })
  }
  if (mode === 'section' && !section) {
    throw Object.assign(new Error('section 模式必须提供 section'), { code: 'INVALID_REQUEST' })
  }
  if (section && mode !== 'section') {
    throw Object.assign(new Error('section 只能与 mode=section 一起使用'), { code: 'INVALID_REQUEST' })
  }
  // line 只表示"中心行"（around ±3）。它与全文起点共用过同一字段，导致照着续读提示
  // 传 line 时落回 ±3 窗口、永远前进不到下一页；这里把歧义变成显式失败。
  // 例外：line=1 与"从第 1 行读起"同义，是客户端补齐默认值时常见的无害占位，放行。
  if (mode === 'document' && args.line !== undefined && Number(args.line) > 1) {
    throw Object.assign(new Error(
      'mode="document" 不接受 line（line 是上下文中心行号，around 模式默认前后各 3 行）。'
      + `连续读取请改用 start_line，例如 ${JSON.stringify({ start_line: args.line, mode: 'document' })}。`,
    ), { code: 'INVALID_REQUEST' })
  }
  if (mode !== 'document' && args.start_line !== undefined) {
    throw Object.assign(new Error(
      'start_line 只用于 mode="document" 的连续读取；查看某一行上下文请改用 line（around 模式）。',
    ), { code: 'INVALID_REQUEST' })
  }
  const selection = mode === 'document'
    ? { mode, cursor: null, ...(args.start_line !== undefined ? { start_line: args.start_line } : {}) }
    : mode === 'section'
          ? { mode, section }
        : { mode: 'around', center_line: args.line,
          ...(args.before !== undefined ? { before_lines: args.before } : {}),
          ...(args.after !== undefined ? { after_lines: args.after } : {}) }
  return withContractNote({
    locator, selection,
    ...(expectedDataVersion ? { expected_data_version: expectedDataVersion } : {}),
    limits: { ...(args.max_lines !== undefined ? { max_lines: args.max_lines } : {}),
      ...(args.max_chars !== undefined ? { max_chars: args.max_chars } : {}) },
  }, notes)
}
