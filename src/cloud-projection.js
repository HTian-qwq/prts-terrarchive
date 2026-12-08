/**
 * 云端工具的模型可见投影。语义与 agent/browser/src/context-manager.js 保持一致：
 * cloud_search 只交付 Cleaner 的 bounded answer_context、可读本地锚点和警告；
 * cloud_inspect 保留所请求的结构化区段，但移除内部不透明标识和空元数据。
 */

export function withoutEmptyMetadata(value) {
  if (Array.isArray(value)) return value.map(withoutEmptyMetadata).filter((item) => item !== undefined)
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).flatMap(([key, child]) => {
      const projected = withoutEmptyMetadata(child)
      if (projected === undefined) return []
      if (Array.isArray(projected) && !projected.length) return []
      if (projected && typeof projected === 'object' && !Object.keys(projected).length) return []
      return [[key, projected]]
    })
    return Object.fromEntries(entries)
  }
  return value === '' || value == null ? undefined : value
}

const MODEL_HIDDEN_IDENTIFIER_FIELDS = new Set([
  'call_id', 'request_id', 'intent_id', 'round_id', 'trace_ref',
  'evidence_id', 'candidate_id', 'document_id', 'source_ref',
  'source_ref_prefix', 'suggested_source_ref', 'read_ref', 'run_id',
])

const ZERO_VALUE_SCORE_FIELDS = new Set([
  'content_score', 'summary_score', 'entity_boost_score', 'ranking_score',
])
const DEFAULT_FALSE_FIELDS = new Set(['llm_validated', 'exact_match_privileged'])

/** 删除“未执行/没有信号”的默认审计字段；非零评分和真实诊断状态继续保留。 */
export function withoutNoSignalMetadata(value) {
  if (Array.isArray(value)) return value.map(withoutNoSignalMetadata)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
    if (ZERO_VALUE_SCORE_FIELDS.has(key) && Number(child) === 0) return []
    if (DEFAULT_FALSE_FIELDS.has(key) && child === false) return []
    if (key === 'llm_validation' && child === 'not_checked') return []
    return [[key, withoutNoSignalMetadata(child)]]
  }))
}

export function withoutOpaqueIdentifiers(value) {
  if (Array.isArray(value)) return value.map(withoutOpaqueIdentifiers)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !MODEL_HIDDEN_IDENTIFIER_FIELDS.has(key))
    .map(([key, child]) => [key, withoutOpaqueIdentifiers(child)]))
}

function anchorIndex(mappings) {
  const found = new Map()
  for (const mapping of mappings) {
    if (!mapping.suggested_source_ref) continue
    if (mapping.evidence_id) found.set(`evidence:${mapping.evidence_id}`, mapping.suggested_source_ref)
    if (mapping.candidate_id) found.set(`candidate:${mapping.candidate_id}`, mapping.suggested_source_ref)
  }
  return found
}

function addSourceAnchors(items, anchors) {
  return (items || []).map((item) => {
    if (!item || typeof item !== 'object') return item
    const copy = structuredClone(item)
    const sourceRef = anchors.get(`evidence:${copy.evidence_id}`)
      || anchors.get(`candidate:${copy.candidate_id}`)
    if (sourceRef) copy.suggested_source_ref = sourceRef
    return copy
  })
}

export function projectedAnchorPoints(mappings) {
  return mappings.filter((mapping) => mapping.suggested_source_ref).map((mapping) => withoutEmptyMetadata({
    game: mapping.game,
    title: mapping.title || mapping.display_title,
    lines: mapping.line_range || (mapping.start_line && mapping.end_line
      ? (Number(mapping.start_line) === Number(mapping.end_line)
        ? `${mapping.start_line}` : `${mapping.start_line}-${mapping.end_line}`) : undefined),
    // DSH 的短篇章 ID 是人类可读标题发生冲突时才需要的消歧信息；前端
    // 没有该字段，保留在锚点不会暴露内部路径或 source_ref。
    document_uid: mapping.title_ambiguous ? mapping.document_uid || undefined : undefined,
  }))
}

