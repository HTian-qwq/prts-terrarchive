/** Durable investigation portfolios, shared by Host UI and agent preset instances. */
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from '../lib/runtime/zod.js'
import { inspectPortfolio, noteUserChange, reviewSummary, receivedByAgent } from './investigation-review.js'
import { originalQuotation, sourceRecovery } from './investigation-validation.js'

const id = z.string().min(1).max(512)
const short = z.string().max(512)
const point = z.object({ x: z.number().finite().min(-20).max(20), y: z.number().finite().min(-12).max(12) })
const range = z.object({ start: z.number().int().positive(), end: z.number().int().positive() })
export const clueKinds = ['excerpt', 'finding', 'time', 'relation', 'question', 'contrast']
const sourceSchema = z.object({
  id, sourceId: id, title: short, kind: z.string().max(80), origin: z.enum(['local', 'cloud', 'web']),
  state: z.enum(['found', 'read']), agentRead: z.boolean(), agentReceived: z.boolean().optional(), excerpt: z.string().max(4000),
  content: z.string().max(64000).optional(), contentTruncated: z.boolean().optional(),
  // Only trusted tool receipts populate these fragments; callers cannot import trust.
  fragments: z.array(z.object({ content: z.string().max(64000), ranges: z.array(range).max(256), callId: short })).max(256).default([]),
  documentId: z.string().max(2048).optional(), documentUid: z.string().max(512).optional(),
  sourceRef: z.string().max(2048).optional(), dataVersion: z.string().max(128).optional(),
  url: z.string().max(4096).optional(), lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(), ranges: z.array(range).max(256).default([]),
  callId: short, updatedAt: z.string(), contentHash: z.string(),
})
const referenceSchema = z.object({ source_id: id, quote: z.string().max(3000).optional(),
  line_start: z.number().int().positive().optional(), line_end: z.number().int().positive().optional() })
export const clueSchema = z.object({
  id, kind: z.enum(clueKinds), title: z.string().min(1).max(120), summary: z.string().max(480), detail: z.string().max(12000),
  interpretation: z.enum(['observation', 'inference', 'question']), status: z.enum(['active', 'unresolved', 'superseded', 'retracted']),
  importance: z.enum(['key', 'supporting', 'background']), sources: z.array(referenceSchema).max(32),
  contentRevision: z.number().int().nonnegative(), layoutRevision: z.number().int().nonnegative(),
  authoredBy: z.enum(['agent', 'user']), editedBy: z.enum(['agent', 'user']),
  createdAt: z.string(), updatedAt: z.string(), styleSeed: z.number().int(), variant: z.number().int().min(0).max(2),
  position: point.optional(), scale: z.number().min(.5).max(2).optional(), rotation: z.number().min(-30).max(30).optional(),
  userLayoutLocked: z.boolean(), mergedInto: id.optional(),
})
const relationSchema = z.object({ id, from: id, to: id, type: z.enum(['supports', 'contradicts', 'precedes', 'relates']), label: z.string().max(100) })
const inboxEntrySchema = z.object({ source_id: id, note: z.string().max(600),
  status: z.enum(['pending', 'promoted', 'removed']), addedBy: z.enum(['agent', 'user']),
  addedAt: z.string(), updatedAt: z.string(), removedBy: z.enum(['agent', 'user']).optional(), clueIds: z.array(id).max(128) })
const boardStateSchema = z.object({ id, title: z.string().min(1).max(120), objective: z.string().min(1).max(2000),
  createdAt: z.string(), updatedAt: z.string(), knowledgeRevision: z.number().int().nonnegative(), layoutRevision: z.number().int().nonnegative(),
  clues: z.array(clueSchema).max(512), relations: z.array(relationSchema).max(1024),
  evidenceInbox: z.array(inboxEntrySchema).max(512).default([]), inboxRevision: z.number().int().nonnegative().default(0),
  openQuestions: z.array(z.string().max(500)).max(32), nextClue: z.number().int().positive(),
})
const reportSchema = z.object({ id, version: z.number().int().positive(), title: z.string().min(1).max(180),
  summary: z.string().max(1000), markdown: z.string().min(1).max(120000), publishedAt: z.string(), runId: id,
  basisKnowledgeRevision: z.number().int(), clues: z.array(clueSchema).max(128), sources: z.array(sourceSchema).max(4096),
  boardSnapshot: boardStateSchema.extend({ sources: z.array(sourceSchema).max(4096) }).optional() })
const boardSchema = boardStateSchema.extend({ reports: z.array(reportSchema).max(128) })
const runSchema = z.object({ id, boardId: id, turnId: short, reason: z.string().max(500), startedAt: z.string(),
  status: z.enum(['running', 'completed', 'interrupted', 'error']), endedAt: z.string().optional() })
export const portfolioSchema = z.object({ schemaVersion: z.literal(1), sessionId: id, commitSeq: z.number().int().nonnegative(),
  boards: z.array(boardSchema).max(128), runs: z.array(runSchema).max(4096), sources: z.array(sourceSchema).max(4096),
  nextSource: z.number().int().positive(), mutations: z.record(z.string(), z.object({ hash: z.string(), result: z.json() })),
  migrations: z.array(z.string().max(512)).max(128),
  rack: z.array(z.object({ source_id: id, addedAt: z.string() })).max(512).default([]),
  rackRevision: z.number().int().nonnegative().default(0),
  attention: z.array(z.object({ key: z.string().max(2048), area: z.enum(['rack', 'board', 'inbox']),
    board_id: id.optional(), item_id: id.optional(), title: short, action: z.string().max(32),
    revision: z.number().int().nonnegative(), updated_at: z.string() })).max(16384).default([]),
  /** One model-written investigation goal per turn, for the workbench header; never shown to the Agent. */
  goals: z.array(z.object({ turn: short, goal: z.string().max(200), at: z.string() })).max(256).default([]),
  /** Sources the Agent declared it used for each turn's answer (cite_sources); the answer's reference list. */
  citations: z.array(z.object({ turn: short, at: z.string(),
    sources: z.array(referenceSchema.extend({ note: z.string().max(200).optional(), title: z.string().max(512).optional() })).max(64) })).max(512).default([]),
})

/**
 * Boards live in a library shared by every PRTS session: one record per board with the sources
 * its clues, evidence box and reports cite, plus an index for listing. Session portfolios keep
 * their own receipts, runs, notices, goals and citations; their `boards` stay empty once migrated.
 */
const boardDocSchema = z.object({ schemaVersion: z.literal(1), boardId: id, commitSeq: z.number().int().nonnegative(),
  board: boardSchema, sources: z.array(sourceSchema).max(8192),
  sessions: z.array(z.object({ sessionId: id, at: z.string() })).max(64).default([]) })
const libraryRowSchema = z.object({ id, title: z.string().max(120), objective: z.string().max(2000), createdAt: z.string(), updatedAt: z.string(),
  knowledgeRevision: z.number().int().nonnegative(), layoutRevision: z.number().int().nonnegative(), inboxRevision: z.number().int().nonnegative(),
  pendingEvidenceCount: z.number().int().nonnegative(), clueCount: z.number().int().nonnegative(),
  reportVersion: z.number().int().nonnegative(), reportStale: z.boolean(), sessions: z.array(id).max(64).default([]) })
const librarySchema = z.object({ schemaVersion: z.literal(1), commitSeq: z.number().int().nonnegative(), boards: z.array(libraryRowSchema).max(4096),
  /** Set once every pre-library session holding boards has been migrated. */
  legacyScanned: z.boolean().default(false) })
export const LIBRARY_MIGRATION = 'library-v1'

const clone = value => structuredClone(value)
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const now = () => new Date().toISOString()
const bounded = (value, length = 512) => typeof value === 'string' ? value.slice(0, length) : ''
export function investigationError(code, message, details = {}) { return Object.assign(new Error(message), { code, details }) }
function requireValue(condition, message, code = 'INVALID_INVESTIGATION') { if (!condition) throw investigationError(code, message) }
function abort(signal) { if (signal?.aborted) throw investigationError('CANCELLED', '调查操作已取消') }
function safeUrl(value) {
  if (!value) return undefined
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 4096 ? url.href : undefined } catch { return undefined }
}
function validateSession(value) { requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= 512, '需要有效的会话 ID'); return value }
function freshPortfolio(sessionId) { return { schemaVersion: 1, sessionId, commitSeq: 0, boards: [], runs: [], sources: [], nextSource: 1, mutations: {}, migrations: [] } }
function boardOf(portfolio, boardId) { const board = portfolio.boards.find(row => row.id === boardId); requireValue(board, '该调查板不存在于当前会话', 'INVESTIGATION_NOT_FOUND'); return board }
function requireRun(portfolio, boardId, runId, turnId) {
  const run = portfolio.runs.find(row => row.id === runId)
  requireValue(run?.boardId === boardId && run.status === 'running' && run.turnId === String(turnId ?? ''), '本次运行未绑定到这块调查板，或已经结束；请重新选择调查', 'INVESTIGATION_RUN_MISMATCH')
  return run
}
function newBoard(portfolio, title, objective) {
  requireValue(portfolio.boards.length < 128, '当前会话最多 128 块调查板，已有板仍可继续使用', 'INVESTIGATION_CAPACITY')
  const board = boardSchema.parse({ id: `B-${randomUUID()}`, title, objective,
    createdAt: now(), updatedAt: now(), knowledgeRevision: 0, layoutRevision: 0, clues: [], relations: [], reports: [], openQuestions: [], nextClue: 1 })
  portfolio.boards.push(board)
  return board
}
/** One running run per turn: binding another board interrupts the turn's previous run. */
function bindRun(portfolio, board, turnId, reason) {
  const turn = String(turnId || '')
  for (const previous of portfolio.runs) if (previous.turnId === turn && previous.boardId !== board.id && previous.status === 'running') { previous.status = 'interrupted'; previous.endedAt = now() }
  const same = portfolio.runs.find(run => run.turnId === turn && run.boardId === board.id && run.status === 'running')
  if (same) return same
  const run = { id: `run-${randomUUID()}`, boardId: board.id, turnId: bounded(turn), reason: bounded(reason, 500), startedAt: now(), status: 'running' }
  portfolio.runs.push(run)
  return run
}
/**
 * Writes may omit open: a missing run_id binds the given board for this turn, and new_board
 * creates one inside the same atomic mutation, so a rejected batch never leaves an empty board.
 */
