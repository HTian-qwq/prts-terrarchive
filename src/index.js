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
import { assertCorpusVersion, corpusVersionSnapshot, CorpusStore } from './store.js'
import { readCurrentReleasePointer } from './installer.js'
import { watchCurrentRelease } from './release-watch.js'
import { END_FIELD_STORY_CONTENT_TYPES, executeRead, normalizeReadRequest, renderRead } from './read.js'
import { executeSearch, renderSearch, warmNearMissIndex } from './search.js'
import { executeNavigation, NAVIGATION_DESCRIPTION, NAVIGATION_PARAMETERS, renderNavigation } from './navigation.js'
import { executeI18n, I18N_DESCRIPTION, I18N_PARAMETERS, I18N_OUTPUT_SCHEMA, renderI18n } from './i18n.js'
import { executeTimelineSearch, renderTimeline } from './timeline.js'
import { AnonymousSessionProvider, CloudRetrievalClient, StaticTokenProvider,
  createAgentCloudClientRegistry,
  cloudFaultError, readOrCreateClientId } from './cloud.js'
import { dropEmptyPlaceholders } from './tool-args.js'
import { withReadGuidance } from './read-args.js'
import { prepareReadCall, projectReadToolValue, scopeSearchArguments, stringList,
  SEARCH_PARAMETERS, READ_PARAMETERS, TIMELINE_PARAMETERS } from './tool-facade.js'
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
        const snapshot = corpusVersionSnapshot(store)
        const evidenceState = evidenceStates.forExecution(exec, store.scopeFingerprint ?? store.dataVersion)
        const completedSearchCalls = evidenceState.completedSearchCalls
        const callId = String(exec?.callId || '')
        const enabledGames = gamesFor(exec)
        const scopedArgs = scopeSearchArguments(rawArgs, enabledGames)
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
        const { args, contract, argumentGuidance, snapshot } = await prepareReadCall(store, rawArgs, gamesFor(exec))
        const evidenceState = evidenceStates.forExecution(exec, store.scopeFingerprint ?? store.dataVersion)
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
