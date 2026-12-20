/**
 * prts-terrarchive：PRTS.chat 联合语料检索工具的 deepseek-harness 插件。
 *
 * 不经 defineTool（避免与宿主 dsh-tools 版本漂移），直接向
 * ctx.tools 注册原始 ToolDefinition。模型使用扁平参数（title 或关卡代号 + 行动前后
 * corpus_read、anyOf 拆为 execute 内跨字段校验），执行层再落实版本化契约。
 *
 * 工具集：
 *   corpus_search   grep 风格本地语料搜索/目录（literal/受限 regex）
 *   corpus_read     按关卡代号 + 行动前后或完整标题直读原文（不自动夹带伴随资料）
 *   corpus_i18n     官方本地化原文查询（明日方舟剧情 / 终末地）
 *   timeline_search 活动时间线检索（别名裂变 / 年份交集 / 出处标记反查）
 *   cloud_search    云端组合语义检索（需 cloud.baseUrl 配置）
 *   cloud_inspect   云端检索状态复查（request_id 由运行时注入）
 *
 * 加载方式（任选其一）：
 *   1) bundle：dsh plugin --profile <name> add /path/to/agent-dsh
 *   2) overlay：dsh web --patch ./agent-dsh/cordis.patch.yml（需可被 Node 解析）
 *
 * 配置（cordis.patch.yml 行内 config）：
 *   releasesDir      资料包 releases 目录（默认 $DSH_HOME/prts-corpus/releases）
 *   cacheShards      分片 LRU 缓存大小（默认 24）
 *   download         { order, siteBaseUrl } 设置页字节源；可信元数据固定来自 PRTS.chat
 *   cloud            { baseUrl, game, userId, token, timeoutMs }；game 默认 all（双游戏）
 *   boardLibrary     'shared'（默认，所有会话共用一个调查板库）或 'scoped'（按宿主服务
 *                    prtsSessionScope.scopeOf(sessionId) 返回的归属分开板库，用于多用户部署）
 */

import { isAbsolute, join, parse, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { assertCorpusVersion, corpusVersionSnapshot,
  CorpusStore, documentGame, documentUid, naturalDocumentTitle, publicStoryStageCode,
  publicStoryPart, DATA_VERSION_REF_PATTERN, dataVersionMatches } from './store.js'
import { readCurrentReleasePointer } from './installer.js'
import { watchCurrentRelease } from './release-watch.js'
import { END_FIELD_STORY_CONTENT_TYPES, executeRead, readContractFromCursor,
  normalizeReadRequest, projectReadPublic, renderRead } from './read.js'
import { executeSearch, renderSearch, warmNearMissIndex } from './search.js'
import { executeNavigation, NAVIGATION_DESCRIPTION, NAVIGATION_PARAMETERS, renderNavigation } from './navigation.js'
import { executeI18n, I18N_DESCRIPTION, I18N_PARAMETERS, I18N_OUTPUT_SCHEMA, renderI18n } from './i18n.js'
import { executeTimelineSearch, renderTimeline } from './timeline.js'
import { AnonymousSessionProvider, CloudRetrievalClient, StaticTokenProvider,
  createAgentCloudClientRegistry,
  cloudFaultError, readOrCreateClientId } from './cloud.js'
import { dropEmptyPlaceholders } from './tool-args.js'
import { formatCitation, normalizeReadArguments, parseCitation, readTargets,
  readTargetError, withReadGuidance } from './read-args.js'
import { createSharedState } from './state.js'
import { applyUi, buildApi } from './ui.js'
import { createApiWorkerPool } from './api-workers.js'
import { acquireInvestigationStore, legacySessionsFromStorageDir } from './investigation-store.js'
import { mountInvestigationTools } from './investigation-tools.js'
import { mountWebGuidance } from './web-guidance.js'
import { attachLocalSourceMappings } from './source-map.js'
import { projectCloudInspect, projectCloudSearch } from './cloud-projection.js'
import { coveredRead, createEvidenceStateRegistry,
  planReadCoverage, rememberCloudMappings, rememberRead,
  rememberSearchCandidates, replayCoveredRead, resolveReadWindow,
  reuseReadCoverage, visibleToolResults } from './evidence-state.js'
import { applyEntityRecognition, prepareEntityRecognition } from './entity-recognizer.js'
import { attachRetravelerRelations } from './entity-routing.js'
import { WIKI_SECTION_VALUES } from './wiki.js'
import { archivePresentationMeta, cloudArchivePresentation, localArchivePresentation,
  rememberArchivePresentation, timelineArchivePresentation } from './archive-presentation.js'

/** Cordis 插件名（Loader 诊断用，与 Node 包名 prts-terrarchive 相互独立）。 */
export const name = 'prts-corpus'

/** 同一 Host 进程中，host 常驻实例与会话 preset 共用一份大型索引。 */
const storesByDirectory = new Map()

const LOCAL_CORPUS_MISSING_MESSAGE =
  '本地数据包暂未安装，请提醒用户前往“设置 → 插件 → PRTS 语料”安装。'

function sameFilesystemPath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase() : left === right
}

function filesystemAncestorOrSame(parent, child) {
  const normalizedParent = process.platform === 'win32' ? parent.toLowerCase() : parent
  const normalizedChild = process.platform === 'win32' ? child.toLowerCase() : child
  return normalizedChild === normalizedParent
    || normalizedChild.startsWith(`${normalizedParent.replace(/[\\/]$/u, '')}${process.platform === 'win32' ? '\\' : '/'}`)
}

async function resolveSafeReleasesDirectory(path, dshHome) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const actual = await realpath(path)
  const forbidden = []
  for (const entry of [parse(actual).root, homedir(), dshHome, process.cwd(), tmpdir()]) {
    const resolved = resolve(entry)
    forbidden.push(await realpath(resolved).catch(() => resolved))
  }
  // 不仅拒绝这些目录本身，也拒绝它们的祖先（例如 /home）：否则一个合法
  // releaseId 仍可能把宿主家目录变成 UI 递归删除的候选目标。
  if (forbidden.some((entry) => sameFilesystemPath(actual, entry)
      || filesystemAncestorOrSame(actual, entry))) {
    throw Object.assign(new Error(`releasesDir 不能指向宽目录：${actual}`), {
      code: 'INVALID_CONFIG',
    })
  }
  return actual
}

/** Convert local release/index failures into one actionable model-facing error. */
async function requireLocalCorpus(store) {
  try {
    await store.ready()
    // 别名索引要扫描全部实体资料，放在后台预热，零命中提示才不会拖慢检索。
    warmNearMissIndex(store)
  } catch (error) {
    throw Object.assign(new Error(LOCAL_CORPUS_MISSING_MESSAGE), {
      code: 'CORPUS_NOT_INSTALLED', retryable: false, cause: error,
    })
  }
}