function writableBoard(portfolio, args, turnId) {
  if (!args.board_id && args.new_board) {
    requireValue(typeof args.new_board.title === 'string' && args.new_board.title.trim() && typeof args.new_board.objective === 'string' && args.new_board.objective.trim(),
      'new_board 需要 title 与 objective')
    const board = newBoard(portfolio, args.new_board.title.trim(), args.new_board.objective.trim())
    return { board, run: bindRun(portfolio, board, turnId, args.new_board.reason || '首次写入时新建'), created: true }
  }
  requireValue(typeof args.board_id === 'string' && args.board_id, '需要 board_id；新建调查时改用 new_board', 'INVESTIGATION_NOT_FOUND')
  const board = boardOf(portfolio, args.board_id)
  const run = args.run_id ? requireRun(portfolio, board.id, args.run_id, turnId) : bindRun(portfolio, board, turnId, '写入时延续')
  return { board, run, created: false }
}
function sourceIdentity(source) { return source.documentUid || source.documentId ? JSON.stringify([source.dataVersion || '', source.documentUid || source.documentId]) : source.url ? `url:${source.url.replace(/#.*$/, '')}` : `id:${JSON.stringify([source.dataVersion || '', source.sourceId || source.id])}` }
function uniqueRanges(values) {
  return [...new Map(values.filter(r => Number.isSafeInteger(r?.start) && r.start > 0 && Number.isSafeInteger(r.end) && r.end >= r.start).map(r => [`${r.start}:${r.end}`, { start: r.start, end: r.end }])).values()].slice(-256)
}
function normalizeSource(source, alias, callId, trusted) {
  const read = trusted && (source.agentRead === true || source.state === 'read')
  const body = bounded(source.content, 64000)
  return sourceSchema.parse({ id: alias, sourceId: bounded(source.sourceId || source.id, 512), title: bounded(source.title),
    kind: bounded(source.kind || 'source', 80), origin: ['local', 'cloud', 'web'].includes(source.origin) ? source.origin : 'local',
    state: read ? 'read' : 'found', agentRead: read, agentReceived: trusted, excerpt: bounded(source.excerpt, 4000), ...(body ? { content: body } : {}),
    contentTruncated: !!source.contentTruncated || typeof source.content === 'string' && source.content.length > 64000,
    ...Object.fromEntries(['documentId', 'documentUid', 'sourceRef', 'dataVersion'].filter(key => typeof source[key] === 'string' && source[key]).map(key => [key, bounded(source[key], key === 'dataVersion' ? 128 : key === 'documentUid' ? 512 : 2048)])),
    ...(safeUrl(source.url) ? { url: safeUrl(source.url) } : {}),
    ...(Number.isSafeInteger(source.lineStart) && source.lineStart > 0 ? { lineStart: source.lineStart } : {}),
    ...(Number.isSafeInteger(source.lineEnd) && source.lineEnd > 0 ? { lineEnd: source.lineEnd } : {}),
    ranges: read ? uniqueRanges([...(source.readRanges || source.ranges || []), ...(source.lineStart ? [{ start: source.lineStart, end: source.lineEnd || source.lineStart }] : [])]) : [],
    callId: bounded(callId), updatedAt: now(), contentHash: hash(body || bounded(source.excerpt, 4000)),
  })
}
function readingFragments(source) {
  if (!source?.agentRead) return []
  if (source.fragments?.length) return source.fragments
  const content = source.content || source.excerpt
  if (!content) return []
  // A legacy body belongs to its last read page, not to the union of past ranges.
  const ranges = source.lineStart ? [{ start: source.lineStart, end: source.lineEnd || source.lineStart }]
    : source.ranges?.length === 1 ? source.ranges : []
  return [{ content, ranges, callId: source.callId }]
}
function mergeReadingFragments(previous, item) {
  const fragments = [...new Map([...readingFragments(previous), ...readingFragments(item)]
    .map(f => [hash([f.content, f.ranges]), f])).values()]
  requireValue(fragments.length <= 256 && fragments.reduce((n, f) => n + f.content.length, 0) <= 512000,
    '这份资料的已读片段已达保存上限；已有片段保留，本次阅读尚未保存', 'INVESTIGATION_CAPACITY')
  return fragments
}
function sourceMetadata({ content, fragments, ...source }) { return clone(source) }
function ingestSources(portfolio, incoming, callId, trusted) {
  const aliases = {}
  for (const raw of incoming.slice(0, 128)) {
    if (!raw?.title || !(raw.id || raw.sourceId)) continue
    const identity = sourceIdentity(raw)
    const previous = portfolio.sources.find(source => sourceIdentity(source) === identity
      || !raw.documentUid && !raw.documentId && !raw.url && source.dataVersion === raw.dataVersion
        && source.sourceId === (raw.sourceId || raw.id))
    if (!previous) requireValue(portfolio.sources.length < 4096, '当前会话来源记录已满；已保存的资料不会删除', 'INVESTIGATION_CAPACITY')
    const item = normalizeSource(raw, previous?.id || `R${String(portfolio.nextSource++).padStart(4, '0')}`, callId, trusted)
    item.fragments = mergeReadingFragments(previous, item)
    aliases[raw.sourceId || raw.id] = item.id
    if (previous) {
      // A later search hit must not turn a read source back into a summary.
      const preferOld = previous.agentRead && !item.agentRead
      Object.assign(previous, { ...item, agentReceived: receivedByAgent(previous) || item.agentReceived, ...preferOld ? { state: previous.state, agentRead: true,
        excerpt: previous.excerpt, content: previous.content, contentTruncated: previous.contentTruncated, contentHash: previous.contentHash,
        callId: previous.callId } : {}, ranges: uniqueRanges([...previous.ranges, ...item.ranges]) })
    } else portfolio.sources.push(item)
  }
  return aliases
}
const looseTitle = value => String(value || '').normalize('NFKC').replace(/\s*[·/／]\s*/gu, '·').replace(/\s+/gu, '').toLowerCase()
/**
 * A reference names a source by R number, by the document_uid / source id the retrieval tools
 * returned, or by its full title, so citing needs no separate source-directory lookup.
 * When several sources match, a citation with lines or a quote prefers those actually read.
 */