/** 云端无材料时的恢复指引：说明路线并给出下一步，而不是返回空文本。 */
export function emptyCloudSearchGuidance(args = {}, { routeFallback = false } = {}) {
  const singleSentence = args?.options?.search_intent === 'single_sentence_search'
  // 主站已自动改用默认路线仍无材料时，不再建议模型重复同一次回退。
  const strict = !routeFallback && (singleSentence || args?.evidence_policy === 'original_only')
  const route = singleSentence
    ? 'options.search_intent=single_sentence_search（只检索官方原文的单句定位路线）'
    : 'evidence_policy=original_only（只检索官方原文）'
  return [
    '云端检索没有返回可用材料（不代表资料中不存在）。',
    strict ? `本次使用了 ${route}，档案、Wiki、图谱和年表均未参与。综合分析请去掉 options 和 evidence_policy，用默认 mixed 路线重试一次。` : '',
    '也可以改用 corpus_search 以人物名、活动名或原句短片段在本地检索；不要用相同参数重复调用。',
  ].filter(Boolean).join('\n')
}

export function projectCloudSearch(value, { args } = {}) {
  const data = value?.data || {}
  const mappings = value?.local_source_mappings || []
  const sources = addSourceAnchors(data.sources || data.selected_sources || [], anchorIndex(mappings))
  let answerContext = String(data.answer_context || '')
  for (const source of sources) {
    if (source.evidence_id && source.title) {
      answerContext = answerContext.replaceAll(source.evidence_id, `《${source.title}》`)
    }
  }
  answerContext = answerContext
    .replace(/\b(?:evi|ev)_[A-Za-z0-9_-]+\b/gu, '相关资料')
    .replace(/\[(?:E|A|C|H)[1-9][0-9]*\]/gu, '')
  const anchorLines = projectedAnchorPoints(mappings).map((anchor) =>
    `- [${anchor.game === 'endfield' ? '终末地' : '明日方舟'}] 《${anchor.title || '原文'}》${anchor.lines ? `第 ${anchor.lines} 行` : ''}`
      + `${anchor.document_uid ? `（读取时以 ${anchor.document_uid} 替代 title，不要同时提交二者）` : ''}`)
  const relationLines = (value?.retraveler_relations || []).map((item) =>
    `- 终末地角色：${item.endfield_name}；泰拉记忆原型：${item.terra_memory_prototype || '未登记'}；` +
      `状态：${item.relation_status}。这是跨游戏关系，不是人物别名。`)
  const warnings = [...(data.errors || []),
    ...(value?.local_source_mapping_warning ? [value.local_source_mapping_warning] : [])]
  // 只有警告或跨游戏关系、没有回答材料和原文定位时，同样视为“无材料”并给出下一步。
  // 仅面向模型的渲染传入 args；证据板等用户侧展示不混入操作提示。
  const guidance = args && !answerContext.trim() && !anchorLines.length
    ? emptyCloudSearchGuidance(args, {
      routeFallback: (data.errors || []).some((item) => item?.stage === 'route_fallback'),
    }) : ''
  return [answerContext.trim(), guidance, relationLines.length
    ? `## 再旅者对应关系（人工审校附属字段）\n${relationLines.join('\n')}` : '',
  anchorLines.length ? `## 可读取原文\n${anchorLines.join('\n')}` : '',
    warnings.length ? `## 警告\n${warnings.map((item) => item.message || item).join('\n')}` : '']
    .filter(Boolean).join('\n\n')
}

/**
 * Activity-wide summaries the server attaches to every item of the same activity (several
 * thousand characters each). content_mode=none drops them like other body text; otherwise each
 * distinct summary is shown once and later items point back to the item that carries it.
 */
const ACTIVITY_SUMMARY_FIELDS = ['reviewed_story_summary']
function compactActivitySummaries(items, contentMode) {
  const firstRank = new Map()
  return items.map((item, index) => {
    if (!item || typeof item !== 'object') return item
    const copy = { ...item }
    for (const field of ACTIVITY_SUMMARY_FIELDS) {
      const text = copy[field]
      if (typeof text !== 'string' || !text) continue
      if (contentMode === 'none') { delete copy[field]; continue }
      const rank = item.selected_rank || index + 1
      if (firstRank.has(text)) copy[field] = `（与 selected_rank=${firstRank.get(text)} 的同名字段相同，已省略）`
      else firstRank.set(text, rank)
    }
    return copy
  })
}

export function projectCloudInspect(value, { contentMode } = {}) {
  const data = value?.data || {}
  const mappings = value?.local_source_mappings || []
  const items = compactActivitySummaries(addSourceAnchors(data.items || [], anchorIndex(mappings)), contentMode)
  return withoutEmptyMetadata(withoutNoSignalMetadata(withoutOpaqueIdentifiers({ tool_name: 'cloud_inspect',
    status: 'ok', payload: {
      code: value?.code, anchor_points: projectedAnchorPoints(mappings), data: { ...data, items },
      ...(value?.local_source_mapping_warning ? { warnings: [value.local_source_mapping_warning] } : {}),
    } })))
}