const READ_DESCRIPTION = '读取 PRTS.chat 本地资料，支持行号上下文、Wiki 字段和单篇/合集连续阅读。只选一种主定位方式；续页原样提交 page.continuation。最小 UID 全文调用：{"document_uid":"检索返回的 doc_ 定位","mode":"document"}；不要填写不适用的附属参数。'

const SEARCH_DESCRIPTION = '搜索 PRTS.chat 本地语料，返回按文档归并的命中行及上下各一行；省略 query 可列目录。过滤数组内 OR、字段间 AND。终末地版本、最新主线与章节顺序先用 corpus_navigate 定位。'

const TIMELINE_DESCRIPTION = '检索明日方舟活动时间线（PRTS Wiki《泰拉年表》），返回年份、事件与可反查的出处标记。'

const CLOUD_SEARCH_DESCRIPTION = '用自然语言检索 PRTS.chat 云端图谱、档案、原文、Wiki 和时间线。返回的「可读取原文」定位可交给 corpus_read 核验。'

const CLOUD_INSPECT_DESCRIPTION = '读取最近一次云端检索的回答材料、候选或诊断记录；request_id 由运行时注入。'

const TOOL_GAME_LABELS = Object.freeze({ arknights: '明日方舟', endfield: '终末地' })

function compactToolTitle(value, maximum = 48) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ').trim()
  return text.length > maximum ? `${text.slice(0, maximum - 1)}…` : text
}

function presentedGames(args, enabledGames) {
  const requested = Array.isArray(args?.games) ? args.games : enabledGames
  const labels = [...new Set(requested)].map((game) => TOOL_GAME_LABELS[game]).filter(Boolean)
  return labels.join(' + ') || '未指定资料库'
}

function searchCallView(location, args, enabledGames) {
  const query = compactToolTitle(args?.query)
  const scope = presentedGames(args, enabledGames)
  return { card: 'generic', title: `搜索 ${location} · ${scope}${query ? ` · ${query}` : ''}`,
    kind: 'search', ...(query ? { rawInput: query } : {}) }
}

function readCallView(args, enabledGames) {
  let games = enabledGames
  if (args?.stage_code || args?.record_name || args?.material) games = ['arknights']
  else if (args?.collection_name) games = ['endfield']
  const target = compactToolTitle(args?.title || args?.stage_code || args?.record_name
    || args?.character_name || args?.collection_name || args?.document_uid || '资料')
  return { card: 'generic', title: `读取 PRTS 本地原文 · ${presentedGames({ games }, enabledGames)} · ${target}`,
    kind: 'read', rawInput: target }
}

/** ---- 模型可见参数（DSH ctx.tools 的 JSON Schema 子集：无 anyOf/$defs/pattern/数值边界） ---- */

const RESOURCE_TYPES = ['story', 'character_profile', 'character_module', 'character_voice',
  'character_skin', 'operator_record', 'character_bundle', 'character_wiki', 'story_wiki',
  'character_activity_wiki', 'reviewed_wiki',
  'terra_journey', 'entity_profile', 'reference',
  'original_story', 'activity_archive', 'archive', 'knowledge', 'wiki', 'character_story',
  'timeline']

const CONTENT_TYPES = ['dialogue', 'cutscene', 'radio', 'remote_comm', 'black_screen',
  'environment_talk', 'sns_topic', 'sns_chat', 'narration', 'archive', 'knowledge']

const stringList = (description) => ({ type: 'array', items: { type: 'string' }, description })

const SEARCH_PARAMETERS = {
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
          description: '上一页的完整 SHA-256 资料版本' },
        resource_type: { type: 'string', enum: RESOURCE_TYPES },
        title: { type: 'string' },
        position: { type: 'integer' },
      } },
  },
}