function sourceCandidates(portfolio, key, needsRead) {
  const direct = portfolio.sources.find(row => row.id === key)
  if (direct) return [direct]
  let matches = portfolio.sources.filter(row => row.sourceId === key || row.documentUid === key)
  if (!matches.length) matches = portfolio.sources.filter(row => row.title === key)
  if (!matches.length && looseTitle(key)) matches = portfolio.sources.filter(row => looseTitle(row.title) === looseTitle(key))
  if (matches.length > 1 && needsRead) {
    const read = matches.filter(row => row.agentRead)
    if (read.length) matches = read
  }
  // One document seen in several tool calls is one source; distinct versions stay ambiguous.
  if (matches.length > 1 && new Set(matches.map(row => `${row.dataVersion || ''}\0${row.documentUid || row.documentId || row.url || row.id}`)).size === 1) matches = [matches[0]]
  return matches
}
function resolveReferences(portfolio, incoming) {
  requireValue(Array.isArray(incoming) && incoming.length <= 32, 'sources 必须是最多 32 项的来源引用列表')
  return incoming.map(raw => {
    const ref = referenceSchema.parse(raw)
    const aliases = sourceCandidates(portfolio, ref.source_id, Boolean(ref.line_start || ref.line_end || ref.quote))
    requireValue(aliases.length <= 1, `来源 ${ref.source_id} 对应多份资料（${aliases.slice(0, 4).map(s => `${s.id}《${s.title}》`).join('、')}），请改用其中的 R 编号`, 'INVESTIGATION_SOURCE_AMBIGUOUS')
    const source = aliases[0]
    requireValue(source, `来源 ${ref.source_id} 未在当前会话返回；请先用检索或阅读工具取得该资料，或用 investigation_get(section="sources", query=标题) 核对`, 'INVESTIGATION_SOURCE_MISSING')
    if (ref.line_start || ref.line_end) {
      requireValue(ref.line_start && ref.line_end && ref.line_end >= ref.line_start, '引用行范围不完整')
      if (!source.agentRead || !source.ranges.some(r => r.start <= ref.line_start && r.end >= ref.line_end)) {
        throw investigationError('INVESTIGATION_SOURCE_UNREAD', '引用的行范围不在实际已读范围内', sourceRecovery(source, ref))
      }
    }
    if (ref.quote) {
      const fragments = readingFragments(source)
      const bodies = fragments.length ? fragments.filter(f => !ref.line_start
        || f.ranges.some(r => r.start <= ref.line_start && r.end >= ref.line_end)).map(f => f.content)
        : [source.content || source.excerpt]
      let original = null
      for (const body of bodies) {
        original = originalQuotation(body, ref.quote)
        if (original !== null) break
      }
      if (original === null) throw investigationError('INVESTIGATION_QUOTE_MISMATCH',
        `来源 ${source.id} 的摘录不在保存的对应片段内；请读取对应原文或修正引文`, sourceRecovery(source, ref))
      ref.quote = original
    }
    return { ...ref, source_id: source.id }
  })
}
function cluePatch(portfolio, board, change, actor, mapping) {
  const previous = change.id ? board.clues.find(row => row.id === change.id) : undefined
  requireValue(!change.id || previous, `线索 ${change.id} 不存在；新建请省略 id、使用 client_key，后续更新使用 returned created_ids`, 'INVESTIGATION_CLUE_MISSING')
  const action = change.action || 'upsert'
  if (action === 'layout') {
    requireValue(previous, '布局修改需要已有线索')
    if (change.expected_layout_revision !== undefined) requireValue(previous.layoutRevision === change.expected_layout_revision, '线索布局已更新，请刷新后重试', 'INVESTIGATION_CONFLICT')
    requireValue(actor === 'user', 'Agent 不设置纸片坐标')
    for (const key of ['position', 'scale', 'rotation']) if (change[key] !== undefined) previous[key] = change[key]
    previous.userLayoutLocked = true; previous.layoutRevision++; board.layoutRevision++
    clueSchema.parse(previous)
    return previous
  }
  if (previous && actor === 'user') requireValue(change.expected_content_revision === previous.contentRevision, '这条线索已经更新，请先读取新内容再编辑', 'INVESTIGATION_CONFLICT')
  if (action === 'retract') {
    requireValue(previous, '撤回需要已有线索')
    requireValue(actor === 'user' || previous.editedBy !== 'user', '用户编辑过的线索不能由 Agent 直接撤回', 'INVESTIGATION_USER_EDIT')
    previous.status = 'retracted'; previous.contentRevision++; previous.updatedAt = now(); previous.editedBy = actor
    return previous
  }
  requireValue(action === 'upsert', '不支持的线索操作')
  if (!previous) requireValue(board.clues.length < 512, '这块板已达到 512 条线索，已有内容仍保留', 'INVESTIGATION_CAPACITY')
  if (previous?.editedBy === 'user' && actor === 'agent') {
    for (const key of ['title', 'summary', 'detail', 'kind', 'status', 'interpretation']) requireValue(change[key] === undefined || change[key] === previous[key], '这条线索已由用户编辑；可补充来源，不能直接覆盖用户内容', 'INVESTIGATION_USER_EDIT')
  }
  const clueId = previous?.id || `C${String(board.nextClue++).padStart(3, '0')}`
  const seed = parseInt(hash(`${board.id}:${clueId}`).slice(0, 7), 16)
  const next = previous || { id: clueId, kind: 'finding', title: '', summary: '', detail: '', interpretation: 'observation',
    status: 'active', importance: 'supporting', sources: [], contentRevision: 0, layoutRevision: 0,
    authoredBy: actor, editedBy: actor, createdAt: now(), updatedAt: now(), styleSeed: seed,
    variant: board.clues.length % 3, userLayoutLocked: false }
  for (const key of ['kind', 'title', 'summary', 'detail', 'interpretation', 'status', 'importance']) if (change[key] !== undefined) next[key] = change[key]
  if (change.sources !== undefined) {
    const incoming = resolveReferences(portfolio, change.sources)
    next.sources = [...new Map([...next.sources, ...incoming].map(ref => [JSON.stringify(ref), ref])).values()]
  }
  if (next.kind === 'question') next.interpretation = 'question'
  if (next.interpretation === 'observation' && actor === 'agent' && next.kind !== 'question') requireValue(next.sources.length, '观察或原文证据需要来源；无来源的研究方向请标为 question/inference')
  if (!previous && actor === 'user') for (const key of ['position', 'scale', 'rotation']) if (change[key] !== undefined) {
    next[key] = change[key]; next.userLayoutLocked = true
  }
  next.updatedAt = now(); next.contentRevision++
  if (previous?.editedBy !== 'user' || actor === 'user') next.editedBy = actor
  const checked = clueSchema.parse(next)
  if (previous) Object.assign(previous, checked); else board.clues.push(checked)
  if (change.client_key) mapping[change.client_key] = clueId
  return checked
}
/** Two source ids name the same document: equal, or a session source whose board id is the other. */
function sameSource(portfolio, left, right) {
  if (left === right) return true
  const key = value => { if (isBoardSourceId(value)) return value; const source = portfolio?.sources.find(row => row.id === value); return source ? boardSourceId(source) : value }
  return key(left) === key(right)
}
function pendingEvidence(board) { return board.evidenceInbox.filter(item => item.status === 'pending') }
function checkInboxRevision(board, revision) {
  requireValue(Number.isSafeInteger(revision) && revision === board.inboxRevision, '证据盒已经更新，请刷新后重试', 'INVESTIGATION_INBOX_CONFLICT')
}
function changeInbox(portfolio, board, changes, actor) {
  requireValue(Array.isArray(changes) && changes.length > 0 && changes.length <= 20, '每次整理证据盒需要 1–20 项变更')
  let changed = false
  for (const change of changes) {
    const source = portfolio.sources.find(s => s.id === change.source_id || s.sourceId === change.source_id)
    requireValue(source, '只能暂存本会话实际返回的资料；先读取有效来源编号', 'INVESTIGATION_SOURCE_MISSING')
    let item = board.evidenceInbox.find(row => sameSource(portfolio, row.source_id, source.id))
    requireValue(['add', 'remove'].includes(change.action), '证据盒仅支持 add 或 remove')
    if (change.action === 'remove') {
      requireValue(item?.status === 'pending', '这份资料已经不在待整理盒中', 'INVESTIGATION_INBOX_CONFLICT')
      requireValue(actor === 'user' || item.addedBy !== 'user', '用户放入的重点材料请整理上板或保留，不要自动移出', 'INVESTIGATION_USER_EDIT')
      item.status = 'removed'; item.removedBy = actor; item.updatedAt = now(); changed = true
    } else {
      requireValue(typeof change.note === 'string' && change.note.length <= 600, '请用 600 字以内说明待核对的问题')
      if (item?.status === 'pending') continue // Same document has one slot; do not overwrite the user's note.
      requireValue(actor === 'user' || !(item?.status === 'removed' && item.removedBy === 'user'), '用户已移出这份材料，不要自动放回', 'INVESTIGATION_USER_EDIT')
      if (!item) {
        requireValue(board.evidenceInbox.length < 512, '这块板的证据盒已达容量上限，已有材料仍保留', 'INVESTIGATION_CAPACITY')
        item = { source_id: source.id, note: '', status: 'pending', addedBy: actor, addedAt: now(), updatedAt: now(), clueIds: [] }
        board.evidenceInbox.push(item)
      }
      delete item.removedBy
      Object.assign(item, { note: change.note, status: 'pending', addedBy: actor, addedAt: now(), updatedAt: now(), clueIds: [] }); changed = true
    }
  }
  if (changed) { board.inboxRevision++; board.updatedAt = now() }
}
function consumeEvidence(board, clues, portfolio) {
  let changed = false
  for (const item of pendingEvidence(board)) {
    const linked = clues.filter(c => !['retracted', 'superseded'].includes(c.status) && c.sources.some(ref => sameSource(portfolio, ref.source_id, item.source_id)))
    if (linked.length) { item.status = 'promoted'; item.clueIds = linked.map(c => c.id); item.updatedAt = now(); changed = true }
  }
  if (changed) board.inboxRevision++
}
function citationView(portfolio, rows) {
  return rows.map(row => ({ ...clone(row), sources: row.sources.map(ref => ({ ...clone(ref),
    source: sourceMetadata(portfolio.sources.find(s => s.id === ref.source_id) || { id: ref.source_id, title: ref.title || ref.source_id }) })) }))
}
function boardSummary(board, portfolio) {
  const latest = board.reports.at(-1), run = [...portfolio.runs].reverse().find(run => run.boardId === board.id)
  return { id: board.id, title: board.title, objective: board.objective, updatedAt: board.updatedAt,
    knowledgeRevision: board.knowledgeRevision, layoutRevision: board.layoutRevision, inboxRevision: board.inboxRevision, pendingEvidenceCount: pendingEvidence(board).length,
    clueCount: board.clues.filter(c => !['retracted', 'superseded'].includes(c.status)).length,
    reportVersion: latest?.version || 0, reportStale: !!latest && latest.basisKnowledgeRevision !== board.knowledgeRevision,
    run: run ? clone(run) : null }
}

/** Board-library source ids derive from document identity, so every session maps a document to one id. */
const boardSourceId = source => `S${hash(sourceIdentity(source)).slice(0, 12)}`
const isBoardSourceId = value => /^S[0-9a-f]{12}$/.test(String(value))
function mergeBoardSource(existing, incoming, sourceId) {
  if (!existing) return { ...clone(incoming), id: sourceId }
  const read = existing.agentRead || incoming.agentRead
  let fragments = existing.fragments || []
  try { fragments = mergeReadingFragments(existing, incoming) } catch { /* keep the stored fragments at capacity */ }
  return { ...existing, ...(incoming.agentRead || !existing.agentRead ? clone(incoming) : {}), id: sourceId, agentRead: read, state: read ? 'read' : 'found',
    agentReceived: Boolean(existing.agentReceived || incoming.agentReceived), ranges: uniqueRanges([...existing.ranges, ...incoming.ranges]), fragments }
}
/**
 * After a write over a combined view (session sources + board sources), keep the board and the
 * sources it cites: session sources the board now references are copied in under board ids, and
 * every reference — clues, evidence box, reports and their snapshots — is rewritten to them.
 */
function splitBoard(view, previous) {
  const board = previous ? view.boards.find(row => row.id === previous.board.id) : view.boards[0]
  if (!board) return null
  const sources = new Map((previous?.sources || []).map(source => [source.id, source]))
  const moved = new Map()
  const absorb = sourceId => {
    if (sources.has(sourceId) && isBoardSourceId(sourceId)) return sourceId
    if (moved.has(sourceId)) return moved.get(sourceId)
    const source = view.sources.find(row => row.id === sourceId)
    if (!source) return sourceId
    const next = boardSourceId(source)
    sources.set(next, mergeBoardSource(sources.get(next), source, next))
    moved.set(sourceId, next)
    return next
  }
  const rewriteClues = clues => {
    for (const clue of clues || []) {
      for (const ref of clue.sources || []) ref.source_id = absorb(ref.source_id)
      clue.sources = [...new Map((clue.sources || []).map(ref => [JSON.stringify(ref), ref])).values()]
    }
  }
  rewriteClues(board.clues)
  for (const item of board.evidenceInbox) item.source_id = absorb(item.source_id)
  for (const report of board.reports) {
    for (const source of report.sources) source.id = absorb(source.id)
    rewriteClues(report.clues)
    if (report.boardSnapshot) {
      rewriteClues(report.boardSnapshot.clues)
      for (const item of report.boardSnapshot.evidenceInbox || []) item.source_id = absorb(item.source_id)
      for (const source of report.boardSnapshot.sources || []) source.id = absorb(source.id)
    }
  }
  return { board, sources: [...sources.values()] }
}
function libraryRow(doc) {
  const board = doc.board, latest = board.reports.at(-1)
  return libraryRowSchema.parse({ id: board.id, title: board.title, objective: board.objective, createdAt: board.createdAt, updatedAt: board.updatedAt,
    knowledgeRevision: board.knowledgeRevision, layoutRevision: board.layoutRevision, inboxRevision: board.inboxRevision,
    pendingEvidenceCount: pendingEvidence(board).length, clueCount: board.clues.filter(c => !['retracted', 'superseded'].includes(c.status)).length,
    reportVersion: latest?.version || 0, reportStale: !!latest && latest.basisKnowledgeRevision !== board.knowledgeRevision,
    sessions: doc.sessions.map(row => row.sessionId) })
}
function rowSummary(row, portfolio) {
  const run = [...(portfolio?.runs || [])].reverse().find(item => item.boardId === row.id)
  const { sessions, ...summary } = row
  return { ...summary, run: run ? clone(run) : null, sessionCount: sessions.length, inThisSession: sessions.includes(portfolio?.sessionId) }
}

/**
 * Sessions whose saved portfolio still holds boards, found in a JSON storage directory
 * ($DSH_HOME/storages). The domain API cannot enumerate domains, so the one-time library
 * migration reads the default backend's files; other backends migrate when a session opens.
 */
export async function legacySessionsFromStorageDir(directory) {
  let names = []
  try { names = await readdir(directory) } catch { return [] }
  const sessions = new Set()
  const visit = value => {
    if (!value || typeof value !== 'object') return
    if (typeof value.sessionId === 'string' && Array.isArray(value.boards)) { if (value.boards.length) sessions.add(value.sessionId); return }
    for (const child of Object.values(value)) visit(child)
  }
  for (const name of names.filter(file => /^prts_inv_[0-9a-f]{32}\.json$/.test(file))) {
    try { visit(JSON.parse(await readFile(join(directory, name), 'utf8'))) } catch { /* unreadable files are skipped; that session migrates when it opens */ }
  }
  return [...sessions]
}