const SEARCH_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['result_kind', 'documents', 'page', 'truncated', 'truncation_reasons'],
  properties: {
    presentation: { type: 'object', required: ['kind', 'sources'], properties: {
      kind: { type: 'string', enum: ['prts-archive-sources-v1'] },
      sources: { type: 'array', items: { type: 'object' } },
      data_version: { type: 'string' }, sources_truncated: { type: 'boolean' },
    } },
    result_kind: { type: 'string', enum: ['text_matches', 'structured_matches',
      'complete_sections', 'documents'] },
    // 别名识别记录：说明本次是按哪个规范名检索的。
    entity_resolution: { type: 'object', additionalProperties: false,
      properties: {
        entity_names: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['input', 'canonical', 'matched_alias'],
          properties: { input: { type: 'string' }, canonical: { type: 'string' },
            matched_alias: { type: 'string' } } } },
        character_names: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['input', 'canonical', 'matched_alias'],
          properties: { input: { type: 'string' }, canonical: { type: 'string' },
            matched_alias: { type: 'string' } } } },
        query: { type: 'object', additionalProperties: false,
          required: ['input', 'canonical', 'matched_alias'],
          properties: { input: { type: 'string' }, canonical: { type: 'string' },
            matched_alias: { type: 'string' } } },
      } },
    // 零命中提示：最接近的既有实体写法，仅用于提示，不参与命中判定。
    suggestions: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['term', 'canonical', 'alias', 'kind'],
      properties: {
        term: { type: 'string' }, canonical: { type: 'string' },
        alias: { type: 'string' }, kind: { type: 'string', enum: ['variant', 'near'] },
      } } },
    documents: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['game', 'title', 'resource_type', 'content_type', 'matches', 'matches_truncated'],
      properties: {
        game: { type: 'string', enum: ['arknights', 'endfield'] },
        title: { type: 'string' }, document_uid: { type: 'string' }, resource_type: { type: 'string' },
        content_type: { type: 'string' }, collection_name: { type: 'string' },
        activity_name: { type: 'string' }, character_name: { type: 'string' },
        matches_truncated: { type: 'boolean' },
        matches: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['match_kind', 'evidence_kind', 'excerpt', 'citation'],
          properties: {
            line_start: { type: 'integer' }, line_end: { type: 'integer' },
            match_kind: { type: 'string' }, evidence_kind: { type: 'string' },
            citation: { type: 'string' },
            citation_handle: { type: 'string' },
            excerpt: { type: 'array', items: { type: 'object', additionalProperties: false,
              required: ['line', 'role', 'line_type', 'speaker', 'text', 'truncated'],
              properties: { line: { type: 'integer' },
                role: { type: 'string', enum: ['match', 'context', 'constraint'] },
                line_type: { type: 'string' }, speaker: { type: 'string' },
                text: { type: 'string' }, truncated: { type: 'boolean' } } } },
          } } },
        section_content: { type: 'object', additionalProperties: false,
          required: ['section', 'completeness', 'blocks', 'citation'],
          properties: { section: { type: 'string' },
            completeness: { type: 'string', enum: ['complete', 'partial'] },
            blocks: { type: 'array', items: { type: 'object', additionalProperties: false,
              required: ['type', 'text'], properties: { type: { type: 'string', enum: ['text'] },
                text: { type: 'string' } } } }, citation: { type: 'string' } } },
        entity_summary: { type: 'object', additionalProperties: false,
          required: ['canonical_name', 'truncated', 'citation'],
          properties: { canonical_name: { type: 'string' }, description: { type: 'string' },
            history_summary: { type: 'string' }, truncated: { type: 'boolean' },
            citation: { type: 'string' } } },
      } } },
    page: { type: 'object', additionalProperties: false,
      required: ['returned_documents', 'total_relation', 'has_more', 'exhausted', 'next_after'],
      properties: { returned_documents: { type: 'integer' }, total_documents: { type: 'integer' },
        next_cursor: { type: 'string', description: '改写后的查询或旧会话分页链；单独作为 cursor 续查，实际搜索条件已绑定' },
        total_relation: { type: 'string', enum: ['eq', 'unknown'] },
        has_more: { type: 'boolean' },
        exhausted: { type: 'boolean' },
        next_after: { oneOf: [{ type: 'object', additionalProperties: false,
          required: ['data_version', 'resource_type', 'title', 'position'], properties: {
            data_version: { type: 'string' },
            resource_type: { type: 'string' }, title: { type: 'string' },
            position: { type: 'integer' },
          } }, { type: 'null' }] } } },
    truncated: { type: 'boolean' },
    truncation_reasons: { type: 'array', items: { type: 'string' } },
    scope: { type: 'object', additionalProperties: false,
      required: ['documents', 'lines'], properties: {
        documents: { type: 'integer' }, lines: { type: 'integer' },
      } },
    by_game: { type: 'object', additionalProperties: false, properties: {
      arknights: { type: 'integer' }, endfield: { type: 'integer' },
    } },
    warnings: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['code', 'game', 'message'], properties: {
        code: { type: 'string' }, game: { type: 'string', enum: ['arknights', 'endfield'] },
        message: { type: 'string' },
      } } },
    retraveler_relations: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['relation_kind', 'endfield_name', 'relation_status', 'not_alias'], properties: {
        relation_kind: { type: 'string', enum: ['endfield_retraveler_memory_prototype'] },
        endfield_name: { type: 'string' }, terra_memory_prototype: { type: 'string' },
        relation_status: { type: 'string' }, not_alias: { type: 'boolean' },
      } } },
  },
}

const READ_PARAMETERS = {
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

const READ_COVERAGE_RANGE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['line_start', 'line_end'],
  properties: { line_start: { type: 'integer' }, line_end: { type: 'integer' } },
}

const READ_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['primary', 'page', 'presentation'],
  properties: {
    coverage: { type: 'object', additionalProperties: false,
      required: ['requested_range', 'reused_ranges', 'fetched_ranges', 'complete'],
      properties: { requested_range: READ_COVERAGE_RANGE_SCHEMA,
        reused_ranges: { type: 'array', items: READ_COVERAGE_RANGE_SCHEMA },
        fetched_ranges: { type: 'array', items: READ_COVERAGE_RANGE_SCHEMA },
        complete: { type: 'boolean' } } },
    guidance: { type: 'string' },
    primary: { type: 'object', additionalProperties: false,
      required: ['game', 'title', 'kind', 'selection', 'lines', 'citation'],
      properties: { game: { type: 'string', enum: ['arknights', 'endfield'] },
        title: { type: 'string' }, stage_code: { type: 'string' },
        story_part: { type: 'string', enum: ['before', 'after', 'story'] },
        character_name: { type: 'string' }, record_name: { type: 'string' },
        segment: { type: 'integer' }, material: { type: 'string' }, kind: { type: 'string' },
        selection: { type: 'object', additionalProperties: false,
          required: ['mode', 'line_start', 'line_end', 'truncated'],
          properties: { mode: { type: 'string' }, line_start: { type: 'integer' },
            line_end: { type: 'integer' }, section: { type: 'string' },
            truncated: { type: 'boolean' } } },
        lines: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['line', 'line_type', 'speaker', 'text'],
          properties: { line: { type: 'integer' }, source_line_id: { type: 'string' },
            line_type: { type: 'string' }, speaker: { type: 'string' }, speaker_id: { type: 'string' },
            text: { type: 'string' }, document_title: { type: 'string' },
            document_uid: { type: 'string' },
            stream_position: { type: 'integer' }, citation: { type: 'string' },
            audio: { type: 'string' }, hint: { type: 'string' } } } },
        text: { type: 'string' }, ordering: { type: 'string' }, ordering_note: { type: 'string' },
        citation: { type: 'string' } } },
    presentation: { type: 'object', additionalProperties: false,
      required: ['document_id', 'data_version'], properties: {
        document_id: { type: 'string' }, data_version: { type: 'string' },
        sources: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['document_id', 'document_uid', 'title', 'line_start', 'line_end'], properties: {
            document_id: { type: 'string' }, document_uid: { type: 'string' },
            title: { type: 'string' }, line_start: { type: 'integer' }, line_end: { type: 'integer' },
          } } },
        sources_truncated: { type: 'boolean' },
      } },
    page: { type: 'object', required: ['returned_lines', 'has_more', 'continuation'],
      properties: { returned_lines: { type: 'integer' }, has_more: { type: 'boolean' },
        continuation: { oneOf: [{ type: 'object', additionalProperties: false,
          required: ['mode', 'data_version'], properties: {
            title: { type: 'string' }, document_uid: { type: 'string' }, stage_code: { type: 'string' },
            story_part: { type: 'string', enum: ['before', 'after', 'story'] },
            character_name: { type: 'string' }, record_name: { type: 'string' },
            segment: { type: 'integer' }, material: { type: 'string' },
            game: { type: 'string', enum: ['arknights', 'endfield'] },
            activity_name: { type: 'string' }, collection_name: { type: 'string' },
            content_types: { type: 'array', items: { type: 'string', enum: END_FIELD_STORY_CONTENT_TYPES } },
            mode: { type: 'string', enum: ['document', 'activity', 'collection'] },
            start_line: { type: 'integer' }, position: { type: 'integer' },
            data_version: { type: 'string' },
          } }, { type: 'null' }] } } },
  },
}