/** One instance per storageDomain service, not one per agent plugin instance. */
export function createInvestigationStore(storageDomain, { legacySessions } = {}) {
  const domains = new Map(), snapshots = new Map(), listeners = new Map(), pendingReceipts = new Map()
  const boardTables = new Map(), locks = new Map()
  let disposed = false, library = null, libraryState = { schemaVersion: 1, commitSeq: 0, boards: [] }
  async function ensureLibrary() {
    requireValue(!disposed, '调查服务已关闭', 'INVESTIGATION_CLOSED')
    library ??= (async () => {
      // Every investigation domain names its one table `portfolios`; the domain name tells them apart.
      const domain = await storageDomain.open({ name: 'prts_inv_library', version: 1, layout: 'single', tables: { portfolios: { valueSchema: librarySchema } } })
      const table = domain.table('portfolios')
      if (!table.get('state')) await table.put('state', { schemaVersion: 1, commitSeq: 0, boards: [] })
      libraryState = librarySchema.parse(clone(table.get('state')))
      return { domain, table }
    })()
    library.catch(() => { library = null })
    return library
  }
  async function boardTable(boardId) {
    if (!boardTables.has(boardId)) {
      const loading = storageDomain.open({ name: `prts_board_${hash(boardId).slice(0, 32)}`, version: 1, layout: 'single',
        tables: { portfolios: { valueSchema: boardDocSchema } } }).then(domain => ({ domain, table: domain.table('portfolios') }))
      boardTables.set(boardId, loading)
      loading.catch(() => boardTables.delete(boardId))
    }
    return boardTables.get(boardId)
  }
  /** A board record, or null; boards absent from the index are never opened (no empty records). */
  async function readBoard(boardId) {
    await ensureLibrary()
    if (!libraryState.boards.some(row => row.id === boardId)) return null
    const value = (await boardTable(boardId)).table.get('state')
    return value ? boardDocSchema.parse(clone(value)) : null
  }
  /** Serialises work on one board across sessions; the store is shared by every session in the process. */
  function withLock(key, task) {
    const previous = locks.get(key) || Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => {}, () => {})
    locks.set(key, tail)
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key) })
    return run
  }
  let legacyScan = null
  /** Once per library: migrate sessions that saved boards before the library existed. */
  function scanLegacy() {
    legacyScan ??= (async () => {
      const { table } = await ensureLibrary()
      if (libraryState.legacyScanned || !legacySessions) return
      for (const sessionId of await legacySessions()) { try { await ensure(sessionId) } catch { /* that session migrates when it next opens */ } }
      const next = await table.update('state', current => ({ ...librarySchema.parse(clone(current)), legacyScanned: true }))
      libraryState = librarySchema.parse(clone(next))
    })()
    legacyScan.catch(() => { legacyScan = null })
    return legacyScan
  }
  const combinedSeq = sessionId => (snapshots.get(sessionId)?.commitSeq || 0) + libraryState.commitSeq
  function notifyAll() {
    for (const [sessionId, rows] of listeners) for (const listener of [...rows]) { try { listener(combinedSeq(sessionId)) } catch {} }
  }
  async function writeBoard(split, previous, sessionId) {
    const doc = boardDocSchema.parse({ schemaVersion: 1, boardId: split.board.id, commitSeq: (previous?.commitSeq || 0) + 1, board: split.board, sources: split.sources,
      sessions: [...(previous?.sessions || []).filter(row => row.sessionId !== sessionId), { sessionId, at: now() }].slice(-64) })
    requireValue(Buffer.byteLength(JSON.stringify(doc)) <= 32 * 1024 * 1024, '这块调查板的数据已达 32 MiB，本次变更尚未保存', 'INVESTIGATION_CAPACITY')
    const { table: lib } = await ensureLibrary()
    if (!previous) requireValue(libraryState.boards.length < 4096, '调查板库已达 4096 块，已有调查板仍可继续使用', 'INVESTIGATION_CAPACITY')
    await (await boardTable(doc.boardId)).table.put('state', doc)
    const next = await lib.update('state', current => {
      const state = librarySchema.parse(clone(current))
      state.boards = [...state.boards.filter(row => row.id !== doc.boardId), libraryRow(doc)]
      state.commitSeq++
      return state
    })
    libraryState = librarySchema.parse(clone(next))
    notifyAll()
    return doc
  }
  /**
   * One board write from one session: the session mutation (idempotency, runs, notices, session
   * sources) and the board record. The apply callback sees the classic portfolio shape with this
   * board in `boards` and its sources appended, so the existing board logic applies unchanged.
   */
  async function boardTransaction(sessionId, boardId, key, input, apply, signal) {
    await ensure(sessionId); await ensureLibrary()
    if (boardId) requireValue(libraryState.boards.some(row => row.id === boardId), '该调查板不存在；用 investigation_get 查看已有调查板', 'INVESTIGATION_NOT_FOUND')
    return withLock(boardId ? `board:${boardId}` : `create:${randomUUID()}`, async () => {
      const previous = boardId ? await readBoard(boardId) : null
      if (boardId) requireValue(previous, '该调查板不存在；用 investigation_get 查看已有调查板', 'INVESTIGATION_NOT_FOUND')
      let split = null
      const result = await mutate(sessionId, key, input, portfolio => {
        const own = portfolio.sources
        portfolio.boards = previous ? [clone(previous.board)] : []
        portfolio.sources = [...own, ...(previous ? previous.sources.map(clone) : [])]
        try {
          const value = apply(portfolio)
          split = splitBoard(portfolio, previous)
          return value
        } finally {
          portfolio.sources = portfolio.sources.filter(source => !isBoardSourceId(source.id))
          portfolio.boards = []
        }
      }, signal)
      if (split) {
        try { await writeBoard(split, previous, sessionId) }
        catch (error) {
          // The session recorded the result; drop it so a retry with the same call id runs again.
          await (await ensure(sessionId)).table.update('state', current => { const next = clone(current); delete next.mutations[hash(key)]; return next }).catch(() => {})
          throw error
        }
      }
      return result
    })
  }
  /** Boards written before the shared library move there the first time their session loads. */
  async function migrateBoards(sessionId, table) {
    const saved = portfolioSchema.parse(clone(table.get('state')))
    if (!saved.boards.length) return
    await ensureLibrary()
    for (const board of saved.boards) await withLock(`board:${board.id}`, async () => {
      if (libraryState.boards.some(row => row.id === board.id)) return
      const view = clone(saved)
      view.boards = [board]
      await writeBoard(splitBoard(view, null), null, sessionId)
    })
    await table.update('state', current => {
      const next = portfolioSchema.parse(clone(current))
      next.boards = []
      if (!next.migrations.includes(LIBRARY_MIGRATION)) next.migrations.push(LIBRARY_MIGRATION)
      next.commitSeq++
      return next
    })
  }
  async function ensure(sessionId) {
    validateSession(sessionId); requireValue(!disposed, '调查服务已关闭', 'INVESTIGATION_CLOSED')
    if (!domains.has(sessionId)) {
      const loading = (async () => {
        // A genuine Zod schema, with no static dependency on a particular DSH build.
        const domain = await storageDomain.open({ name: `prts_inv_${hash(sessionId).slice(0, 32)}`, version: 1, layout: 'single',
          tables: { portfolios: { valueSchema: portfolioSchema } } })
        const table = domain.table('portfolios')
        if (!table.get('state')) await table.put('state', freshPortfolio(sessionId))
        // Upgrade provenance without discarding old tool deliveries or trusting browser imports.
        // Receipt aliases also recover a found source later edited from the browser.
        if (table.get('state').sources.some(source => source.agentReceived === undefined)
          || table.get('state').runs.some(run => run.status === 'running')) await table.update('state', current => {
          const next = portfolioSchema.parse(clone(current))
          const delivered = new Set(Object.values(next.mutations).flatMap(({ result }) =>
            result?.sources && !Array.isArray(result.sources) ? Object.values(result.sources) : []))
          let upgraded = false
          for (const source of next.sources) if (source.agentReceived === undefined) {
            source.agentReceived = delivered.has(source.id) || receivedByAgent(source); upgraded = true
          }
          if (upgraded) next.rackRevision++
          // No live run survives a process/service restart. Preserve its partial work.
          for (const run of next.runs) if (run.status === 'running') { run.status = 'interrupted'; run.endedAt = now() }
          next.commitSeq++; return next
        })
        await migrateBoards(sessionId, table)
        const saved = portfolioSchema.parse(table.get('state'))
        requireValue(saved.sessionId === sessionId, '调查记录的会话身份不匹配')
        snapshots.set(sessionId, clone(saved))
        return { domain, table }
      })()
      domains.set(sessionId, loading)
      loading.catch(() => domains.delete(sessionId))
    }
    return domains.get(sessionId)
  }
  async function mutate(sessionId, key, input, apply, signal) {
    abort(signal)
    const { table } = await ensure(sessionId)
    const requestHash = hash(input), mutationKey = hash(key)
    let result, changed = false
    const next = await table.update('state', saved => {
      abort(signal)
      const cached = saved.mutations[mutationKey]
      if (cached) { requireValue(cached.hash === requestHash, '同一个操作 ID 不能用于不同内容', 'INVESTIGATION_IDEMPOTENCY'); result = clone(cached.result); return saved }
      const portfolio = portfolioSchema.parse(clone(saved))
      result = apply(portfolio)
      portfolio.commitSeq++
      portfolio.mutations[mutationKey] = { hash: requestHash, result: JSON.parse(JSON.stringify(result)) }
      // Every retained mutation remains replayable; exceeding the budget fails before commit.
      requireValue(Object.keys(portfolio.mutations).length <= 40000, '当前会话的调查操作记录已满，请开始新会话；已有调查不会删除', 'INVESTIGATION_CAPACITY')
      portfolioSchema.parse(portfolio)
      requireValue(Buffer.byteLength(JSON.stringify(portfolio)) <= 32 * 1024 * 1024, '当前会话调查数据已达 32 MiB，请开始新会话；本次变更尚未保存', 'INVESTIGATION_CAPACITY')
      changed = true
      return portfolio
    })
    snapshots.set(sessionId, portfolioSchema.parse(clone(next)))
    if (changed) for (const listener of listeners.get(sessionId) || []) { try { listener(combinedSeq(sessionId)) } catch {} }
    return clone(result)
  }
  const store = {
    async read(sessionId, args = {}) {
      const { board_id, section = 'board', query = '', cursor = 0, limit = 20 } = args
      await store.flushReceipts(sessionId)
      const { table } = await ensure(sessionId), p = portfolioSchema.parse(table.get('state'))
      await scanLegacy()
      const working = [...p.runs].reverse().find(run => run.status === 'running')
      if (['rack', 'source', 'changes'].includes(section)) {
        const { _review, ...value } = inspectPortfolio(p, args, boardSummary)
        if (section === 'rack') value.sources = value.sources.map(source => ({ ...source, content: p.sources.find(s => s.id === source.id)?.content }))
        return value
      }
      if (!board_id && section !== 'sources') {
        // The shared library: every session's boards, most recently updated first.
        const rows = [...libraryState.boards].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .filter(b => !query || `${b.title} ${b.objective}`.toLowerCase().includes(String(query).toLowerCase()))
        const offset = Math.max(0, Number(cursor) || 0), count = Math.min(128, Math.max(1, Number(limit) || 20))
        return { commitSeq: combinedSeq(sessionId), rackRevision: p.rackRevision, workingBoardId: working?.boardId || null, boards: rows.slice(offset, offset + count).map(row => rowSummary(row, p)), nextCursor: rows.length > offset + count ? offset + count : null,
          goals: p.goals.slice(-16), citations: citationView(p, p.citations.slice(-16)) }
      }
      if (section === 'sources') return { commitSeq: p.commitSeq, sources: p.sources.slice(-Math.min(128, Number(limit) || 40)).map(sourceMetadata) }
      const doc = await readBoard(board_id)
      requireValue(doc, '该调查板不存在', 'INVESTIGATION_NOT_FOUND')
      const board = doc.board
      if (section === 'inbox') {
        const items = pendingEvidence(board), offset = Math.max(0, Number(cursor) || 0), count = Math.min(128, Math.max(1, Number(limit) || 20))
        return { board_id: board.id, title: board.title, inbox_revision: board.inboxRevision, pending_count: items.length,
          items: items.slice(offset, offset + count).map(item => { const source = doc.sources.find(s => s.id === item.source_id); return { ...clone(item), source: sourceMetadata(source) } }),
          nextCursor: items.length > offset + count ? offset + count : null }
      }
      return { commitSeq: combinedSeq(sessionId), workingBoardId: working?.boardId || null, ...boardSummary(board, p), board: clone(board),
        sessionCount: doc.sessions.length, inThisSession: doc.sessions.some(row => row.sessionId === sessionId),
        sources: doc.sources.filter(source => board.clues.some(c => c.sources.some(ref => ref.source_id === source.id)) || board.evidenceInbox.some(item => item.source_id === source.id && item.status !== 'removed')).map(source => clone(source)) }
    },
    /** The session snapshot with `boards` as the library boards this session has worked on. */
    peek(sessionId) {
      const snapshot = snapshots.get(sessionId)
      if (!snapshot) return snapshot
      return { ...snapshot, boards: libraryState.boards.filter(row => row.sessions.includes(sessionId))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)) }
    },
    async prepare(sessionId) { await store.flushReceipts(sessionId); await ensure(sessionId); await scanLegacy() },
    async inspect(sessionId, args = {}) {
      await store.prepare(sessionId)
      const { table } = await ensure(sessionId)
      const p = portfolioSchema.parse(table.get('state')), section = args.section || 'board'
      if (section === 'board' && !args.board_id) {
        const query = String(args.query || '').toLowerCase()
        const rows = [...libraryState.boards].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .filter(row => !query || `${row.title} ${row.objective}`.toLowerCase().includes(query))
        const offset = Math.max(0, Math.floor(Number(args.cursor) || 0)), count = Math.min(128, Math.max(1, Math.floor(Number(args.limit) || 20)))
        return { boards: rows.slice(offset, offset + count).map(row => rowSummary(row, p)), total: rows.length,
          nextCursor: rows.length > offset + count ? offset + count : null, ...reviewSummary(p), _review: [],
          guidance: '这是所有会话共享的调查板库，按最近更新排列；inThisSession 表示本会话用过。同一话题用其 board_id 延续（先读 section="clues" 了解已有线索），独立话题再新建。' }
      }
      if (args.board_id && ['board', 'clues', 'report', 'inbox'].includes(section)) {
        const doc = await readBoard(args.board_id)
        requireValue(doc, '该调查板不存在；先读取调查板目录', 'INVESTIGATION_NOT_FOUND')
        return inspectPortfolio({ ...p, boards: [doc.board], sources: [...p.sources, ...doc.sources] }, args, boardSummary)
      }
      return inspectPortfolio(p, args, boardSummary)
    },
    reviewSummary(sessionId) { return reviewSummary(snapshots.get(sessionId)) },
    acknowledge(sessionId, receipt, callId) {
      if (!receipt?.length) return Promise.resolve()
      const pending = mutate(sessionId, `review:${callId}`, receipt, p => {
        const seen = new Map(receipt.map(item => [item.key, item.revision]))
        // A user update racing this tool result remains unread.
        p.attention = p.attention.filter(item => seen.get(item.key) !== item.revision)
        return { pending_count: p.attention.length }
      })
      const previous = pendingReceipts.get(sessionId) || Promise.resolve()
      pendingReceipts.set(sessionId, Promise.allSettled([previous, pending]).then(() => {}))
      return pending
    },
    async saveRack(sessionId, args, signal) {
      requireValue(Array.isArray(args.sources) && args.sources.length > 0 && args.sources.length <= 150, '每次收藏需要 1–150 份资料')
      const importing = args.action === 'import'
      requireValue(importing || args.action === 'add', '档案架支持 add 或 import')
      requireValue(importing || typeof args.mutation_id === 'string' && args.mutation_id.length < 512, '收藏需要唯一操作 ID')
      await store.flushReceipts(sessionId)
      const input = { action: args.action, sources: args.sources }
      return mutate(sessionId, importing ? `rack-import:${hash(input)}` : `rack:${args.mutation_id}`, input, p => {
        requireValue(args.sources.every(s => s?.title && (s.id || s.sourceId)), '收藏需要有效的资料标题和来源 ID')
        const before = new Map(p.sources.map(s => [s.id, s.contentHash]))
        // A browser's legacy cache must never overwrite a newer server bookmark.
        const incoming = importing ? args.sources.filter(raw => !p.sources.some(s =>
          (sourceIdentity(s) === sourceIdentity(raw) || s.sourceId === (raw.sourceId || raw.id)) && p.rack.some(r => r.source_id === s.id))) : args.sources
        const aliases = ingestSources(p, incoming.map(s => ({ ...s, content: s.content ?? s.excerpt })), 'user-rack', false), added = [], updated = []
        for (const sourceId of new Set(Object.values(aliases))) if (!p.rack.some(item => item.source_id === sourceId)) {
          requireValue(p.rack.length < 512, '档案架已达到 512 份手动收藏，已有资料仍会保留', 'INVESTIGATION_CAPACITY')
          p.rack.push({ source_id: sourceId, addedAt: now() }); added.push(sourceId)
          noteUserChange(p, { area: 'rack', item_id: sourceId, action: 'added', title: p.sources.find(s => s.id === sourceId).title })
        } else if (before.get(sourceId) !== p.sources.find(s => s.id === sourceId).contentHash) {
          updated.push(sourceId)
          noteUserChange(p, { area: 'rack', item_id: sourceId, action: 'edited', title: p.sources.find(s => s.id === sourceId).title })
        }
        if (added.length || updated.length) p.rackRevision++
        return { added_ids: added, updated_ids: updated, rack_revision: p.rackRevision, pending_count: p.attention.length }
      }, signal)
    },
    async open(sessionId, args, execution) {
      const key = `open:${execution.callId}`
      requireValue(args.mode === 'new' || args.mode === 'resume', 'mode 只能为 new 或 resume')
      return boardTransaction(sessionId, args.mode === 'new' ? null : args.board_id, key, args, p => {
        const board = args.mode === 'new' ? newBoard(p, args.title, args.objective) : boardOf(p, args.board_id)
        const run = bindRun(p, board, execution.turnId, args.reason)
        board.updatedAt = now()
        return { board_id: board.id, run_id: run.id, revision: board.knowledgeRevision, inbox_revision: board.inboxRevision, pending_evidence: pendingEvidence(board).length, title: board.title, objective: board.objective, open_questions: board.openQuestions }
      }, execution.signal)
    },
    async update(sessionId, args, execution) {
      await store.flushReceipts(sessionId)
      return boardTransaction(sessionId, args.board_id || null, `update:${execution.callId}`, args, p => {
        const { board, run, created } = writableBoard(p, args, execution.turnId)
        if (!created) requireValue(board.knowledgeRevision === args.expected_revision, '调查内容已更新，请用 investigation_get 重读后提交', 'INVESTIGATION_CONFLICT')
        requireValue(Array.isArray(args.clues || []) && (args.clues || []).length <= 20, '每次更新最多 20 条线索')
        const mapping = {}, updated = []
        const issues = []
        for (const [index, change] of (args.clues || []).entries()) {
          try { updated.push(cluePatch(p, board, change, 'agent', mapping).id) }
          catch (error) {
            if (!error.code && !(error instanceof z.ZodError)) throw error
            issues.push({ clue_index: index, clue: change.id || change.client_key || change.title,
              code: error.code || 'INVALID_INVESTIGATION', message: error.message, ...error.details })
          }
        }
        if (issues.length) throw investigationError(issues[0].code,
          `本批更新未保存，${created ? '新调查板也未创建' : `revision 仍为 ${args.expected_revision}`}。修正以下线索后重试；不要重复提交未修正的整批正文。\n${JSON.stringify({ issues })}`,
          { applied: false, ...(created ? { board_created: false } : { revision: args.expected_revision }), issues })
        const resolveId = value => mapping[value] || value
        requireValue(Array.isArray(args.relations || []) && (args.relations || []).length <= 32, '每次更新最多 32 条关系')
        for (const raw of args.relations || []) {
          const from = resolveId(raw.from), to = resolveId(raw.to)
          requireValue(from !== to && board.clues.some(c => c.id === from) && board.clues.some(c => c.id === to), '关系必须连接板上两条不同的线索')
          const existing = board.relations.find(r => r.from === from && r.to === to && r.type === raw.type)
          const relation = relationSchema.parse({ id: existing?.id || `rel-${randomUUID()}`, from, to, type: raw.type, label: raw.label || '' })
          if (existing) Object.assign(existing, relation); else board.relations.push(relation)
        }
        requireValue(Array.isArray(args.merges || []) && (args.merges || []).length <= 20, '每次最多归并 20 条线索')
        for (const merge of args.merges || []) {
          const from = board.clues.find(c => c.id === resolveId(merge.from)), to = board.clues.find(c => c.id === resolveId(merge.into))
          requireValue(from && to && from !== to && !['superseded', 'retracted'].includes(to.status), '归并需要两条有效线索')
          requireValue(from.editedBy !== 'user', '用户修改的线索不能自动归并撤下', 'INVESTIGATION_USER_EDIT')
          to.sources = [...new Map([...to.sources, ...from.sources].map(ref => [JSON.stringify(ref), ref])).values()]
          to.contentRevision++; from.status = 'superseded'; from.mergedInto = to.id; from.contentRevision++
          board.relations = board.relations.map(r => ({ ...r, from: r.from === from.id ? to.id : r.from, to: r.to === from.id ? to.id : r.to })).filter(r => r.from !== r.to)
        }
        consumeEvidence(board, board.clues.filter(c => updated.includes(c.id)), p)
        if (args.open_questions !== undefined) board.openQuestions = args.open_questions
        board.knowledgeRevision++; board.updatedAt = now()
        return { board_id: board.id, run_id: run.id, ...(created ? { board_created: true, title: board.title } : {}),
          revision: board.knowledgeRevision, inbox_revision: board.inboxRevision, created_ids: mapping, updated_ids: updated,
          warnings: board.clues.filter(c => updated.includes(c.id) && c.sources.some(ref => !p.sources.find(s => s.id === ref.source_id)?.agentRead)).map(c => `${c.id} 包含仅检索摘要的来源，尚未读取全文`) }
      }, execution.signal)
    },
    async stage(sessionId, args, execution) {
      await store.flushReceipts(sessionId)
      return boardTransaction(sessionId, args.board_id, `stage:${execution.callId}`, args, p => {
        const board = boardOf(p, args.board_id)
        if (args.run_id) requireRun(p, board.id, args.run_id, execution.turnId); else bindRun(p, board, execution.turnId, '暂存时延续')
        checkInboxRevision(board, args.expected_inbox_revision)
        changeInbox(p, board, args.changes, 'agent')
        return { board_id: board.id, inbox_revision: board.inboxRevision, pending_count: pendingEvidence(board).length }
      }, execution.signal)
    },
    async editInbox(sessionId, args, signal) {
      requireValue(typeof args.mutation_id === 'string' && args.mutation_id.length < 512, '证据盒操作需要唯一 ID')
      await store.flushReceipts(sessionId)
      return boardTransaction(sessionId, args.board_id, `inbox:${args.mutation_id}`, args, p => {
        const board = boardOf(p, args.board_id)
        checkInboxRevision(board, args.expected_inbox_revision)
        const aliases = ingestSources(p, args.sources || [], 'user-inbox', false)
        const sourceId = aliases[args.source_id] || args.source_id
        // Notices name the board's source id, which is what reading the evidence box returns.
        const sessionSource = p.sources.find(s => s.id === sourceId || s.sourceId === sourceId)
        const noticeId = isBoardSourceId(sourceId) || !sessionSource ? sourceId : boardSourceId(sessionSource)
        const sourceTitle = sessionSource?.title || p.sources.find(s => s.id === noticeId)?.title || sourceId
        if (args.action !== 'promote') {
          const before = board.inboxRevision
          changeInbox(p, board, [{ action: args.action, source_id: sourceId, note: args.note || '' }], 'user')
          if (board.inboxRevision !== before) noteUserChange(p, { area: 'inbox', board_id: board.id, item_id: noticeId, action: args.action, title: sourceTitle })
        }
        else {
          const item = board.evidenceInbox.find(row => sameSource(p, row.source_id, sourceId) && row.status === 'pending')
          requireValue(item, '材料已被处理，请刷新证据盒', 'INVESTIGATION_INBOX_CONFLICT')
          requireValue(typeof args.title === 'string' && args.title.trim() && typeof args.detail === 'string' && args.detail.trim(), '先写下线索标题与摘记，再放上证据板')
          const clue = cluePatch(p, board, { title: args.title.trim(), summary: bounded(args.detail.trim(), 480), detail: args.detail.trim(),
            kind: args.kind || 'excerpt', interpretation: args.interpretation || 'question', status: args.interpretation === 'question' ? 'unresolved' : 'active',
            sources: [{ source_id: sourceId }] }, 'user', {})
          consumeEvidence(board, [clue], p); board.knowledgeRevision++; board.updatedAt = now()
          noteUserChange(p, { area: 'inbox', board_id: board.id, item_id: noticeId, action: 'promoted', title: clue.title })
          noteUserChange(p, { area: 'board', board_id: board.id, item_id: clue.id, action: 'added', title: clue.title })
          return { board_id: board.id, inbox_revision: board.inboxRevision, clue_id: clue.id }
        }
        return { board_id: board.id, inbox_revision: board.inboxRevision, pending_count: pendingEvidence(board).length }
      }, signal)
    },
    async publish(sessionId, args, execution) {
      await store.flushReceipts(sessionId)
      return boardTransaction(sessionId, args.board_id, `publish:${execution.callId}`, args, p => {
        const board = boardOf(p, args.board_id)
        const run = args.run_id ? requireRun(p, board.id, args.run_id, execution.turnId) : bindRun(p, board, execution.turnId, '发布时延续')
        requireValue(board.knowledgeRevision === args.expected_revision, '有新线索尚未纳入报告，请重读调查后发布', 'INVESTIGATION_CONFLICT')
        requireValue(Array.isArray(args.clue_ids) && args.clue_ids.length <= 128, 'clue_ids 必须列出报告使用的线索')
        const cited = [...new Set(args.clue_ids)].map(value => { const clue = board.clues.find(c => c.id === value); requireValue(clue && !['retracted', 'superseded'].includes(clue.status), `报告引用的线索 ${value} 已不可用`); return clone(clue) })
        const sources = p.sources.filter(s => cited.some(c => c.sources.some(ref => ref.source_id === s.id))).map(sourceMetadata)
        const boardSnapshot = boardStateSchema.parse(clone(board))
        boardSnapshot.sources = p.sources.filter(s => board.clues.some(c => c.sources.some(ref => ref.source_id === s.id))
          || board.evidenceInbox.some(item => item.source_id === s.id)).map(sourceMetadata)
        const report = reportSchema.parse({ id: `report-${randomUUID()}`, version: board.reports.length + 1, title: args.title,
          summary: args.summary, markdown: args.markdown, publishedAt: now(), runId: run.id,
          basisKnowledgeRevision: board.knowledgeRevision, clues: cited, sources, boardSnapshot })
        board.reports.push(report); board.updatedAt = now()
        return { board_id: board.id, report_id: report.id, version: report.version, title: report.title, revision: board.knowledgeRevision,
          message: '调查报告已保存到调查板。完整回答仍直接写在对话中，可引用线索编号；报告只是板上的存档副本。' }
      }, execution.signal)
    },
    async createUserBoard(sessionId, args, signal) {
      requireValue(typeof args.mutation_id === 'string', '创建需要唯一操作 ID')
      return boardTransaction(sessionId, null, `create:${args.mutation_id}`, args, p => {
        const board = boardSchema.parse({ id: `B-${randomUUID()}`, title: args.title || '手动研究摘记', objective: args.objective || args.title || '用户手动整理的研究资料',
          createdAt: now(), updatedAt: now(), knowledgeRevision: 0, layoutRevision: 0, clues: [], relations: [], reports: [], openQuestions: [], nextClue: 1 })
        p.boards.push(board)
        noteUserChange(p, { area: 'board', board_id: board.id, action: 'created', title: board.title })
        return { board_id: board.id }
      }, signal)
    },
    async edit(sessionId, args, signal) {
      requireValue(typeof args.mutation_id === 'string' && args.mutation_id.length < 512, '编辑需要唯一的操作 ID')
      return boardTransaction(sessionId, args.board_id, `user:${args.mutation_id}`, args, p => {
        const board = boardOf(p, args.board_id), mapping = {}, edited = []
        const aliases = ingestSources(p, args.sources || [], 'user', false)
        requireValue(Array.isArray(args.changes) && args.changes.length <= 32, '每次编辑最多 32 条变更')
        let contentChanged = false
        for (const raw of args.changes) {
          const change = clone(raw)
          if (change.sources) change.sources = change.sources.map(ref => ({ ...ref, source_id: aliases[ref.source_id] || ref.source_id }))
          const clue = cluePatch(p, board, change, 'user', mapping)
          edited.push(clue.id)
          if (change.action !== 'layout') {
            contentChanged = true
            noteUserChange(p, { area: 'board', board_id: board.id, item_id: clue.id,
              action: change.action === 'retract' ? 'retracted' : change.id ? 'edited' : 'added', title: clue.title })
          }
        }
        if (args.relations?.length) {
          for (const raw of args.relations) {
            const from = mapping[raw.from] || raw.from, to = mapping[raw.to] || raw.to
            requireValue(board.clues.some(c => c.id === from) && board.clues.some(c => c.id === to) && from !== to, '关系的线索不可用')
            if (raw.remove) board.relations = board.relations.filter(r => !(r.from === from && r.to === to))
            else if (!board.relations.some(r => r.from === from && r.to === to)) board.relations.push(relationSchema.parse({ id: `rel-${randomUUID()}`, from, to, type: raw.type || 'relates', label: raw.label || '' }))
          }
          contentChanged = true
          noteUserChange(p, { area: 'board', board_id: board.id, action: 'relations', title: board.title })
        }
        if (contentChanged) board.knowledgeRevision++
        board.updatedAt = now()
        return { board_id: board.id, revision: board.knowledgeRevision, created_ids: mapping, updated_ids: edited,
          clue_revisions: Object.fromEntries(board.clues.filter(c => edited.includes(c.id)).map(c => [c.id,
            { content_revision: c.contentRevision, layout_revision: c.layoutRevision }])) }
      }, signal)
    },
    async importLegacy(sessionId, args, signal) {
      requireValue(Array.isArray(args.cards) && args.cards.length <= 128 && typeof args.migration_id === 'string', '旧板迁移数据无效')
      return boardTransaction(sessionId, null, `migration:${args.migration_id}`, args, p => {
        if (p.migrations.includes(args.migration_id)) return { imported: false }
        const board = boardSchema.parse({ id: `B-${randomUUID()}`, title: '手动研究摘记', objective: '从原有线索板迁移的手动研究内容', createdAt: now(), updatedAt: now(), knowledgeRevision: 1, layoutRevision: 0,
          clues: [], relations: [], reports: [], openQuestions: [], nextClue: 1 })
        const mapping = {}
        for (const card of args.cards) {
          let references = []
          if (card.sourceId) {
            const local = /^document:([^:]+):(.+)$/.exec(card.sourceId)
            const url = safeUrl(card.sourceId)
            const aliases = ingestSources(p, [{ id: card.sourceId, title: card.sourceTitle || card.title, excerpt: bounded(card.body, 4000),
              origin: url ? 'web' : 'local', ...(url ? { url } : {}), ...(local ? { dataVersion: local[1], documentUid: local[2] } : {}) }], 'legacy-user', false)
            references = [{ source_id: aliases[card.sourceId] }]
          }
          const clue = cluePatch(p, board, { client_key: card.id, title: card.title, summary: bounded(card.body, 480), detail: bounded(card.body, 12000), sources: references,
            kind: card.kind === 'question' ? 'question' : card.kind === 'source' ? 'excerpt' : 'finding', interpretation: 'question' }, 'user', mapping)
          if (card.position) { clue.position = card.position; clue.userLayoutLocked = true }
          if (Number.isFinite(card.rotation)) clue.rotation = Math.max(-30, Math.min(30, card.rotation))
          if (Number.isFinite(card.scale)) clue.scale = Math.max(.5, Math.min(2, card.scale))
        }
        for (const card of args.cards) for (const to of card.links || []) if (mapping[to] && mapping[to] !== mapping[card.id]) board.relations.push({ id: `rel-${randomUUID()}`, from: mapping[card.id], to: mapping[to], type: 'relates', label: '' })
        p.migrations.push(args.migration_id)
        if (board.clues.length) {
          p.boards.push(board)
          noteUserChange(p, { area: 'board', board_id: board.id, action: 'imported', title: board.title })
          for (const clue of board.clues) noteUserChange(p, { area: 'board', board_id: board.id, item_id: clue.id, action: 'imported', title: clue.title })
        }
        return { imported: true, board_id: board.clues.length ? board.id : null }
      }, signal)
    },
    recordSources(sessionId, sources, callId) {
      if (!sources.length) return Promise.resolve()
      const pending = mutate(sessionId, `sources:${callId}`, sources, p => {
        const aliases = ingestSources(p, sources, callId, true)
        if (Object.keys(aliases).length) p.rackRevision++
        return { sources: aliases }
      })
      const previous = pendingReceipts.get(sessionId) || Promise.resolve()
      const settled = Promise.allSettled([previous, pending]).then(() => {})
      pendingReceipts.set(sessionId, settled)
      return pending
    },
    async flushReceipts(sessionId) { await pendingReceipts.get(sessionId) },
    /**
     * The Agent declares the sources its answer used. References resolve like clue sources (R number,
     * document_uid or title; cited lines must have been read). When this turn works on a board, the
     * sources also enter that board's evidence box as material to organise.
     */
    async cite(sessionId, args, execution) {
      await store.flushReceipts(sessionId)
      await ensure(sessionId)
      const turnKey = String(execution.turnId ?? '')
      const working = [...(snapshots.get(sessionId)?.runs || [])].reverse().find(row => row.turnId === turnKey && row.status === 'running')
      const write = working ? (key, input, apply, signal) => boardTransaction(sessionId, working.boardId, key, input, apply, signal)
        : (key, input, apply, signal) => mutate(sessionId, key, input, apply, signal)
      return write(`cite:${execution.callId}`, args, p => {
        requireValue(Array.isArray(args.sources) && args.sources.length >= 1 && args.sources.length <= 32, 'sources 需要 1–32 份本轮回答实际用到的资料')
        const refs = resolveReferences(p, args.sources.map(({ note, ...ref }) => ref))
          .map((ref, index) => ({ ...ref, title: bounded(p.sources.find(row => row.id === ref.source_id)?.title || '', 512),
            ...(typeof args.sources[index].note === 'string' && args.sources[index].note.trim() ? { note: bounded(args.sources[index].note.trim(), 200) } : {}) }))
        const turn = bounded(String(execution.turnId ?? ''), 64)
        const previous = p.citations.find(row => row.turn === turn)
        const merged = [...new Map([...(previous?.sources || []), ...refs].map(ref => [JSON.stringify([ref.source_id, ref.line_start, ref.line_end]), ref])).values()].slice(0, 64)
        p.citations = [...p.citations.filter(row => row.turn !== turn), { turn, at: now(), sources: merged }].slice(-512)
        const run = [...p.runs].reverse().find(row => row.turnId === turn && row.status === 'running')
        const board = run && p.boards.find(row => row.id === run.boardId)
        let staged = 0
        if (board) {
          const before = board.inboxRevision
          const fresh = [...new Set(refs.map(ref => ref.source_id))].filter(id => !board.evidenceInbox.some(item => sameSource(p, item.source_id, id) && item.status !== 'removed'))
          if (fresh.length) changeInbox(p, board, fresh.slice(0, 20).map(id => ({ action: 'add', source_id: id,
            note: refs.find(ref => ref.source_id === id)?.note || '回答用到的资料' })), 'agent')
          staged = board.inboxRevision === before ? 0 : fresh.length
        }
        return { turn, cited: merged.length, ...(board ? { board_id: board.id, staged } : {}) }
      }, execution.signal)
    },
    /** The latest recorded goal, from the loaded snapshot; undefined before the session loads. */
    latestGoal(sessionId) { return snapshots.get(sessionId)?.goals?.at(-1)?.goal },
    async setGoal(sessionId, turnId, goal) {
      const turn = bounded(String(turnId ?? ''), 64), text = bounded(String(goal || '').trim(), 200)
      requireValue(turn && text, '调查目标需要轮次与内容')
      return mutate(sessionId, `goal:${turn}:${hash(text)}`, { turn, text }, p => {
        p.goals = [...p.goals.filter(row => row.turn !== turn), { turn, goal: text, at: now() }].slice(-256)
        return { turn, goal: text }
      })
    },
    async endTurn(sessionId, turnId, outcome) {
      // An open may still be committing when cancellation closes the turn.
      // Queue behind it instead of deciding from the older in-memory snapshot.
      if (!domains.has(sessionId)) return
      return mutate(sessionId, `end:${turnId}`, outcome, p => {
        for (const run of p.runs) if (run.turnId === String(turnId) && run.status === 'running') { run.status = outcome; run.endedAt = now() }
        return { status: outcome }
      })
    },
    /** Long-poll over the session and the shared library: boards written from other sessions also wake it. */
    async watch(sessionId, after, signal) {
      await ensure(sessionId); await ensureLibrary(); abort(signal)
      if (combinedSeq(sessionId) > after) return { commitSeq: combinedSeq(sessionId) }
      return new Promise((resolve, reject) => {
        const rows = listeners.get(sessionId) || new Set(); listeners.set(sessionId, rows)
        let timer
        const cleanup = () => { clearTimeout(timer); rows.delete(changed); signal?.removeEventListener('abort', cancelled) }
        const changed = commitSeq => { cleanup(); resolve({ commitSeq }) }
        const cancelled = () => { cleanup(); reject(investigationError('CANCELLED', '订阅已关闭')) }
        rows.add(changed); signal?.addEventListener('abort', cancelled, { once: true })
        timer = setTimeout(() => changed(combinedSeq(sessionId)), 25000)
        if (signal?.aborted) cancelled()
        else if (combinedSeq(sessionId) > after) changed(combinedSeq(sessionId))
      })
    },
    async close() { disposed = true; for (const rows of listeners.values()) for (const listener of [...rows]) listener(-1); listeners.clear(); await Promise.allSettled([...domains.values(), ...boardTables.values(), ...(library ? [library] : [])].map(async loading => (await loading).domain.close())); domains.clear(); boardTables.clear(); library = null; snapshots.clear() },
  }
  return store
}

const stores = new WeakMap()
export function acquireInvestigationStore(facility, options) {
  let entry = stores.get(facility)
  if (!entry) { entry = { service: createInvestigationStore(facility, options), refs: 0 }; stores.set(facility, entry) }
  entry.refs++
  let released = false
  return { service: entry.service, release: async () => { if (released) return; released = true; if (--entry.refs === 0) { stores.delete(facility); await entry.service.close() } } }
}