/** 保留 UI 重放所需的稳定文档定位；renderRead 不把该字段送给模型。 */
function projectReadToolValue(response, store) {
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

/** DSH 持久展示元数据：浏览器证据卡只依赖该有界投影。 */
function readPresentationMeta(_args, value) {
  return {
    kind: 'prts-corpus-read-v1',
    locator: { document_id: value.presentation.document_id },
    data_version: value.presentation.data_version,
    title: value.primary.title,
    line_start: value.primary.selection.line_start,
    line_end: value.primary.selection.line_end,
    sources: value.presentation.sources,
    sources_truncated: value.presentation.sources_truncated,
  }
}

const TIMELINE_PARAMETERS = {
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

const CLOUD_SEARCH_PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['query'],
  properties: {
    query: { type: 'string', description: '包含主体、事件和所求关系的完整问题' },
    games: { type: 'array', items: { type: 'string', enum: ['arknights', 'endfield'] },
      description: '游戏范围；省略时查询全部启用游戏' },
    depth: { type: 'string', enum: ['fast', 'standard', 'deep'],
      description: '兼容字段，不改变检索路线；通常省略' },
    evidence_policy: { type: 'string', enum: ['mixed', 'original_only'],
      description: '默认 mixed 混合检索，通常省略；original_only 仅检索官方剧情原文' },
    options: {
      type: 'object', additionalProperties: false,
      properties: {
        search_intent: {
          type: 'string', enum: ['single_sentence_search'],
          description: '仅用于凭记忆找某一句官方原文出处；会关闭档案/Wiki/图谱/年表，只检索原文。综合分析、人物关系等问题不要填写',
        },
      },
    },
  },
}

// 与后端 models/schemas.py SourceType、models/retrieval.py CandidateStatus 保持一致。
const CLOUD_SOURCE_TYPES = ['entity_profile', 'entity_attachment', 'graph_entity', 'graph_relation',
  'graph_event', 'csv_archive', 'csv_activity', 'csv_record', 'vector_original', 'vector_scene',
  'vector_wiki', 'entity_attribute', 'travel_notes', 'classic_hit', 'timeline']
const CLOUD_CANDIDATE_STATUSES = ['retrieved', 'kept', 'filtered', 'discarded', 'error']

// 从 1 开始计数的整数字段：0 只可能是占位，按“省略”处理。
const TIMELINE_ZERO_FIELDS = ['max_results']
const CLOUD_INSPECT_ZERO_FIELDS = ['limit', 'event_sequence_from', 'event_sequence_to', 'content_max_chars']

// 只接受最无歧义的形式（T 分隔、Z 或 ±HH:MM 时区），避免本地放行而后端 422。
const AWARE_ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u

/** cloud_inspect 本地预检：把后端 422 会拒绝的常见误用提前转成可执行的提示。 */
function validateCloudInspectArgs(args) {
  for (const field of ['event_time_from', 'event_time_to']) {
    if (args[field] !== undefined && !AWARE_ISO_DATETIME.test(String(args[field]).trim())) {
      throw Object.assign(new Error(`${field} 必须是带时区的 ISO 8601 时间，例如 2025-01-01T08:00:00+08:00；不需要按时间过滤时请省略该字段`),
        { code: 'INVALID_REQUEST', retryable: false })
    }
  }
  for (const field of ['event_sequence_from', 'event_sequence_to', 'limit', 'cursor', 'content_max_chars']) {
    if (args[field] !== undefined && (!Number.isInteger(args[field]) || args[field] < (field === 'cursor' ? 0 : 1))) {
      throw Object.assign(new Error(`${field} 必须是${field === 'cursor' ? '非负' : '正'}整数；不需要时请省略该字段`),
        { code: 'INVALID_REQUEST', retryable: false })
    }
  }
}

const CLOUD_INSPECT_PARAMETERS = {
  type: 'object', additionalProperties: false,
  properties: {
    games: { type: 'array', items: { type: 'string', enum: ['arknights', 'endfield'] },
      description: '游戏过滤；省略时查看全部启用游戏' },
    section: { type: 'string', enum: ['summary', 'candidates', 'selected_sources', 'events', 'trace_steps', 'answer_context'],
      description: '默认 summary' },
    cursor: { type: 'integer', description: '续页时复制返回的 next_cursor；首页省略' },
    limit: { type: 'integer', description: '本页条数 1–200；通常省略' },
    channels: stringList('按渠道过滤（candidates/events）；通常省略'),
    query_variants: stringList('按查询变体过滤；通常省略'),
    retrievers: stringList('按检索器过滤；通常省略'),
    source_types: { type: 'array', items: { type: 'string', enum: CLOUD_SOURCE_TYPES },
      description: '按来源类型过滤；通常省略' },
    statuses: { type: 'array', items: { type: 'string', enum: CLOUD_CANDIDATE_STATUSES },
      description: '按候选状态过滤；通常省略' },
    stages: stringList('按处理阶段过滤；通常省略'),
    event_sequence_from: { type: 'integer', description: '仅 section=events：事件序号下界（含），从 1 开始' },
    event_sequence_to: { type: 'integer', description: '仅 section=events：事件序号上界（含），从 1 开始' },
    event_time_from: { type: 'string', description: '仅 section=events：带时区的 ISO 8601 时间，如 2025-01-01T08:00:00+08:00' },
    event_time_to: { type: 'string', description: '仅 section=events：带时区的 ISO 8601 时间' },
    content_mode: { type: 'string', enum: ['none', 'preview', 'full'],
      description: 'none=无正文，preview=摘要（默认），full=本页全文' },
    content_max_chars: { type: 'integer', description: '正文字符上限 100–100000；通常省略' },
  },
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

/** ---- 云端渲染（output.render 用，压缩为模型可读文本） ---- */

function renderCloudSearch(args, value) {
  return [{ type: 'text', text: projectCloudSearch(value, { args }) }]
}

function renderCloudInspect(args, value) {
  return [{ type: 'text', text: JSON.stringify(projectCloudInspect(value, { contentMode: args?.content_mode })) }]
}

/** ---- 插件入口 ---- */

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{
 *   releasesDir?: string,
 *   cacheShards?: number,
 *   uiSkin?: 'harness' | 'prts-agent' | 'endfield-aic' | 'rhine-lab',
 *   download?: { order?: ('modelscope'|'site')[], siteBaseUrl?: string },
 *   cloud?: { baseUrl?: string, game?: 'arknights' | 'endfield', userId?: string, token?: string, timeoutMs?: number, maxResponseBytes?: number },
 *   boardLibrary?: 'shared' | 'scoped',
 * }} [config]
 */
export async function apply(ctx, config = {}) {
  // Cordis 传空配置时可能是 null 而非 undefined，默认参数不生效，需兜底
  config = config ?? {}
  // Host 常驻实例只做资料管理；PRTS 或自定义 Agent 预设按需注册工具。
  const enableTools = config.registerTools !== false
  const boardLibrary = config.boardLibrary ?? 'shared'
  if (!['shared', 'scoped'].includes(boardLibrary)) {
    throw new Error(`prts-corpus: boardLibrary 只能是 'shared' 或 'scoped'，收到 ${JSON.stringify(config.boardLibrary)}`)
  }
  const configuredHome = process.env.DSH_HOME?.trim()
  const dshHome = resolve(configuredHome || join(homedir(), '.dsh'))
  const portableReleasesDir = process.env.PRTS_CORPUS_RELEASES_DIR?.trim()
  const configuredReleasesDir = config.releasesDir
    ? (isAbsolute(config.releasesDir) ? config.releasesDir : resolve(process.cwd(), config.releasesDir))
    : portableReleasesDir ? resolve(portableReleasesDir) : join(dshHome, 'prts-corpus', 'releases')
  const releasesDir = await resolveSafeReleasesDirectory(configuredReleasesDir, dshHome)

  // 共享状态：三层配置（默认 ← patch ← $DSH_HOME/prts-corpus.json），设置页可运行时改
  const configPath = join(dshHome, 'prts-corpus.json')
  const shared = createSharedState({ patchConfig: config, configPath, releasesDir })
  await shared.loadConfig()

  // 云端匿名会话的持久 client id：跨重启稳定，服务端据此统计独立 DSH 用户。
  // 读不出来（只读 HOME 等）不致命——退回每次加载随机的旧行为。
  let cloudClientId = null
  try {
    cloudClientId = await readOrCreateClientId(join(dshHome, 'prts-corpus', 'client-id'))
  } catch (error) {
    ctx.logger?.warn?.(`prts-corpus: client-id 持久化失败（独立用户统计将不准确）: ${error?.message ?? error}`)
  }

  shared.cloudClientId = cloudClientId

  let storeEntry = storesByDirectory.get(releasesDir)
  if (!storeEntry) {
    storeEntry = {
      store: new CorpusStore({ releasesDir, cacheShards: shared.effective().cacheShards,
        cursorSecretPath: join(dshHome, 'prts-corpus', 'cursor-secret.bin') }),
      watcher: null,
      watchRefs: 0,
      releaseTimer: null,
      refs: 0,
    }
    storesByDirectory.set(releasesDir, storeEntry)
  }
  storeEntry.refs += 1
  ctx.effect(() => () => {
    storeEntry.refs -= 1
    if (storeEntry.refs === 0) storesByDirectory.delete(releasesDir)
  }, 'prts-corpus: shared store')
  const store = storeEntry.store
  shared.store = store
  // 若本地已有资料，插件装载后立即在后台建立目录与实体索引。初始化仍然
  // 幂等且不阻塞 Cordis ready；用户第一问通常可以直接复用已完成的预热。
  // 没装资料时保持安静，工具被调用后再返回统一的安装提示。
  let prewarmCancelled = false
  const prewarmHandle = config.registerUi === false ? null : setImmediate(async () => {
    const started = Date.now()
    try {
      await readCurrentReleasePointer(releasesDir)
      if (prewarmCancelled) return
      await prepareEntityRecognition(store)
      if (!prewarmCancelled) {
        ctx.logger?.info?.(`prts-corpus: local indexes prewarmed in ${Date.now() - started}ms`)
      }
    } catch (error) {
      if (!prewarmCancelled && error?.code !== 'ENOENT') {
        ctx.logger?.warn?.(`prts-corpus: 后台索引预热失败: ${error?.message ?? error}`)
      }
    }
  })
  ctx.effect(() => () => { prewarmCancelled = true; if (prewarmHandle) clearImmediate(prewarmHandle) },
    'prts-corpus: background index prewarm')
  const evidenceStates = createEvidenceStateRegistry()
  // DSH 自身不会以同一 callId 重试工具执行；此缓存只防御第三方 tools/execute
  // 策略在同一 exec 内的重放，避免重复扫描语料。完整跨重启幂等仍由未来共享
  // 调用存储承担，避免把检索正文写入配置目录。

  const stopWatching = await shared.watchConfig(ctx.logger)
  ctx.effect(() => stopWatching, 'prts-corpus: config watch')
  ctx.effect(() => shared.subscribe((effective) => {
    store.cacheShards = effective.cacheShards
  }), 'prts-corpus: store config')

  /*
   * Per-session archive scope (optional): a host may provide `prtsSessionGames` with gamesOf(sessionId)
   * returning the games one session searches (e.g. a site whose visitor chose Endfield). Tools then work
   * on the configured games narrowed to those; without the service every session sees the configured games.
   */
  let sessionGames = null
  const gamesFor = (exec) => {
    const enabled = shared.effective().enabledGames
    const id = exec?.agent?.session?.id
    let wanted = null
    try { wanted = id && sessionGames?.gamesOf?.(id) } catch { wanted = null }
    if (!Array.isArray(wanted) || !wanted.length) return enabled
    const narrowed = enabled.filter((game) => wanted.includes(game))
    return narrowed.length ? narrowed : enabled
  }
  if (enableTools) ctx.inject(['prtsSessionGames'], (scopeCtx) => {
    sessionGames = scopeCtx.prtsSessionGames
    scopeCtx.effect(() => () => { sessionGames = null }, 'prts-corpus: session games')
  })

  const mountTools = (toolCtx) => {
    const tools = toolCtx.tools
    // Host 的 preset 准入已经完成初始化；工具挂载不再触发下载或全量扫描。
    applyEntityRecognition(toolCtx, store, shared)
    // The session's archive scope, stated once when it narrows the configured games.
    const GAME_ZH = { arknights: '明日方舟', endfield: '明日方舟：终末地' }
    toolCtx.systemPrompt?.context({ name: 'prts-terrarchive:archive-scope', order: 1004, interpolate: false, text: ({ scope }) => {
      const enabled = shared.effective().enabledGames
      const games = gamesFor({ agent: { session: scope?.session } })
      if (games.length === enabled.length) return ''
      const names = games.map((g) => GAME_ZH[g] || g).join('、')
      return `<prts:archive-scope>\n本会话的检索范围是《${names}》：本地检索、阅读与云端检索只在这部作品的资料中进行，其他作品的资料不会返回。回答时以这部作品为准；用户问到范围外的内容时，说明当前只检索《${names}》，并建议在网站侧栏切换检索范围。\n</prts:archive-scope>`
    } })
    tools.register({
      name: 'corpus_navigate',
      description: NAVIGATION_DESCRIPTION,
      parameters: NAVIGATION_PARAMETERS,
      output: { schema: { type: 'object', additionalProperties: true }, render: renderNavigation },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      presentCall: (args) => ({ card: 'generic', kind: 'search',
        title: `终末地主线导航 · ${compactToolTitle(args?.query || '主线目录')}` }),
      execute: async (rawArgs, exec) => {
        await requireLocalCorpus(store)
        const response = await executeNavigation(store, dropEmptyPlaceholders(rawArgs), {
          signal: exec?.signal, allowedGames: gamesFor(exec),
        })
        if (response.error) throw Object.assign(new Error(response.error.message), response.error)
        return response
      },
    })

    tools.register({
      name: 'corpus_search',
      description: SEARCH_DESCRIPTION,
      parameters: SEARCH_PARAMETERS,
      output: { schema: SEARCH_OUTPUT_SCHEMA, render: renderSearch, presentationMeta: archivePresentationMeta },
      timeoutMs: 120_000,
      isConcurrencySafe: () => true,
      presentCall: (args) => searchCallView('PRTS 本地资料', args,
        shared.effective().enabledGames),
      execute: async (rawArgs, exec) => {
        await requireLocalCorpus(store)
        const args = dropEmptyPlaceholders(rawArgs)
        const snapshot = corpusVersionSnapshot(store)
        const evidenceState = evidenceStates.forExecution(exec, store.scopeFingerprint ?? store.dataVersion)
        const completedSearchCalls = evidenceState.completedSearchCalls
        const callId = String(exec?.callId || '')
        // 先做对象校验再做幂等哈希：JSON.stringify(undefined) 返回 undefined，
        // 直接 update 会抛 TypeError，绕过本工具的 INVALID_REQUEST 错误通道。
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          throw Object.assign(new Error('搜索参数必须是对象'),
            { code: 'INVALID_REQUEST', retryable: false })
        }
        const enabledGames = gamesFor(exec)
        let scopedArgs = args
        if (args.cursor == null) {
          const requestedGames = Array.isArray(args.games) ? args.games : enabledGames
          const games = requestedGames.filter((game) => enabledGames.includes(game))
          if (!games.length) {
            throw Object.assign(new Error('请求的游戏资料库当前未启用，请先在 PRTS 资料设置中勾选'),
              { code: 'INVALID_REQUEST', retryable: false })
          }
          scopedArgs = { ...args, games }
        }
        const requestHash = createHash('sha256').update(JSON.stringify(scopedArgs)).digest('hex')
        if (callId && completedSearchCalls.has(callId)) {
          const cached = completedSearchCalls.get(callId)
          if (cached.requestHash !== requestHash) {
            throw Object.assign(new Error('callId 已绑定到另一个搜索请求'),
              { code: 'INVALID_REQUEST', retryable: false })
          }
          assertCorpusVersion(store, snapshot)
          const replay = structuredClone(cached.response)
          return rememberArchivePresentation(replay, localArchivePresentation(store, replay, snapshot.dataVersion))
        }
        let response = await executeSearch(store, scopedArgs, { signal: exec?.signal,
          requestId: callId || undefined, allowedGames: enabledGames })
        assertCorpusVersion(store, snapshot)
        if (response?.error) {
          throw Object.assign(new Error(response.error.message),
            { code: response.error.code, retryable: response.error.retryable })
        }
        response = await attachRetravelerRelations(store, response, scopedArgs, enabledGames)
        assertCorpusVersion(store, snapshot)
        if (callId) {
          completedSearchCalls.set(callId, { requestHash, response: structuredClone(response) })
          if (completedSearchCalls.size > 256) completedSearchCalls.delete(completedSearchCalls.keys().next().value)
        }
        rememberSearchCandidates(evidenceState, response)
        return rememberArchivePresentation(response, localArchivePresentation(store, response, snapshot.dataVersion))
      },
    })

    tools.register({
      name: 'corpus_read',
      description: READ_DESCRIPTION,
      parameters: READ_PARAMETERS,
      output: { schema: READ_OUTPUT_SCHEMA, render: renderRead,
        presentationMeta: readPresentationMeta },
      timeoutMs: 120_000,
      // 原文覆盖去重依赖前一个 tool/result 已进入模型可见 surface。并行
      // 读取会让同一步的每个调用都误判为首次读取，因此必须由 Harness 按
      // 模型调用顺序独占执行并逐个提交结果。
      isConcurrencySafe: () => false,
      presentCall: (args) => readCallView(args, shared.effective().enabledGames),
      execute: async (rawArgs, exec) => {
        await requireLocalCorpus(store)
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
        const evidenceState = evidenceStates.forExecution(exec, store.scopeFingerprint ?? store.dataVersion)
        let contract
        try {
          contract = await modelReadToContract(args, store, gamesFor(exec))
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
        // 证据覆盖按 Harness Agent 隔离；模型不感知 intent_id。
        contract.intent_id = evidenceState.intentId
        // 缓存复用也必须经过标准参数校验，不能绕过本次预算和行范围约束。
        normalizeReadRequest(contract)
        const requested = await resolveReadWindow(store, contract)
        assertCorpusVersion(store, snapshot)
        // reuse:false 时不参与"上文已可见"的判定：宿主 surface 与模型实际收到的内容
        // 一旦不一致（外部压缩、跨请求折叠），去重就会静默少给行，宁可重发。
        const visibleResults = args.reuse === false ? new Map() : visibleToolResults(exec?.agent)
        if (coveredRead(evidenceState, requested, visibleResults)) {
          const replay = replayCoveredRead(evidenceState, requested, contract)
          if (replay) {
            assertCorpusVersion(store, snapshot)
            return withReadGuidance(projectReadToolValue(replay, store), argumentGuidance)
          }
        }
        const response = await executeRead(store, contract, { signal: exec?.signal })
        assertCorpusVersion(store, snapshot)
        if (response.status !== 'ok') throw Object.assign(new Error(response.error.message), response.error)
        const coveragePlan = requested ? planReadCoverage(evidenceState, {
          documentId: response.document.document_id,
          lineStart: response.selection.line_start, lineEnd: response.selection.line_end,
        }, visibleResults) : null
        const delivered = reuseReadCoverage(response, coveragePlan)
        rememberRead(evidenceState, delivered, { callId: String(exec?.callId || ''), store })
        return withReadGuidance(projectReadToolValue(delivered, store), argumentGuidance)
      },
    })

    tools.register({
      name: 'corpus_i18n',
      description: I18N_DESCRIPTION,
      parameters: I18N_PARAMETERS,
      output: { schema: I18N_OUTPUT_SCHEMA, render: renderI18n },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      presentCall: (args) => ({ card: 'generic', kind: 'read',
        title: `查询官方多语言 · ${compactToolTitle(args?.query || args?.title || '原文')} · ${(Array.isArray(args?.languages) ? args.languages : []).join('/')}` }),
      execute: async (args, exec) => {
        await requireLocalCorpus(store)
        return executeI18n(store, args, { signal: exec?.signal,
          enabledGames: gamesFor(exec) })
      },
    })

    tools.register({
      name: 'timeline_search',
      description: TIMELINE_DESCRIPTION,
      parameters: TIMELINE_PARAMETERS,
      output: { schema: {}, render: renderTimeline, presentationMeta: archivePresentationMeta },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      presentCall: (args) => {
        const query = compactToolTitle(args?.query || args?.entity_names?.join('、')
          || args?.source_marker)
        return { card: 'generic', title: `搜索 PRTS 本地年表 · 明日方舟${query ? ` · ${query}` : ''}`,
          kind: 'search', ...(query ? { rawInput: query } : {}) }
      },
      execute: async (args, exec) => {
        await requireLocalCorpus(store)
        if (!gamesFor(exec).includes('arknights')) {
          throw Object.assign(new Error('本会话只检索终末地资料；泰拉年表属于明日方舟'), { code: 'INVALID_REQUEST' })
        }
        const snapshot = corpusVersionSnapshot(store)
        const response = await executeTimelineSearch(store,
          dropEmptyPlaceholders(args, { zeroFields: TIMELINE_ZERO_FIELDS }), { signal: exec?.signal })
        assertCorpusVersion(store, snapshot)
        return rememberArchivePresentation(response, timelineArchivePresentation(response))
      },
    })

    // 云端工具：按生效配置注册，配置变更（设置页）时 dispose + 热重建
    const cloudDisposers = []
    const rebuildCloud = () => {
      for (const dispose of cloudDisposers.splice(0)) {
        try { dispose() } catch { /* 卸载旧注册 */ }
      }
      const c = shared.effective()
      if (!c.cloudEnabled || !c.cloudBaseUrl) return false
      const cloudClients = createAgentCloudClientRegistry(() => {
        const tokenProvider = c.cloudToken
          ? new StaticTokenProvider(c.cloudToken)
          : new AnonymousSessionProvider({ baseUrl: c.cloudBaseUrl,
            userId: c.cloudUserId || cloudClientId || undefined,
            timeoutMs: c.cloudTimeoutMs })
        const cloudGame = c.enabledGames.length === 2 ? 'all' : c.enabledGames[0]
        return new CloudRetrievalClient({
          baseUrl: c.cloudBaseUrl, tokenProvider, game: cloudGame,
          timeoutMs: c.cloudTimeoutMs, maxResponseBytes: c.cloudMaxResponseBytes,
        })
      })
      const searchDispose = tools.register({
        name: 'cloud_search',
        description: CLOUD_SEARCH_DESCRIPTION,
        parameters: CLOUD_SEARCH_PARAMETERS,
        output: { schema: {}, render: renderCloudSearch, presentationMeta: archivePresentationMeta },
        timeoutMs: 180_000,
        isConcurrencySafe: () => true,
        presentCall: (args) => searchCallView('PRTS 云端资料', args, c.enabledGames),
        execute: async (rawArgs, exec) => {
          try {
            const args = dropEmptyPlaceholders(rawArgs)
            const evidenceState = evidenceStates.forExecution(exec, store.scopeFingerprint ?? store.dataVersion)
            const cloud = cloudClients.forExecution(exec)
            await cloud.capabilities({ signal: exec?.signal })
            const allowed = gamesFor(exec)
            const requestedGames = Array.isArray(args.games) ? args.games : allowed
            const games = requestedGames.filter((game) => allowed.includes(game))
            if (!games.length) throw Object.assign(
              new Error('请求的游戏资料库当前未启用，请先在 PRTS 资料设置中勾选'),
              { code: 'INVALID_REQUEST', retryable: false })
            const payload = { ...args, games, intent_id: evidenceState.cloudIntentId }
            const response = await cloud.search(payload, { signal: exec?.signal })
            const mapped = await attachLocalSourceMappings(store, response, { signal: exec?.signal })
            const dataVersion = store.dataVersion
            const enriched = await attachRetravelerRelations(store, mapped, args, allowed)
            rememberCloudMappings(evidenceState, enriched)
            return rememberArchivePresentation(enriched, cloudArchivePresentation(enriched, { dataVersion }))
          } catch (error) {
            // 抛出交给宿主标记 isError，让 Agent 明确知道本次调用失败。
            throw cloudFaultError(error, 'cloud_search')
          }
        },
      })
      if (typeof searchDispose === 'function') cloudDisposers.push(searchDispose)

      const inspectDispose = tools.register({
        name: 'cloud_inspect',
        description: CLOUD_INSPECT_DESCRIPTION,
        parameters: CLOUD_INSPECT_PARAMETERS,
        output: { schema: {}, render: renderCloudInspect, presentationMeta: archivePresentationMeta },
        timeoutMs: 120_000,
        isConcurrencySafe: () => true,
        presentCall: (args) => ({ card: 'generic',
          title: `查看 PRTS 云端检索详情 · ${presentedGames(args, c.enabledGames)}`,
          kind: 'read', rawInput: compactToolTitle(args?.section || 'summary') }),
        execute: async (rawArgs, exec) => {
          try {
            const args = dropEmptyPlaceholders(rawArgs, { zeroFields: CLOUD_INSPECT_ZERO_FIELDS })
            validateCloudInspectArgs(args)
            const evidenceState = evidenceStates.forExecution(exec, store.scopeFingerprint ?? store.dataVersion)
            const cloud = cloudClients.forExecution(exec)
            await cloud.capabilities({ signal: exec?.signal })
            const payload = { ...args,
              ...(args.request_id || !evidenceState.lastCloudRequestId
                ? {} : { request_id: evidenceState.lastCloudRequestId }) }
            const response = await cloud.inspect(payload, { signal: exec?.signal })
            const mapped = await attachLocalSourceMappings(store, response, { signal: exec?.signal })
            rememberCloudMappings(evidenceState, mapped)
            return rememberArchivePresentation(mapped, cloudArchivePresentation(mapped, {
              inspect: true, dataVersion: store.dataVersion,
            }))
          } catch (error) {
            throw cloudFaultError(error, 'cloud_inspect')
          }
        },
      })
      if (typeof inspectDispose === 'function') cloudDisposers.push(inspectDispose)

      toolCtx.logger?.info?.(`prts-corpus: cloud tools enabled (baseUrl=${c.cloudBaseUrl}, games=${c.enabledGames.join(',')})`)
      return true
    }
    rebuildCloud()
    toolCtx.effect(() => shared.subscribe(rebuildCloud), 'prts-corpus: cloud config')
  }

  // tools/systemPrompt/connection 都是可选部署能力；ctx.inject 会等待其出现并在其消失时
  // 自动卸载对应子树，避免“插件 ACTIVE 但永久漏注册”的启动顺序竞态。
  // Agent preset 的 standing mount 必须等工具子 fiber 完成注册后才能宣告就绪。
  // 不 await 会形成“Skill 已可见、工具仍缺席”的半挂载会话，且子 fiber 的
  // schema/注册异常也无法阻止该会话创建。
  // 多用户部署（boardLibrary: 'scoped'）：宿主提供 prtsSessionScope 服务，scopeOf(sessionId)
  // 返回会话归属（如网站用户）。服务出现前调查工具不挂载，不会先落进共享板库。
  const scoped = boardLibrary === 'scoped'
  await ctx.inject(scoped ? ['storageDomain', 'prtsSessionScope'] : ['storageDomain'], async investigationCtx => {
    const scopes = scoped ? investigationCtx.prtsSessionScope : undefined
    if (scoped && typeof scopes?.scopeOf !== 'function') throw new Error('prts-corpus: prtsSessionScope 服务需要提供 scopeOf(sessionId) 方法')
    const handle = acquireInvestigationStore(investigationCtx.storageDomain, { legacySessions: () => legacySessionsFromStorageDir(join(dshHome, 'storages')), logger: investigationCtx.logger,
      ...(scoped ? { sessionScope: sessionId => scopes.scopeOf(sessionId) } : {}) })
    shared.investigations = handle.service
    investigationCtx.effect(() => () => { if (shared.investigations === handle.service) shared.investigations = null; return handle.release() }, 'prts: investigations')
    if (enableTools) await investigationCtx.inject(['tools', 'systemPrompt'], toolCtx => mountInvestigationTools(toolCtx, handle.service))
  })
  if (enableTools) await ctx.inject(['tools', 'systemPrompt'], async toolCtx => {
    mountWebGuidance(toolCtx)
    await mountTools(toolCtx)
  })

  if (enableTools) {
    await mkdir(releasesDir, { recursive: true })
    if (!storeEntry.watcher) {
      storeEntry.watcher = watchCurrentRelease(releasesDir, () => {
        if (storeEntry.releaseTimer) clearTimeout(storeEntry.releaseTimer)
        storeEntry.releaseTimer = setTimeout(async () => {
          storeEntry.releaseTimer = null
          try {
            const pointer = await readCurrentReleasePointer(releasesDir)
            if (store.loaded && store.releaseId === pointer.release_id
                && store.installationId === (pointer.installation_id ?? null)) return
          } catch { /* 让 ready() 输出真实指针错误 */ }
          store.reset()
          prepareEntityRecognition(store).catch((error) => {
            ctx.logger?.warn?.(`prts-corpus: 版本热切换失败: ${error?.message ?? error}`)
          })
        }, 100)
      }, { onFallback: (error) => {
        ctx.logger?.warn?.(`prts-corpus: 原生资料监听资源不足（${error.code}），改为每秒检查当前版本`)
      } })
    }
    storeEntry.watchRefs += 1
    ctx.effect(() => () => {
      storeEntry.watchRefs -= 1
      if (storeEntry.watchRefs > 0) return
      if (storeEntry.releaseTimer) clearTimeout(storeEntry.releaseTimer)
      storeEntry.releaseTimer = null
      storeEntry.watcher?.close()
      storeEntry.watcher = null
    }, 'prts-corpus: release watch')
  }

  // Web 与 Electron 共用 Connection 的 Fetch API；旧 Web 资源由 applyUi
  // 单独等待 webServer 挂载，Electron 无 HTTP 服务时也能管理资料和加载地图。
  // host 常驻（registerUi 缺省 true）注册 /api/prts-corpus + 设置 tab 数据源；
  // PRTS 预设（registerUi:false）只注册工具，避免与 host 重复注册同名前缀路由。
  if (config.registerUi !== false) {
    ctx.inject(['connection'], (webCtx) => { applyUi(webCtx, shared) })
  }
  // A host without the web connection (e.g. a server gateway) can still reach the same UI API:
  // `provideApi: true` publishes it as the `prtsCorpusApi` service ({ call(method, path, body, { signal }) }).
  // The host decides which routes to expose; nothing is served by this option itself.
  // `apiWorkers: N` answers catalog, read and search requests on N worker threads (see api-workers.js).
  if (config.provideApi === true) {
    const api = buildApi(shared, { logger: ctx.logger })
    const workers = Math.max(0, Math.trunc(Number(config.apiWorkers) || 0))
    const pick = (effective) => ({ enabledGames: [...effective.enabledGames], cacheShards: effective.cacheShards })
    const pool = workers ? createApiWorkerPool({ count: workers, releasesDir, logger: ctx.logger,
      cursorSecretPath: join(dshHome, 'prts-corpus', 'cursor-secret.bin'), settings: pick(shared.effective()) }) : null
    if (pool) {
      ctx.effect(() => shared.subscribe((effective) => pool.configure(pick(effective))), 'prts-corpus: API worker settings')
      ctx.effect(() => () => { void pool.close() }, 'prts-corpus: API workers')
      ctx.logger?.info?.(`prts-corpus: ${pool.size} API workers for catalog, read and search`)
    }
    ctx.provide('prtsCorpusApi', {
      call: (method, pathname, body, options) =>
        pool?.handles(method, pathname) ? pool.call(method, pathname, body, options) : api.call(method, pathname, body, options),
      /** Scoped board libraries: fold one scope's boards into another's (see investigation-store mergeScopes). */
      mergeBoardScopes: async (fromScope, toScope) => {
        if (!shared.investigations) throw Object.assign(new Error('调查板存储尚未就绪'), { code: 'NOT_READY' })
        return shared.investigations.mergeScopes(fromScope, toScope)
      },
      /** Scoped board libraries: erase one scope's boards and the listed sessions' investigation records. */
      deleteBoardScope: async (scope, sessionIds) => {
        if (!shared.investigations) throw Object.assign(new Error('调查板存储尚未就绪'), { code: 'NOT_READY' })
        return shared.investigations.deleteScope(scope, sessionIds)
      },
    })
  }
}
