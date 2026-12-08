/** Durable investigation portfolios, shared by Host UI and agent preset instances. */
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from '../lib/runtime/zod.js'
import { inspectPortfolio, noteUserChange, reviewSummary, receivedByAgent } from './investigation-review.js'
import { originalQuotation, sourceRecovery } from './investigation-validation.js'
import { documentUid } from './store.js'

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
/**
 * One document of a board's material (see docs/rhine-interaction-flow.md, 资料层级):
 * every entry is on the board's archive rack (档案架, what its investigation found); an entry with a
 * level is also in its evidence box (证据盒): read (PRTS read the text), related, or key. Clues on the
 * board say which material they use; being on the board does not take material out of the box.
 * Entries written before the levels had `status` (pending / promoted / removed); they migrate on load.
 */
export const MATERIAL_LEVELS = ['read', 'related', 'key']
const inboxEntrySchema = z.object({ source_id: id, note: z.string().max(600).default(''),
  level: z.enum(MATERIAL_LEVELS).nullable().default(null), levelBy: z.enum(['agent', 'user']).optional(),
  addedBy: z.enum(['agent', 'user']), addedAt: z.string(), updatedAt: z.string(), removedBy: z.enum(['agent', 'user']).optional(),
  status: z.enum(['pending', 'promoted', 'removed']).optional(), clueIds: z.array(id).max(128).optional() })
const boardStateSchema = z.object({ id, title: z.string().min(1).max(120), objective: z.string().min(1).max(2000),
  createdAt: z.string(), updatedAt: z.string(), knowledgeRevision: z.number().int().nonnegative(), layoutRevision: z.number().int().nonnegative(),
  clues: z.array(clueSchema).max(512), relations: z.array(relationSchema).max(1024),
  evidenceInbox: z.array(inboxEntrySchema).max(2048).default([]), inboxRevision: z.number().int().nonnegative().default(0),
  materialsVersion: z.number().int().nonnegative().default(0),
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
  /** Sources each recent turn received, so the board the turn works on files them as its material. */
  turnFinds: z.array(z.object({ turn: short, ids: z.array(id).max(1024) })).max(32).default([]),
  rackRevision: z.number().int().nonnegative().default(0),
  attention: z.array(z.object({ key: z.string().max(2048), area: z.enum(['rack', 'board', 'inbox']),
    board_id: id.optional(), item_id: id.optional(), title: short, action: z.string().max(32),
    revision: z.number().int().nonnegative(), updated_at: z.string() })).max(16384).default([]),
  /** Written by an earlier build (one model-written goal per turn); kept so saved sessions still load. */
  goals: z.array(z.object({ turn: short, goal: z.string().max(200), at: z.string() })).max(256).default([]),
  /** Sources the Agent declared it used for each turn's answer (cite_sources); the answer's reference list. */
  citations: z.array(z.object({ turn: short, at: z.string(),
    sources: z.array(referenceSchema.extend({ note: z.string().max(200).optional(), title: z.string().max(512).optional() })).max(64) })).max(512).default([]),
  /** Source ids used before sources took their identity as id (R0001…), mapped to the current id. */
  legacySourceIds: z.record(z.string(), id).default({}),
  /** The board library this session belongs to (hash of the host-assigned scope); absent in the shared library. */
  scope: z.string().regex(/^[0-9a-f]{32}$/).optional(),
})

/**
 * Boards live in a library shared by every PRTS session: one record per board with the sources
 * its clues, evidence box and reports cite, plus an index for listing. Session portfolios keep
 * their own receipts, runs, notices and citations; their `boards` stay empty once migrated.
 * A source has the same id in every session and on every board (see sourceKey), so references
 * are never rewritten when a board is written.
 */
const boardDocSchema = z.object({ schemaVersion: z.literal(1), boardId: id, commitSeq: z.number().int().nonnegative(),
  board: boardSchema, sources: z.array(sourceSchema).max(8192),
  sessions: z.array(z.object({ sessionId: id, at: z.string() })).max(64).default([]),
  /**
   * Results of the latest writes, keyed by session and operation. The board is written before the
   * session, so a retry whose session never recorded the operation finds its result here instead
   * of applying it a second time.
   */
  applied: z.record(z.string(), z.object({ hash: z.string(), result: z.json(), at: z.string() })).default({}) })
const libraryRowSchema = z.object({ id, title: z.string().max(120), objective: z.string().max(2000), createdAt: z.string(), updatedAt: z.string(),
  knowledgeRevision: z.number().int().nonnegative(), layoutRevision: z.number().int().nonnegative(), inboxRevision: z.number().int().nonnegative(),
  pendingEvidenceCount: z.number().int().nonnegative(), clueCount: z.number().int().nonnegative(),
  boxCount: z.number().int().nonnegative().default(0), materialCount: z.number().int().nonnegative().default(0),
  reportVersion: z.number().int().nonnegative(), reportStale: z.boolean(), sessions: z.array(id).max(64).default([]) })
const librarySchema = z.object({ schemaVersion: z.literal(1), commitSeq: z.number().int().nonnegative(), boards: z.array(libraryRowSchema).max(4096),
  /** Set once every pre-library session holding boards has been migrated. */
  legacyScanned: z.boolean().default(false),
  /** Boards created by the latest creating writes, keyed like `applied`, so a retried creation finds its board. */
  created: z.record(z.string(), id).default({}) })
export const LIBRARY_MIGRATION = 'library-v1'
const APPLIED_LIMIT = 512, CREATED_LIMIT = 4096
/** Keeps the newest entries of an insertion-ordered record (keys are never integer-like). */
const newest = (record, limit) => Object.fromEntries(Object.entries(record).slice(-limit))
const operationKey = (sessionId, mutationKey) => `op-${hash([sessionId, mutationKey]).slice(0, 40)}`
/** A board's content apart from when it was last touched, to tell whether a write changed it. */
const boardContent = board => JSON.stringify({ ...board, updatedAt: '' })
/**
 * Board sources apart from bookkeeping a re-delivery refreshes (when and by which call a record
 * was last received): reading a board or source again must not count as changing it.
 */
const sourcesContent = sources => JSON.stringify(sources.map(({ updatedAt, callId, fragments, ...source }) =>
  ({ ...source, fragments: (fragments || []).map(({ callId: _call, ...fragment }) => fragment) })))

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
function boardOf(portfolio, boardId) { const board = portfolio.boards.find(row => row.id === boardId); requireValue(board, '该调查板不存在于当前会话', 'INVESTIGATION_NOT_FOUND'); return migrateMaterials(board) }
function requireRun(portfolio, boardId, runId, turnId) {
  const run = portfolio.runs.find(row => row.id === runId)
  requireValue(run?.boardId === boardId && run.status === 'running' && run.turnId === String(turnId ?? ''), '本次运行未绑定到这块调查板，或已经结束；请重新选择调查', 'INVESTIGATION_RUN_MISMATCH')
  return run
}
function newBoard(portfolio, title, objective) {
  requireValue(portfolio.boards.length < 128, '当前会话最多 128 块调查板，已有板仍可继续使用', 'INVESTIGATION_CAPACITY')
  const board = boardSchema.parse({ id: `B-${randomUUID()}`, title, objective,
    createdAt: now(), updatedAt: now(), knowledgeRevision: 0, layoutRevision: 0, clues: [], relations: [], reports: [], openQuestions: [], nextClue: 1, materialsVersion: 1 })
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
const DOCUMENT_SOURCE = /^document:([^:]*):(.+)$/u
/** The document an id names in any release: `document:<release>:<uid>` → `document:<uid>`; other ids as given. */
export function documentKey(value) {
  const named = DOCUMENT_SOURCE.exec(String(value ?? ''))
  return named ? `document:${named[2]}` : String(value ?? '')
}
const recordDocument = row => row.documentUid ? `document:${row.documentUid}` : documentKey(row.id)
/** Ids minted by the archive presentation already hash the release they belong to. */
const RELEASE_BOUND_ID = /^(?:local|cloud|web):[0-9a-f]{32}$/u
/**
 * A source's id is the identity its tool result already carries: a corpus document is
 * `document:<release>:<document_uid>`, a web page is its URL without fragment (hashed), and
 * anything else keeps the id its tool gave it, per release. No session or board numbers its
 * sources, so one document has one id in every session and on every board.
 */
export function sourceKey(source) {
  const given = String(source.sourceId || source.id || '')
  const named = DOCUMENT_SOURCE.exec(given)
  const uid = source.documentUid || (source.documentId ? documentUid(source.documentId) : named?.[2])
  const url = uid ? undefined : safeUrl(source.url)
  const key = uid ? `document:${source.dataVersion || named?.[1] || ''}:${uid}`
    : url ? `web:${hash(url.replace(/#.*$/u, '')).slice(0, 32)}`
      : source.dataVersion && !RELEASE_BOUND_ID.test(given) ? `${given}@${source.dataVersion}` : given
  return key.length <= 512 ? key : `source:${hash(key).slice(0, 32)}`
}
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
/** A source's card with what may be cited from it in this write (see reading). */
function sourceCard(portfolio, source) {
  const seen = reading(portfolio, source)
  return sourceMetadata({ ...source, agentRead: seen.agentRead, state: seen.agentRead ? 'read' : 'found', ranges: seen.ranges })
}
/** The source a reader means by a key; among several, one that was read. */
function pickSource(portfolio, key) {
  const matches = sourceCandidates(portfolio, key, true)
  return matches.find(source => source.agentRead) || matches[0]
}
function ingestSources(portfolio, incoming, callId, trusted) {
  const aliases = {}
  for (const raw of incoming.slice(0, 128)) {
    if (!raw?.title || !(raw.id || raw.sourceId)) continue
    const item = normalizeSource(raw, 'pending', callId, trusted)
    item.id = sourceKey(item)
    // A record carrying only the tool's id (a browser import) still names the source it came from.
    const previous = portfolio.sources.find(source => source.id === item.id)
      || (!item.documentUid && !item.documentId && !item.url
        ? portfolio.sources.find(source => source.sourceId === item.sourceId && source.dataVersion === item.dataVersion) : undefined)
    if (previous) item.id = previous.id
    else requireValue(portfolio.sources.length < 4096, '当前会话来源记录已满；已保存的资料不会删除', 'INVESTIGATION_CAPACITY')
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
 * A source key as models write it in prose: 《标题》, 「标题」, a leading [明日方舟] tag, or a
 * label such as PRTS Wiki《泰拉年表》. The title inside the book-title marks is the key.
 */
function cleanSourceKey(value) {
  let key = String(value ?? '').trim()
  const inner = /《([^《》]+)》/u.exec(key)
  if (inner) key = inner[1]
  return key.replace(/^\[[^\]]{1,12}\]\s*/u, '').replace(/^[「“"']+|[」”"']+$/gu, '').trim()
}
/** Board copies of the sources a board write can see, keyed by the portfolio view being written. */
const boardCopies = new WeakMap()
/**
 * What may be cited from a source: what this session read, joined with what the board being
 * written already holds as read. Outside a board write it is the session's own reading.
 */
function reading(portfolio, source) {
  const copy = boardCopies.get(portfolio)?.get(source.id)
  const rows = copy && copy !== source ? [source, copy] : [source]
  return { agentRead: rows.some(row => row.agentRead), ranges: uniqueRanges(rows.flatMap(row => row.agentRead ? row.ranges : [])),
    fragments: rows.flatMap(readingFragments), bodies: rows.map(row => row.content || row.excerpt).filter(Boolean) }
}
/**
 * A reference names a source by its id, by the document_uid the retrieval tools returned, by a
 * web page's URL, or by its full title, so citing needs no separate source-directory lookup.
 * When several sources match, a citation with lines or a quote prefers those actually read.
 */
/** `hint` ({ start, end, quote }, all optional) is what the citation asks of the source. */
function sourceCandidates(portfolio, key, needsRead, hint) {
  const direct = portfolio.sources.find(row => row.id === key)
    || portfolio.sources.find(row => row.id === portfolio.legacySourceIds?.[key])
  if (direct) return [direct]
  let matches = portfolio.sources.filter(row => row.sourceId === key || row.documentUid === key
    || (row.sourceRef && (row.sourceRef === key || row.sourceRef.split(':').at(-1) === key)))
  const url = matches.length ? undefined : safeUrl(key)?.replace(/#.*$/u, '')
  if (url) matches = portfolio.sources.filter(row => row.url?.replace(/#.*$/u, '') === url)
  if (!matches.length) matches = portfolio.sources.filter(row => row.title === key)
  if (!matches.length && looseTitle(key)) matches = portfolio.sources.filter(row => looseTitle(row.title) === looseTitle(key))
  const cleaned = cleanSourceKey(key)
  if (!matches.length && cleaned && cleaned !== key) return sourceCandidates(portfolio, cleaned, needsRead, hint)
  if (matches.length > 1 && needsRead) {
    const read = matches.filter(row => reading(portfolio, row).agentRead)
    if (read.length) matches = read
  }
  // One document kept under several releases (read before and after a corpus update, or a board
  // copy from another session) is one source to whoever names it: take the record that holds
  // the quoted text and the cited lines, else one that was read, else the latest.
  if (matches.length > 1 && new Set(matches.map(recordDocument)).size === 1) matches = [preferredRecord(portfolio, matches, hint)]
  return matches
}
function preferredRecord(portfolio, rows, { start, end, quote } = {}) {
  const score = row => {
    const seen = reading(portfolio, row)
    const covers = start && seen.agentRead && seen.ranges.some(r => r.start <= start && r.end >= end)
    const quoted = quote && [...seen.fragments.map(f => f.content), ...seen.bodies].some(body => originalQuotation(body, quote) !== null)
    return (quoted ? 4 : 0) + (covers ? 2 : 0) + (seen.agentRead ? 1 : 0)
  }
  return [...rows].sort((a, b) => score(b) - score(a) || String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
}
const citeHint = (start, end, quote) => ({ ...(start ? { start, end: end || start } : {}), ...(quote ? { quote } : {}) })
/** The one source a key names; several matches are an error that lists them. */
function requireSource(portfolio, key, needsRead, missing, hint) {
  const matches = sourceCandidates(portfolio, key, needsRead, hint)
  requireValue(matches.length <= 1, `来源 ${key} 对应多份资料（${matches.slice(0, 4).map(s => `《${s.title}》source_id=${s.id}`).join('；')}），请改用其中一份的 source_id`, 'INVESTIGATION_SOURCE_AMBIGUOUS')
  requireValue(matches[0], missing, 'INVESTIGATION_SOURCE_MISSING')
  return matches[0]
}
function resolveReferences(portfolio, incoming) {
  requireValue(Array.isArray(incoming) && incoming.length <= 32, 'sources 必须是最多 32 项的来源引用列表')
  return incoming.map(raw => {
    const ref = referenceSchema.parse(raw)
    const source = requireSource(portfolio, ref.source_id, Boolean(ref.line_start || ref.line_end || ref.quote),
      `来源 ${ref.source_id} 未在当前会话返回；请先用检索或阅读工具取得该资料，或用 investigation_get(section="sources", query=标题) 核对`,
      citeHint(ref.line_start, ref.line_end, ref.quote))
    const seen = reading(portfolio, source)
    const recovery = () => sourceRecovery({ ...source, agentRead: seen.agentRead, ranges: seen.ranges }, ref)
    if (ref.line_start || ref.line_end) {
      requireValue(ref.line_start && ref.line_end && ref.line_end >= ref.line_start, '引用行范围不完整')
      if (!seen.agentRead || !seen.ranges.some(r => r.start <= ref.line_start && r.end >= ref.line_end)) {
        throw investigationError('INVESTIGATION_SOURCE_UNREAD', '引用的行范围不在实际已读范围内', recovery())
      }
    }
    if (ref.quote) {
      const bodies = seen.fragments.length ? seen.fragments.filter(f => !ref.line_start
        || f.ranges.some(r => r.start <= ref.line_start && r.end >= ref.line_end)).map(f => f.content)
        : seen.bodies
      let original = null
      for (const body of bodies) {
        original = originalQuotation(body, ref.quote)
        if (original !== null) break
      }
      if (original === null) throw investigationError('INVESTIGATION_QUOTE_MISMATCH',
        `来源《${source.title}》的摘录不在保存的对应片段内；请读取对应原文或修正引文`, recovery())
      ref.quote = original
    }
    return { ...ref, source_id: source.id }
  })
}
/** Session sources whose titles contain the key or are contained in it: suggestions for a missing source. */
function closestSources(portfolio, key) {
  const wanted = looseTitle(cleanSourceKey(key))
  if (!wanted) return []
  return portfolio.sources.filter(row => { const title = looseTitle(row.title); return title && (title.includes(wanted) || wanted.includes(title)) })
    .slice(-4).map(row => ({ source_id: row.documentUid || row.id, title: row.title, read: Boolean(reading(portfolio, row).agentRead) }))
}
const positiveLine = value => { const n = Number(value); return Number.isInteger(n) && n > 0 ? n : undefined }
/**
 * Answer citations are a reference list, not clue evidence: a source the session retrieved is
 * accepted, and line numbers are kept only where they fall inside what was actually read. Lines
 * beyond that are narrowed to the read part or dropped, and the result says so; nothing fails
 * for a line range. Sources this session never returned are reported with close matches.
 */
function citeReferences(portfolio, incoming) {
  const accepted = [], adjusted = [], unresolved = []
  for (const raw of incoming) {
    // document_uid / title are what the retrieval results label the same identifier with.
    const key = String(raw?.source_id ?? raw?.document_uid ?? raw?.title ?? '').trim()
    if (!key) { unresolved.push({ source_id: null, reason: '缺少 source_id' }); continue }
    let start = positiveLine(raw.line_start), end = positiveLine(raw.line_end)
    if (start && !end) end = start
    if (end && !start) start = end
    if (start && end < start) [start, end] = [end, start]
    const matches = sourceCandidates(portfolio, key, Boolean(start), citeHint(start, end))
    if (matches.length !== 1) {
      unresolved.push(matches.length
        ? { source_id: key, reason: '对应多份资料，请改用其中一份的 source_id', candidates: matches.slice(0, 4).map(row => ({ source_id: row.id, title: row.title })) }
        : { source_id: key, reason: '本会话的检索或阅读结果中没有这份资料', candidates: closestSources(portfolio, key) })
      continue
    }
    const source = matches[0], seen = reading(portfolio, source)
    const ref = { source_id: source.id }
    if (start) {
      const inside = seen.agentRead && seen.ranges.some(r => r.start <= start && r.end >= end)
      const overlaps = seen.agentRead ? seen.ranges.map(r => ({ start: Math.max(r.start, start), end: Math.min(r.end, end) })).filter(r => r.start <= r.end) : []
      const read = seen.agentRead && seen.ranges.length ? seen.ranges.map(r => `${r.start}–${r.end}`).join('、') : '未读原文'
      if (inside) Object.assign(ref, { line_start: start, line_end: end })
      else if (overlaps.length) {
        const best = overlaps.sort((a, b) => (b.end - b.start) - (a.end - a.start))[0]
        Object.assign(ref, { line_start: best.start, line_end: best.end })
        adjusted.push({ source: source.title, requested: `${start}–${end}`, recorded: `${best.start}–${best.end}`, read_ranges: read })
      } else adjusted.push({ source: source.title, requested: `${start}–${end}`, recorded: '整篇（未记行号）', read_ranges: read })
    }
    const note = typeof raw.note === 'string' ? raw.note.trim() : ''
    accepted.push({ ...ref, title: bounded(source.title || '', 512), ...(note ? { note: bounded(note, 200) } : {}) })
  }
  return { accepted, adjusted, unresolved }
}
function citeSourceList(args) {
  let sources = args?.sources
  if (typeof sources === 'string') { try { sources = JSON.parse(sources) } catch { /* reported below as an invalid list */ } }
  if (!Array.isArray(sources) && args?.source_id !== undefined) sources = [args]
  if (sources && !Array.isArray(sources) && typeof sources === 'object') sources = [sources]
  return sources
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
  // A copy: a change that fails part-way leaves the saved clue untouched (an update saves the changes that pass).
  const next = previous ? clone(previous) : { id: clueId, kind: 'finding', title: '', summary: '', detail: '', interpretation: 'observation',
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
const levelRank = level => level ? MATERIAL_LEVELS.indexOf(level) + 1 : 0
const liveClues = board => board.clues.filter(c => !['retracted', 'superseded'].includes(c.status))
/** Material in the evidence box (any level). */
function boxed(board) { return board.evidenceInbox.filter(item => item.level) }
/** Boxed material no clue on the board uses yet: what is left to organise. */
function pendingEvidence(board) {
  const used = new Set(liveClues(board).flatMap(c => c.sources.map(ref => documentKey(ref.source_id))))
  return boxed(board).filter(item => !used.has(documentKey(item.source_id)))
}
/** The live clues using each material document. */
function materialClues(board) {
  const map = new Map()
  for (const clue of liveClues(board)) for (const ref of clue.sources) {
    const key = documentKey(ref.source_id)
    if (!map.get(key)?.includes(clue.id)) map.set(key, [...(map.get(key) || []), clue.id])
  }
  return map
}
/**
 * Files a document as the board's material and, with `level` (null = back to the archive rack only),
 * sets its place in the evidence box. The user's choice stands: PRTS never changes a level the user
 * set. PRTS raises levels and never lowers them, except taking its own material out of the box; an
 * automatic placement (`auto`, e.g. "PRTS read this") never brings back material taken out.
 * Returns whether anything changed.
 */
function placeMaterial(board, sourceId, { level, actor, note, defaultNote, auto = false } = {}) {
  const key = documentKey(sourceId)
  let item = board.evidenceInbox.find(row => documentKey(row.source_id) === key), changed = false, fresh = false
  if (!item) {
    fresh = true
    requireValue(board.evidenceInbox.length < 2048, '这块板的资料已达 2048 份上限，已有资料仍保留', 'INVESTIGATION_CAPACITY')
    item = { source_id: sourceId, note: '', level: null, addedBy: actor, addedAt: now(), updatedAt: now() }
    board.evidenceInbox.push(item); changed = true
  }
  if (typeof note === 'string' && note && note !== item.note && (actor === 'user' || item.levelBy !== 'user' || !item.note)) {
    item.note = bounded(note, 600); changed = true
  }
  const before = item.level
  if (level !== undefined) {
    if (actor === 'user') {
      if (item.level !== level || item.levelBy !== 'user') {
        item.level = level; item.levelBy = 'user'; changed = true
        if (level === null) item.removedBy = 'user'; else delete item.removedBy
      }
    } else if (item.levelBy !== 'user') {
      if (level === null) {
        if (item.level !== null) { item.level = null; item.levelBy = 'agent'; item.removedBy = 'agent'; changed = true }
      } else if (!(auto && item.removedBy) && levelRank(level) > levelRank(item.level)) {
        item.level = level; item.levelBy = 'agent'; delete item.removedBy; changed = true
      }
    }
  }
  // A default note labels material this call brought in or raised, never material already in place.
  if (defaultNote && !item.note && (fresh || levelRank(item.level) > levelRank(before))) { item.note = bounded(defaultNote, 600); changed = true }
  if (changed) item.updatedAt = now()
  return changed
}
/** Entries written before the levels, and boards that had none, become the board's material. */
function migrateMaterials(board, sources = []) {
  if (board.materialsVersion >= 1) return board
  for (const item of board.evidenceInbox) {
    if (!item.status) continue
    if (item.status === 'removed') { item.level = null; item.levelBy = item.removedBy || item.addedBy; item.removedBy = item.levelBy }
    else { item.level = item.addedBy === 'user' ? 'key' : 'related'; item.levelBy = item.addedBy; delete item.removedBy }
    delete item.status; delete item.clueIds
  }
  // What the clues use, and what PRTS read for the board, were part of the investigation all along.
  for (const ref of liveClues(board).flatMap(c => c.sources)) placeMaterial(board, ref.source_id, { level: 'related', actor: 'agent', auto: true })
  for (const source of sources) if (source.agentRead) placeMaterial(board, source.id, { level: 'read', actor: 'agent', auto: true })
  board.materialsVersion = 1
  return board
}
function checkInboxRevision(board, revision) {
  requireValue(Number.isSafeInteger(revision) && revision === board.inboxRevision, '证据盒已经更新，请刷新后重试', 'INVESTIGATION_INBOX_CONFLICT')
}
function changeInbox(portfolio, board, changes, actor) {
  requireValue(Array.isArray(changes) && changes.length > 0 && changes.length <= 20, '每次整理证据盒需要 1–20 项变更')
  let changed = false
  for (const change of changes) {
    const source = requireSource(portfolio, change.source_id, false, '只能放入本会话实际返回的资料；先用检索或阅读工具取得这份资料')
    requireValue(['add', 'remove', 'level'].includes(change.action), '证据盒操作只能是 add、remove 或 level')
    const item = board.evidenceInbox.find(row => documentKey(row.source_id) === documentKey(source.id))
    if (change.action === 'remove') {
      requireValue(item?.level, '这份资料不在证据盒里', 'INVESTIGATION_INBOX_CONFLICT')
      requireValue(actor === 'user' || item.levelBy !== 'user', '用户放入或定级的资料不要自动移出', 'INVESTIGATION_USER_EDIT')
      changed = placeMaterial(board, source.id, { level: null, actor }) || changed
      continue
    }
    const level = change.level ?? (change.action === 'add' ? (actor === 'user' ? 'key' : 'related') : undefined)
    requireValue(MATERIAL_LEVELS.includes(level), `level 只能是 ${MATERIAL_LEVELS.join(' / ')}`)
    if (actor === 'agent') {
      requireValue(change.note === undefined || (typeof change.note === 'string' && change.note.length <= 600), '请用 600 字以内说明这份资料的用途')
      requireValue(!(item?.levelBy === 'user' && item.level === null), '用户已移出这份资料，不要自动放回', 'INVESTIGATION_USER_EDIT')
    }
    changed = placeMaterial(board, source.id, { level, actor, note: change.note }) || changed
  }
  if (changed) { board.inboxRevision++; board.updatedAt = now() }
}
/** Material the given clues use is at least related to the investigation. */
function consumeEvidence(board, clues) {
  let changed = false
  for (const ref of clues.filter(c => !['retracted', 'superseded'].includes(c.status)).flatMap(c => c.sources)) {
    changed = placeMaterial(board, ref.source_id, { level: 'related', actor: 'agent' }) || changed
  }
  if (changed) board.inboxRevision++
}
/** Files what the board's running turns found as its material; what PRTS read goes into the box. */
function sweepFinds(portfolio, board) {
  const turns = new Set(portfolio.runs.filter(run => run.boardId === board.id && run.status === 'running').map(run => run.turnId))
  let changed = false
  for (const row of portfolio.turnFinds || []) {
    if (!turns.has(row.turn)) continue
    for (const sourceId of row.ids) {
      const source = portfolio.sources.find(s => s.id === sourceId)
      if (!source) continue
      changed = placeMaterial(board, source.id, source.agentRead ? { level: 'read', actor: 'agent', auto: true } : { actor: 'agent' }) || changed
    }
  }
  if (changed) board.inboxRevision++
  return changed
}
/** The board's material as shown: each document with its level, who placed it, and the clues using it. */
function materialRows(board) {
  const clues = materialClues(board)
  return board.evidenceInbox.map(item => ({ source_id: item.source_id, level: item.level, levelBy: item.levelBy || null, addedBy: item.addedBy,
    note: item.note, addedAt: item.addedAt, updatedAt: item.updatedAt, removedBy: item.removedBy || null, clueIds: clues.get(documentKey(item.source_id)) || [] }))
}
function citationView(portfolio, rows) {
  return rows.map(row => ({ ...clone(row), sources: row.sources.map(ref => ({ ...clone(ref),
    source: sourceMetadata(portfolio.sources.find(s => s.id === ref.source_id) || { id: ref.source_id, title: ref.title || ref.source_id }) })) }))
}
function boardSummary(board, portfolio) {
  const latest = board.reports.at(-1), run = [...portfolio.runs].reverse().find(run => run.boardId === board.id)
  return { id: board.id, title: board.title, objective: board.objective, updatedAt: board.updatedAt,
    knowledgeRevision: board.knowledgeRevision, layoutRevision: board.layoutRevision, inboxRevision: board.inboxRevision, pendingEvidenceCount: pendingEvidence(board).length,
    boxCount: boxed(board).length, materialCount: board.evidenceInbox.length,
    clueCount: board.clues.filter(c => !['retracted', 'superseded'].includes(c.status)).length,
    reportVersion: latest?.version || 0, reportStale: !!latest && latest.basisKnowledgeRevision !== board.knowledgeRevision,
    run: run ? clone(run) : null }
}

/** Joins two records of one source; whichever was read wins, and readings accumulate. */
function mergeSource(existing, incoming) {
  if (!existing) return clone(incoming)
  const read = existing.agentRead || incoming.agentRead
  let fragments = existing.fragments || []
  try { fragments = mergeReadingFragments(existing, incoming) } catch { /* keep the stored fragments at capacity */ }
  return { ...existing, ...(incoming.agentRead || !existing.agentRead ? clone(incoming) : {}), id: existing.id, agentRead: read, state: read ? 'read' : 'found',
    agentReceived: Boolean(existing.agentReceived || incoming.agentReceived), ranges: uniqueRanges([...existing.ranges, ...incoming.ranges]), fragments }
}
/** A source list for display: board copies overlaid by this session's records, without bodies being re-hashed. */
function overlaySources(session, board) {
  const rows = new Map(board.map(source => [source.id, source]))
  for (const source of session) {
    const copy = rows.get(source.id)
    rows.set(source.id, !copy ? source : { ...(source.agentRead || !copy.agentRead ? source : copy), agentRead: source.agentRead || copy.agentRead,
      state: source.agentRead || copy.agentRead ? 'read' : 'found', ranges: uniqueRanges([...copy.ranges, ...source.ranges]) })
  }
  return [...rows.values()]
}
function* boardReferences(board) {
  const clues = function* (rows) { for (const clue of rows || []) yield* clue.sources || [] }
  yield* clues(board.clues)
  yield* board.evidenceInbox || []
  for (const report of board.reports || []) {
    yield* clues(report.clues)
    if (report.boardSnapshot) { yield* clues(report.boardSnapshot.clues); yield* report.boardSnapshot.evidenceInbox || [] }
  }
}
function* boardSourceCards(board) {
  for (const report of board.reports || []) { yield* report.sources || []; yield* report.boardSnapshot?.sources || [] }
}
/**
 * The sources a board keeps after a write: those its clues, evidence box and reports still refer
 * to, from what it held and this session's records. A source both hold gains the session's reading;
 * a source nothing on the board refers to any more is dropped, so the record does not only grow.
 */
function boardSources(board, sessionSources, held) {
  const cited = new Set([...[...boardReferences(board)].map(ref => ref.source_id), ...[...boardSourceCards(board)].map(card => card.id)])
  const next = new Map(held.filter(source => cited.has(source.id)).map(source => [source.id, source]))
  const mine = new Map(sessionSources.map(source => [source.id, source]))
  for (const sourceId of cited) {
    const source = mine.get(sourceId), copy = next.get(sourceId)
    if (!source) continue
    if (!copy) next.set(sourceId, clone(source))
    else if (source.agentRead && source.updatedAt !== copy.updatedAt) next.set(sourceId, mergeSource(copy, source))
  }
  return [...next.values()]
}
const BOARD_BYTES = 32 * 1024 * 1024
/**
 * Board sources without the saved reading no citation needs: fragments are kept when they hold a
 * line range or a quote cited by a clue still on the board, and the rest of the text goes. Read
 * ranges stay, so verified lines remain citable by number; quoting them needs a fresh read.
 */
function compactBoardSources(board, sources) {
  const live = board.clues.filter(clue => !['retracted', 'superseded'].includes(clue.status))
  const refs = new Map()
  for (const ref of live.flatMap(clue => clue.sources)) refs.set(ref.source_id, [...(refs.get(ref.source_id) || []), ref])
  return sources.map(source => {
    const wanted = refs.get(source.id) || []
    const needed = fragment => wanted.some(ref => (ref.line_start && fragment.ranges.some(r => r.start <= ref.line_end && r.end >= ref.line_start))
      || (ref.quote && originalQuotation(fragment.content, ref.quote) !== null))
    const fragments = (source.fragments || []).filter(needed)
    const { content, ...rest } = source
    return { ...rest, fragments, ...(fragments.length || !content ? {} : wanted.some(ref => ref.quote) ? { content } : {}) }
  })
}
/** Renames source ids across one board; references that collapse onto one source are joined. */
function renameBoardSources(board, rename) {
  const clues = rows => {
    for (const clue of rows || []) {
      for (const ref of clue.sources || []) ref.source_id = rename(ref.source_id)
      clue.sources = [...new Map((clue.sources || []).map(ref => [JSON.stringify(ref), ref])).values()]
    }
  }
  // Entries that collapse onto one source keep the one still pending (the user's open material),
  // else the most recently updated one.
  let collapsed = false
  const inbox = rows => {
    const kept = new Map()
    for (const item of rows || []) {
      item.source_id = rename(item.source_id)
      const other = kept.get(item.source_id)
      if (!other) { kept.set(item.source_id, item); continue }
      collapsed = true
      const rank = row => levelRank(row.level) + (row.status === 'pending' ? 1 : 0)
      const wins = rank(item) !== rank(other) ? rank(item) > rank(other) : String(item.updatedAt) >= String(other.updatedAt)
      if (wins) kept.set(item.source_id, item)
    }
    return [...kept.values()]
  }
  const cards = rows => { for (const card of rows || []) card.id = rename(card.id); return [...new Map((rows || []).map(card => [card.id, card])).values()] }
  clues(board.clues)
  board.evidenceInbox = inbox(board.evidenceInbox)
  if (collapsed) board.inboxRevision++
  for (const report of board.reports || []) {
    clues(report.clues); report.sources = cards(report.sources)
    if (report.boardSnapshot) {
      clues(report.boardSnapshot.clues)
      report.boardSnapshot.evidenceInbox = inbox(report.boardSnapshot.evidenceInbox)
      if (report.boardSnapshot.sources) report.boardSnapshot.sources = cards(report.boardSnapshot.sources)
    }
  }
}
/** Gives every source its identity as id; returns the old → new ids that changed. */
function rekeySources(sources) {
  const renamed = new Map()
  for (const source of sources) { const next = sourceKey(source); if (next !== source.id) renamed.set(source.id, next) }
  if (!renamed.size) return { renamed, sources }
  const kept = new Map()
  for (const source of sources) {
    const next = renamed.get(source.id) || source.id
    kept.set(next, kept.has(next) ? mergeSource(kept.get(next), { ...source, id: next }) : { ...source, id: next })
  }
  return { renamed, sources: [...kept.values()] }
}
/**
 * Sessions saved before sources took their identity as id numbered them R0001…: rename the
 * sources and everything that refers to them (bookmarks, notices, answer sources, unmigrated
 * boards). The old numbers stay usable as aliases for turns already in the transcript.
 */
function rekeyPortfolio(portfolio) {
  const { renamed, sources } = rekeySources(portfolio.sources)
  if (!renamed.size) return false
  const rename = value => renamed.get(value) || value
  portfolio.sources = sources
  for (const [old, next] of renamed) portfolio.legacySourceIds[old] = next
  portfolio.rack = [...new Map(portfolio.rack.map(item => [rename(item.source_id), { ...item, source_id: rename(item.source_id) }]).reverse()).values()].reverse()
  const notices = new Map()
  for (const item of portfolio.attention) {
    const next = ['rack', 'inbox'].includes(item.area) && item.item_id ? { ...item, item_id: rename(item.item_id) } : item
    next.key = JSON.stringify([next.area, next.board_id || '', next.item_id || ''])
    if (!notices.has(next.key) || notices.get(next.key).revision <= next.revision) notices.set(next.key, next)
  }
  portfolio.attention = [...notices.values()]
  for (const row of portfolio.citations) for (const ref of row.sources) ref.source_id = rename(ref.source_id)
  for (const board of portfolio.boards) renameBoardSources(board, rename)
  return true
}
function libraryRow(doc) {
  const board = doc.board, latest = board.reports.at(-1)
  return libraryRowSchema.parse({ id: board.id, title: board.title, objective: board.objective, createdAt: board.createdAt, updatedAt: board.updatedAt,
    knowledgeRevision: board.knowledgeRevision, layoutRevision: board.layoutRevision, inboxRevision: board.inboxRevision,
    pendingEvidenceCount: pendingEvidence(board).length, clueCount: board.clues.filter(c => !['retracted', 'superseded'].includes(c.status)).length,
    boxCount: boxed(board).length, materialCount: board.evidenceInbox.length,
    reportVersion: latest?.version || 0, reportStale: !!latest && latest.basisKnowledgeRevision !== board.knowledgeRevision,
    sessions: doc.sessions.map(row => row.sessionId) })
}
function rowSummary(row, portfolio) {
  const run = [...(portfolio?.runs || [])].reverse().find(item => item.boardId === row.id)
  const { sessions, ...summary } = row
  return { ...summary, run: run ? clone(run) : null, sessionCount: sessions.length, inThisSession: usedBy(row, portfolio) }
}
/** A board this session worked on: listed on the board, or (past the 64 sessions a board lists) in its runs. */
function usedBy(row, portfolio) {
  return Boolean(portfolio && (row.sessions.includes(portfolio.sessionId) || portfolio.runs?.some(run => run.boardId === row.id)))
}
/** Evidence-box notices that name board-numbered sources (S…), from a build whose numbers were never kept. */
const staleNotice = item => item.area === 'inbox' && /^S[0-9a-f]{12}$/.test(String(item.item_id || ''))
/**
 * A library index rebuilt from a damaged record: rows that still read are kept, the legacy scan
 * runs again (it only adds boards the index lacks), and retry records start empty.
 */
function salvageLibrary(raw) {
  const rows = Array.isArray(raw?.boards) ? raw.boards.map(row => libraryRowSchema.safeParse(row)).filter(row => row.success).map(row => row.data) : []
  const seq = Number.isSafeInteger(raw?.commitSeq) && raw.commitSeq >= 0 ? raw.commitSeq + 1 : 1
  return librarySchema.parse({ schemaVersion: 1, commitSeq: seq, boards: [...new Map(rows.map(row => [row.id, row])).values()].slice(-4096), legacyScanned: false, created: {} })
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
export function createInvestigationStore(storageDomain, { legacySessions, logger, boardBytes = BOARD_BYTES, sessionScope } = {}) {
  const domains = new Map(), snapshots = new Map(), listeners = new Map(), pendingReceipts = new Map()
  const boardTables = new Map(), locks = new Map(), boardUsers = new Map(), closingBoards = new Map(), closingSessions = new Map()
  let disposed = false
  const warn = message => { try { logger?.warn?.(`prts-investigation: ${message}`) } catch { /* logging never fails a write */ } }
  /**
   * Board libraries by scope key. Without `sessionScope` every session uses the shared library
   * (key ''). With it, the host names each session's scope (for example its end user): sessions
   * with the same scope share one library, and a board in another scope's library cannot be listed,
   * read or written. A session without a scope is refused rather than placed in the shared library.
   */
  const libraries = new Map(), sessionKeys = new Map()
  const emptyLibrary = () => ({ schemaVersion: 1, commitSeq: 0, boards: [], legacyScanned: false, created: {} })
  function libraryEntry(key) {
    let entry = libraries.get(key)
    if (!entry) { entry = { loading: null, state: emptyLibrary(), legacyScan: null }; libraries.set(key, entry) }
    return entry
  }
  const keyOf = sessionId => sessionKeys.get(sessionId) ?? ''
  const libraryOf = sessionId => libraryEntry(keyOf(sessionId)).state
  function resolveScope(sessionId) {
    if (!sessionScope) return ''
    const scope = sessionScope(sessionId)
    requireValue(typeof scope === 'string' && scope.trim().length > 0 && scope.length <= 512, '该会话没有归属，不能使用调查记录', 'INVESTIGATION_SCOPE_MISSING')
    return hash(`scope:${scope.trim()}`).slice(0, 32)
  }
  async function ensureLibrary(key) {
    requireValue(!disposed, '调查服务已关闭', 'INVESTIGATION_CLOSED')
    const entry = libraryEntry(key)
    entry.loading ??= (async () => {
      // Every investigation domain names its one table `portfolios`; the domain name tells them apart.
      // The index is opened without a strict schema: one damaged row must not lock every session
      // out of every board. It is checked here, and a damaged index is repaired (see salvageLibrary).
      const domain = await storageDomain.open({ name: key ? `prts_inv_library_${key}` : 'prts_inv_library', version: 1, layout: 'single', tables: { portfolios: { valueSchema: z.any() } } })
      const table = domain.table('portfolios')
      if (!table.get('state')) await table.put('state', librarySchema.parse({ schemaVersion: 1, commitSeq: 0, boards: [] }))
      const checked = librarySchema.safeParse(table.get('state'))
      if (!checked.success) {
        const raw = clone(table.get('state'))
        await table.put(`damaged-${Date.now()}`, raw)
        await table.put('state', salvageLibrary(raw))
        warn(`调查板库索引损坏，已保留原记录并按可读的条目重建：${checked.error.message.slice(0, 300)}`)
      }
      entry.state = librarySchema.parse(clone(table.get('state')))
      return { domain, table }
    })()
    const loading = entry.loading
    loading.catch(() => { if (entry.loading === loading) entry.loading = null })
    return loading
  }
  /** Board records stay open while used, and the least recently used beyond this many are closed. */
  const OPEN_BOARDS = 32
  async function boardTable(boardId) {
    await closingBoards.get(boardId)
    if (!boardTables.has(boardId)) {
      const loading = storageDomain.open({ name: `prts_board_${hash(boardId).slice(0, 32)}`, version: 1, layout: 'single',
        tables: { portfolios: { valueSchema: boardDocSchema } } }).then(domain => ({ domain, table: domain.table('portfolios') }))
      boardTables.set(boardId, loading)
      loading.catch(() => { if (boardTables.get(boardId) === loading) boardTables.delete(boardId) })
    } else {
      // Most recently used last.
      const loading = boardTables.get(boardId); boardTables.delete(boardId); boardTables.set(boardId, loading)
    }
    return boardTables.get(boardId)
  }
  /** Runs `task` with a board's open table; the table is not closed while any task holds it. */
  async function useBoard(boardId, task) {
    boardUsers.set(boardId, (boardUsers.get(boardId) || 0) + 1)
    try { return await task(await boardTable(boardId)) }
    finally {
      const left = boardUsers.get(boardId) - 1
      if (left) boardUsers.set(boardId, left); else boardUsers.delete(boardId)
      closeIdleBoards()
    }
  }
  function closeIdleBoards() {
    for (const [boardId, loading] of boardTables) {
      if (boardTables.size <= OPEN_BOARDS) return
      if (boardUsers.has(boardId) || locks.has(`board:${boardId}`)) continue
      boardTables.delete(boardId)
      const closing = loading.then(({ domain }) => domain.close()).catch(() => {})
        .finally(() => { if (closingBoards.get(boardId) === closing) closingBoards.delete(boardId) })
      closingBoards.set(boardId, closing)
    }
  }
  /** A board record, or null; boards absent from the index are never opened (no empty records). */
  async function readBoard(key, boardId) {
    await ensureLibrary(key)
    if (!libraryEntry(key).state.boards.some(row => row.id === boardId)) return null
    const value = await useBoard(boardId, ({ table }) => table.get('state'))
    if (!value) return null
    const doc = boardDocSchema.parse(clone(value))
    // A record whose sources carry other ids is renamed in memory; the next write saves it.
    const { renamed, sources } = rekeySources(doc.sources)
    if (renamed.size) { doc.sources = sources; renameBoardSources(doc.board, old => renamed.get(old) || old) }
    migrateMaterials(doc.board, doc.sources)
    return doc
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
  /** Once for the shared library: migrate sessions that saved boards before the library existed. Scoped libraries have no legacy. */
  function scanLegacy(key) {
    if (key) return Promise.resolve()
    const entry = libraryEntry('')
    entry.legacyScan ??= (async () => {
      const { table } = await ensureLibrary('')
      if (entry.state.legacyScanned || !legacySessions) return
      let complete = true
      for (const sessionId of await legacySessions()) {
        const wasOpen = domains.has(sessionId)
        try {
          await ensure(sessionId)
          if (snapshots.get(sessionId)?.boards.length) complete = false
        } catch { complete = false /* that session migrates when it next opens */ }
        // Sessions opened only to migrate them are not kept in memory.
        if (!wasOpen) await releaseSession(sessionId)
      }
      if (!complete) return
      const next = await table.update('state', current => ({ ...librarySchema.parse(clone(current)), legacyScanned: true }))
      entry.state = librarySchema.parse(clone(next))
    })()
    // Best effort: a failed scan is retried by the next listing and never fails the caller.
    return entry.legacyScan.catch(error => { entry.legacyScan = null; warn(`旧会话调查板迁移未完成：${error?.message ?? error}`) })
  }
  const combinedSeq = sessionId => (snapshots.get(sessionId)?.commitSeq || 0) + libraryOf(sessionId).commitSeq
  /** Wakes the sessions of one library; other scopes never see its commits. */
  function notifyAll(key) {
    for (const [sessionId, rows] of listeners) if (keyOf(sessionId) === key) for (const listener of [...rows]) { try { listener(combinedSeq(sessionId)) } catch {} }
  }
  /** `operation` ({ key, hash, result, created }) records the write for retries (see boardDocSchema.applied). */
  async function writeBoard(split, previous, sessionId, operation) {
    const applied = { ...(previous?.applied || {}) }
    if (operation) { delete applied[operation.key]; applied[operation.key] = { hash: operation.hash, result: JSON.parse(JSON.stringify(operation.result)), at: now() } }
    const doc = boardDocSchema.parse({ schemaVersion: 1, boardId: split.board.id, commitSeq: (previous?.commitSeq || 0) + 1, board: split.board, sources: split.sources,
      sessions: [...(previous?.sessions || []).filter(row => row.sessionId !== sessionId), { sessionId, at: now() }].slice(-64),
      applied: newest(applied, APPLIED_LIMIT) })
    // Over the limit, saved reading not needed by any citation on the board is shed before giving up.
    if (Buffer.byteLength(JSON.stringify(doc)) > boardBytes) doc.sources = compactBoardSources(doc.board, doc.sources)
    requireValue(Buffer.byteLength(JSON.stringify(doc)) <= boardBytes, '这块调查板的数据已达 32 MiB，本次变更尚未保存', 'INVESTIGATION_CAPACITY')
    const key = keyOf(sessionId), entry = libraryEntry(key)
    const { table: lib } = await ensureLibrary(key)
    if (!previous) requireValue(entry.state.boards.length < 4096, '调查板库已达 4096 块，已有调查板仍可继续使用', 'INVESTIGATION_CAPACITY')
    return useBoard(doc.boardId, async ({ table: boards }) => {
      await boards.put('state', doc)
      let next
      try {
        next = await lib.update('state', current => {
          const state = librarySchema.parse(clone(current))
          state.boards = [...state.boards.filter(row => row.id !== doc.boardId), libraryRow(doc)]
          if (operation?.created) { delete state.created[operation.key]; state.created = newest({ ...state.created, [operation.key]: doc.boardId }, CREATED_LIMIT) }
          state.commitSeq++
          return state
        })
      } catch (error) {
        // The index did not take the write: put the earlier record back so both agree. A new
        // board's record is removed where the backend allows; unlisted records are never opened.
        try { if (previous) await boards.put('state', boardDocSchema.parse(previous)); else await boards.delete?.('state') } catch { /* the original error is what the caller needs */ }
        throw error
      }
      entry.state = librarySchema.parse(clone(next))
      notifyAll(key)
      return doc
    })
  }
  /** Takes back a board write whose session commit failed, so a retry starts from the same state. */
  async function restoreBoard(key, previous, boardId, operationId) {
    const entry = libraryEntry(key)
    const { table: lib } = await ensureLibrary(key)
    if (previous) await useBoard(boardId, ({ table }) => table.put('state', boardDocSchema.parse(previous)))
    const next = await lib.update('state', current => {
      const state = librarySchema.parse(clone(current))
      state.boards = [...state.boards.filter(row => row.id !== boardId), ...(previous ? [libraryRow(previous)] : [])]
      if (!previous && operationId) delete state.created[operationId]
      state.commitSeq++
      return state
    })
    entry.state = librarySchema.parse(clone(next))
    notifyAll(key)
    if (!previous) await useBoard(boardId, ({ table }) => table.delete?.('state')).catch(() => {})
  }
  /**
   * One board write from one session. The apply callback sees the classic portfolio shape: this
   * board in `boards`, and in `sources` the session's own records followed by the board's copies
   * of sources the session lacks, so the existing board logic applies unchanged. The board record
   * is written first and the session (idempotency record, runs, notices, sources) only after it,
   * so a failed board write leaves the session exactly as it was; the session lock keeps other
   * session writes out in between.
   */
  async function boardTransaction(sessionId, boardId, key, input, apply, signal) {
    await ensure(sessionId)
    const scopeKey = keyOf(sessionId), entry = libraryEntry(scopeKey)
    await ensureLibrary(scopeKey)
    if (boardId) requireValue(entry.state.boards.some(row => row.id === boardId), '该调查板不存在；用 investigation_get 查看已有调查板', 'INVESTIGATION_NOT_FOUND')
    return withLock(boardId ? `board:${boardId}` : `create:${randomUUID()}`, () => withLock(`session:${sessionId}`, async () => {
      abort(signal)
      const { table } = await ensure(sessionId)
      const saved = table.get('state'), requestHash = hash(input), mutationKey = hash(key)
      const cached = saved.mutations[mutationKey]
      if (cached) { requireValue(cached.hash === requestHash, '同一个操作 ID 不能用于不同内容', 'INVESTIGATION_IDEMPOTENCY'); return clone(cached.result) }
      const operationId = operationKey(sessionId, mutationKey)
      // The board took this operation but the session never recorded it (a crash or a failed
      // session write whose undo also failed): record the saved result instead of applying again.
      const landedId = boardId || entry.state.created[operationId]
      const landed = landedId ? await readBoard(scopeKey, landedId) : null
      const done = landed?.applied[operationId]
      if (done) {
        requireValue(done.hash === requestHash, '同一个操作 ID 不能用于不同内容', 'INVESTIGATION_IDEMPOTENCY')
        await commitSession(sessionId, table, sealMutation(portfolioSchema.parse(clone(saved)), mutationKey, requestHash, done.result))
        return clone(done.result)
      }
      const previous = boardId ? landed : null
      if (boardId) requireValue(previous, '该调查板不存在；用 investigation_get 查看已有调查板', 'INVESTIGATION_NOT_FOUND')
      const portfolio = portfolioSchema.parse(clone(saved))
      // Boards a failed migration left in the session stay there until they move.
      const unmigrated = portfolio.boards
      const own = new Set(portfolio.sources.map(source => source.id))
      const copies = new Map((previous?.sources || []).map(source => [source.id, clone(source)]))
      portfolio.boards = previous ? [clone(previous.board)] : []
      portfolio.sources.push(...[...copies.values()].filter(source => !own.has(source.id)))
      boardCopies.set(portfolio, copies)
      const result = apply(portfolio)
      const board = previous ? portfolio.boards.find(row => row.id === previous.board.id) : portfolio.boards[0]
      if (board) { migrateMaterials(board); sweepFinds(portfolio, board) }
      // The session keeps its own records and what this write added; board-only copies leave again.
      portfolio.sources = portfolio.sources.filter(source => own.has(source.id) || !copies.has(source.id))
      portfolio.boards = unmigrated
      boardCopies.delete(portfolio)
      const next = sealMutation(portfolio, mutationKey, requestHash, result)
      abort(signal)
      const sources = board ? boardSources(board, next.sources, previous?.sources || []) : []
      // A write that leaves the board as it was (a repeated citation, resuming a board this
      // session already works on) does not rewrite it or wake every session watching the library.
      const unchanged = previous && board && boardContent(board) === boardContent(previous.board)
        && sourcesContent(sources) === sourcesContent(previous.sources) && previous.sessions.some(row => row.sessionId === sessionId)
      const written = board && !unchanged
      if (written) await writeBoard({ board, sources }, previous, sessionId, { key: operationId, hash: requestHash, result, created: !previous })
      try { await commitSession(sessionId, table, next) }
      catch (error) {
        // If this undo fails too, the board keeps the operation's record and a retry is answered from it.
        if (written) await restoreBoard(scopeKey, previous, board.id, operationId).catch(() => {})
        throw error
      }
      if (written && previous) {
        // The user's changes reach every session working on this shared board, not only this one.
        const seen = new Set((saved.attention || []).map(item => `${item.key}#${item.revision}`))
        const fresh = next.attention.filter(item => item.board_id === board.id && !seen.has(`${item.key}#${item.revision}`))
        const others = previous.sessions.map(row => row.sessionId).filter(other => other !== sessionId)
        if (fresh.length && others.length) shareNotices(others, fresh, operationId)
      }
      return clone(result)
    }))
  }
  const sharing = new Set()
  /** Best effort, after the write: a session that misses a notice still sees the change when it reads the board. */
  function shareNotices(sessionIds, notices, operationId) {
    const task = (async () => {
      for (const other of sessionIds) {
        if (disposed) return
        const wasOpen = domains.has(other)
        try {
          await mutate(other, `notice:${operationId}`, notices.map(item => [item.key, item.revision]), p => {
            for (const { key, revision, updated_at, ...change } of notices) noteUserChange(p, change)
            return { pending_count: p.attention.length }
          })
        } catch (error) { if (!disposed) warn(`未能把调查板修改提示同步到会话 ${other}：${error?.message ?? error}`) }
        if (!wasOpen && !disposed) await releaseSession(other).catch(() => {})
      }
    })()
    sharing.add(task); task.finally(() => sharing.delete(task))
  }
  /**
   * Boards written before the shared library move there the first time their session loads. A
   * board that cannot move (full library, damaged record) stays in the session and is tried again
   * next load; it never keeps the session from loading.
   */
  async function migrateBoards(sessionId, table) {
    const saved = portfolioSchema.parse(clone(table.get('state')))
    if (!saved.boards.length) return
    const moved = new Set()
    const key = keyOf(sessionId)
    try { await ensureLibrary(key) } catch (error) { warn(`调查板库不可用，会话 ${sessionId} 的旧调查板暂留会话中：${error?.message ?? error}`); return }
    for (const board of saved.boards) {
      try {
        await withLock(`board:${board.id}`, async () => {
          if (!libraryEntry(key).state.boards.some(row => row.id === board.id)) await writeBoard({ board: clone(board), sources: boardSources(board, saved.sources, []) }, null, sessionId)
        })
        moved.add(board.id)
      } catch (error) { warn(`调查板 ${board.id} 迁入板库失败，暂留会话中：${error?.message ?? error}`) }
    }
    if (!moved.size) return
    await table.update('state', current => {
      const next = portfolioSchema.parse(clone(current))
      next.boards = next.boards.filter(board => !moved.has(board.id))
      if (!next.boards.length && !next.migrations.includes(LIBRARY_MIGRATION)) next.migrations.push(LIBRARY_MIGRATION)
      next.commitSeq++
      return next
    })
  }
  /** Closes a session nobody is using (no watcher, write or pending receipt); a later ensure reopens it. */
  async function releaseSession(sessionId) {
    if (listeners.get(sessionId)?.size || locks.has(`session:${sessionId}`) || pendingReceipts.has(sessionId)) return
    const loading = domains.get(sessionId)
    if (!loading) return
    domains.delete(sessionId); snapshots.delete(sessionId); sessionKeys.delete(sessionId)
    const closing = loading.then(({ domain }) => domain.close()).catch(() => {})
      .finally(() => { if (closingSessions.get(sessionId) === closing) closingSessions.delete(sessionId) })
    closingSessions.set(sessionId, closing)
    await closing
  }
  async function ensure(sessionId) {
    validateSession(sessionId); requireValue(!disposed, '调查服务已关闭', 'INVESTIGATION_CLOSED')
    // Asked on every access: a session the host now places elsewhere is refused, not moved.
    const key = resolveScope(sessionId)
    if (sessionKeys.has(sessionId)) requireValue(sessionKeys.get(sessionId) === key, '会话归属已改变，拒绝访问调查记录', 'INVESTIGATION_SCOPE_MISMATCH')
    if (closingSessions.has(sessionId)) await closingSessions.get(sessionId)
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
        if (table.get('state').sources.some(source => source.id !== sourceKey(source)) || table.get('state').attention?.some(staleNotice)) await table.update('state', current => {
          const next = portfolioSchema.parse(clone(current))
          if (rekeyPortfolio(next)) { next.rackRevision++; next.commitSeq++ }
          if (next.attention.some(staleNotice)) { next.attention = next.attention.filter(item => !staleNotice(item)); next.commitSeq++ }
          return next
        })
        // The first scope a session is opened with is kept with its record; a different one later is refused.
        const recorded = table.get('state').scope ?? ''
        if (recorded !== key) {
          requireValue(!recorded, '调查记录属于其他归属，拒绝访问', 'INVESTIGATION_SCOPE_MISMATCH')
          await table.update('state', current => ({ ...portfolioSchema.parse(clone(current)), scope: key, commitSeq: current.commitSeq + 1 }))
        }
        sessionKeys.set(sessionId, key)
        await migrateBoards(sessionId, table)
        const saved = portfolioSchema.parse(table.get('state'))
        requireValue(saved.sessionId === sessionId, '调查记录的会话身份不匹配')
        snapshots.set(sessionId, clone(saved))
        return { domain, table }
      })()
      domains.set(sessionId, loading)
      loading.catch(() => { if (domains.get(sessionId) === loading) { domains.delete(sessionId); sessionKeys.delete(sessionId) } })
    }
    return domains.get(sessionId)
  }
  /** Records a mutation's replayable result and enforces the session budgets; throws before anything is saved. */
  function sealMutation(portfolio, mutationKey, requestHash, result) {
    portfolio.commitSeq++
    portfolio.mutations[mutationKey] = { hash: requestHash, result: JSON.parse(JSON.stringify(result)) }
    // Every retained mutation remains replayable; exceeding the budget fails before commit.
    requireValue(Object.keys(portfolio.mutations).length <= 40000, '当前会话的调查操作记录已满，请开始新会话；已有调查不会删除', 'INVESTIGATION_CAPACITY')
    const checked = portfolioSchema.parse(portfolio)
    requireValue(Buffer.byteLength(JSON.stringify(checked)) <= 32 * 1024 * 1024, '当前会话调查数据已达 32 MiB，请开始新会话；本次变更尚未保存', 'INVESTIGATION_CAPACITY')
    return checked
  }
  async function commitSession(sessionId, table, portfolio) {
    const next = await table.update('state', () => portfolio)
    snapshots.set(sessionId, portfolioSchema.parse(clone(next)))
    for (const listener of listeners.get(sessionId) || []) { try { listener(combinedSeq(sessionId)) } catch {} }
  }
  /** One session-only write. Serialised with board writes from the same session. */
  function mutate(sessionId, key, input, apply, signal) {
    return withLock(`session:${sessionId}`, async () => {
      abort(signal)
      const { table } = await ensure(sessionId)
      const saved = table.get('state'), requestHash = hash(input), mutationKey = hash(key)
      const cached = saved.mutations[mutationKey]
      if (cached) { requireValue(cached.hash === requestHash, '同一个操作 ID 不能用于不同内容', 'INVESTIGATION_IDEMPOTENCY'); return clone(cached.result) }
      const portfolio = portfolioSchema.parse(clone(saved))
      const result = apply(portfolio)
      const next = sealMutation(portfolio, mutationKey, requestHash, result)
      abort(signal)
      await commitSession(sessionId, table, next)
      return clone(result)
    })
  }
  const store = {
    async read(sessionId, args = {}) {
      const { board_id, section = 'board', query = '', cursor = 0, limit = 20 } = args
      await store.flushReceipts(sessionId)
      const { table } = await ensure(sessionId), p = portfolioSchema.parse(table.get('state'))
      const key = keyOf(sessionId)
      await scanLegacy(key)
      // The library index loads lazily; a listing must not run against a library not read yet.
      await ensureLibrary(key)
      const working = [...p.runs].reverse().find(run => run.status === 'running')
      if (['rack', 'source', 'changes'].includes(section)) {
        const named = section === 'source' ? pickSource(p, args.source_id) : undefined
        const { _review, ...value } = inspectPortfolio(p, named ? { ...args, source_id: named.id } : args, boardSummary)
        if (section === 'rack') value.sources = value.sources.map(source => ({ ...source, content: p.sources.find(s => s.id === source.id)?.content }))
        return value
      }
      if (!board_id && section !== 'sources') {
        // The session's library: every board of its scope, most recently updated first.
        const rows = [...libraryEntry(key).state.boards].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .filter(b => !query || `${b.title} ${b.objective}`.toLowerCase().includes(String(query).toLowerCase()))
        const offset = Math.max(0, Number(cursor) || 0), count = Math.min(128, Math.max(1, Number(limit) || 20))
        return { commitSeq: combinedSeq(sessionId), rackRevision: p.rackRevision, workingBoardId: working?.boardId || null, boards: rows.slice(offset, offset + count).map(row => rowSummary(row, p)), nextCursor: rows.length > offset + count ? offset + count : null,
          citations: citationView(p, p.citations.slice(-16)) }
      }
      if (section === 'sources') return { commitSeq: combinedSeq(sessionId), sources: p.sources.slice(-Math.min(128, Number(limit) || 40)).map(sourceMetadata) }
      const doc = await readBoard(key, board_id)
      requireValue(doc, '该调查板不存在', 'INVESTIGATION_NOT_FOUND')
      const board = doc.board
      if (section === 'inbox') {
        // level: read | related | key | box (every level, the default) | archive (the whole rack)
        const level = args.level || 'box'
        const rows = materialRows(board).filter(row => level === 'archive' || (level === 'box' ? row.level : row.level === level))
        const offset = Math.max(0, Number(cursor) || 0), count = Math.min(128, Math.max(1, Number(limit) || 20))
        return { board_id: board.id, title: board.title, inbox_revision: board.inboxRevision, total: rows.length, pending_count: pendingEvidence(board).length,
          items: rows.slice(offset, offset + count).map(row => ({ ...row, source: sourceMetadata(doc.sources.find(s => s.id === row.source_id) || { id: row.source_id, title: row.source_id }) })),
          nextCursor: rows.length > offset + count ? offset + count : null }
      }
      const cited = new Set(liveClues(board).flatMap(c => c.sources.map(ref => ref.source_id)))
      const filed = new Set(board.evidenceInbox.map(item => item.source_id))
      return { commitSeq: combinedSeq(sessionId), workingBoardId: working?.boardId || null, ...boardSummary(board, p), board: clone(board),
        materials: materialRows(board),
        sessionCount: doc.sessions.length, inThisSession: doc.sessions.some(row => row.sessionId === sessionId),
        sources: doc.sources.filter(source => cited.has(source.id) || filed.has(source.id)).map(source => cited.has(source.id) ? clone(source) : sourceMetadata(source)) }
    },
    /** The session snapshot with `boards` as the library boards this session has worked on. */
    peek(sessionId) {
      const snapshot = snapshots.get(sessionId)
      if (!snapshot) return snapshot
      // Boards not yet moved to the library stay listed from the session itself.
      return { ...snapshot, boards: [...snapshot.boards, ...libraryOf(sessionId).boards.filter(row => usedBy(row, snapshot) && !snapshot.boards.some(board => board.id === row.id))]
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)) }
    },
    async prepare(sessionId) { await store.flushReceipts(sessionId); await ensure(sessionId); await scanLegacy(keyOf(sessionId)); await ensureLibrary(keyOf(sessionId)) },
    async inspect(sessionId, args = {}) {
      await store.prepare(sessionId)
      const { table } = await ensure(sessionId)
      const p = portfolioSchema.parse(table.get('state')), section = args.section || 'board'
      if (section === 'board' && !args.board_id) {
        const query = String(args.query || '').toLowerCase()
        const rows = [...libraryOf(sessionId).boards].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .filter(row => !query || `${row.title} ${row.objective}`.toLowerCase().includes(query))
        const offset = Math.max(0, Math.floor(Number(args.cursor) || 0)), count = Math.min(128, Math.max(1, Math.floor(Number(args.limit) || 20)))
        return { boards: rows.slice(offset, offset + count).map(row => rowSummary(row, p)), total: rows.length,
          nextCursor: rows.length > offset + count ? offset + count : null, ...reviewSummary(p), _review: [],
          guidance: '这是所有会话共享的调查板库，按最近更新排列；inThisSession 表示本会话用过。同一话题用其 board_id 延续（先读 section="clues" 了解已有线索），独立话题再新建。' }
      }
      if (args.board_id && ['board', 'clues', 'report', 'inbox'].includes(section)) {
        const doc = await readBoard(keyOf(sessionId), args.board_id)
        requireValue(doc, '该调查板不存在；先读取调查板目录', 'INVESTIGATION_NOT_FOUND')
        return inspectPortfolio({ ...p, boards: [doc.board], sources: overlaySources(p.sources, doc.sources) }, args, boardSummary)
      }
      if (section === 'source') {
        // The saved body may be on a board: another session read it, or this session only found it.
        const mine = pickSource(p, args.source_id)
        let source = mine
        if (!mine?.agentRead) {
          const boards = args.board_id ? [args.board_id] : libraryOf(sessionId).boards.filter(row => usedBy(row, p))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 8).map(row => row.id)
          for (const boardId of boards) {
            // A board that cannot be read is skipped; the others may still hold the body.
            const doc = await readBoard(keyOf(sessionId), boardId).catch(error => { if (args.board_id) throw error; return null })
            const copy = doc && pickSource({ sources: doc.sources }, mine?.id || args.source_id)
            if (copy && (copy.agentRead || !source)) source = mine ? mergeSource(copy, mine) : copy
            if (source?.agentRead) break
          }
        }
        if (source) return inspectPortfolio({ ...p, sources: [source] }, { ...args, source_id: source.id }, boardSummary)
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
          (s.id === sourceKey(raw) || s.sourceId === (raw.sourceId || raw.id)) && p.rack.some(r => r.source_id === s.id))) : args.sources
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
        // A stale revision means someone else changed the board since it was read. An omitted one is
        // read as "the current board": the Agent's own writes are serialised, and user-edited clues
        // are protected clue by clue (INVESTIGATION_USER_EDIT).
        if (!created && args.expected_revision !== undefined && args.expected_revision !== null) {
          requireValue(board.knowledgeRevision === args.expected_revision,
            `调查板已被其他操作更新：当前 revision 为 ${board.knowledgeRevision}（提交的是 ${args.expected_revision}）。请用 investigation_get 查看最新线索后，带 expected_revision=${board.knowledgeRevision} 重新提交`, 'INVESTIGATION_CONFLICT')
        }
        // Models sometimes send the arrays as JSON text.
        for (const key of ['clues', 'relations', 'merges']) {
          if (typeof args[key] === 'string') { try { args[key] = JSON.parse(args[key]) } catch { /* reported below */ } }
        }
        requireValue(Array.isArray(args.clues || []), 'clues 需要是线索对象数组（不是字符串）')
        const mapping = {}, updated = [], issues = []
        // Each clue stands alone: the ones that pass are saved, the others come back with what to fix.
        for (const [index, change] of (args.clues || []).entries()) {
          if (index >= 20) {
            issues.push({ clue_index: index, clue: change.id || change.client_key || change.title, code: 'INVESTIGATION_BATCH_LIMIT', message: '每次最多保存 20 条线索；这一条未保存，请下次提交' })
            continue
          }
          try { updated.push(cluePatch(p, board, change, 'agent', mapping).id) }
          catch (error) {
            if (!error.code && !(error instanceof z.ZodError)) throw error
            issues.push({ clue_index: index, clue: change.id || change.client_key || change.title,
              code: error.code || 'INVALID_INVESTIGATION', message: error instanceof z.ZodError ? error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('；') : error.message, ...error.details })
          }
        }
        // Nothing passed: the board is unchanged (a new board is not created) and the issues say why.
        if (issues.length && !updated.length) throw investigationError(issues[0].code,
          `本批线索都未保存，${created ? '新调查板也未创建' : `revision 仍为 ${board.knowledgeRevision}`}。逐条修正以下问题后重试：\n${JSON.stringify({ issues })}`,
          { applied: false, ...(created ? { board_created: false } : { revision: board.knowledgeRevision }), issues })
        const resolveId = value => mapping[value] || value
        const relations = Array.isArray(args.relations) ? args.relations : []
        for (const [index, raw] of relations.entries()) {
          const from = resolveId(raw.from), to = resolveId(raw.to)
          if (index >= 32 || from === to || !board.clues.some(c => c.id === from) || !board.clues.some(c => c.id === to)) {
            issues.push({ relation_index: index, code: 'INVESTIGATION_RELATION_SKIPPED',
              message: index >= 32 ? '每次最多 32 条关系；这一条未保存' : `关系 ${raw.from} → ${raw.to} 未保存：两端须是板上两条不同的线索（新线索用 client_key，已有线索用 id）` })
            continue
          }
          const existing = board.relations.find(r => r.from === from && r.to === to && r.type === raw.type)
          try {
            const relation = relationSchema.parse({ id: existing?.id || `rel-${randomUUID()}`, from, to, type: raw.type, label: raw.label || '' })
            if (existing) Object.assign(existing, relation); else board.relations.push(relation)
          } catch (error) {
            if (!(error instanceof z.ZodError)) throw error
            issues.push({ relation_index: index, code: 'INVESTIGATION_RELATION_SKIPPED', message: `关系未保存：${error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('；')}` })
          }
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
        consumeEvidence(board, board.clues.filter(c => updated.includes(c.id)))
        if (args.open_questions !== undefined) board.openQuestions = args.open_questions
        board.knowledgeRevision++; board.updatedAt = now()
        return { board_id: board.id, run_id: run.id, ...(created ? { board_created: true, title: board.title } : {}),
          revision: board.knowledgeRevision, inbox_revision: board.inboxRevision, created_ids: mapping, updated_ids: updated,
          ...(issues.length ? { applied: 'partial', not_saved: issues, note: `已保存 ${updated.length} 条线索；not_saved 中的项目未保存，只需修正并重新提交这些，已保存的不要重复提交` } : {}),
          warnings: board.clues.filter(c => updated.includes(c.id) && c.sources.some(ref => { const source = p.sources.find(s => s.id === ref.source_id); return !source || !reading(p, source).agentRead })).map(c => `${c.id} 包含仅检索摘要的来源，尚未读取全文`) }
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
        const named = aliases[args.source_id] || args.source_id
        const source = sourceCandidates(p, named, false)[0]
        const sourceId = source?.id || named, sourceTitle = source?.title || named
        if (args.action !== 'promote') {
          const before = board.inboxRevision
          changeInbox(p, board, [{ action: args.action, source_id: sourceId, level: args.level, ...(args.note ? { note: args.note } : {}) }], 'user')
          if (board.inboxRevision !== before) noteUserChange(p, { area: 'inbox', board_id: board.id, item_id: sourceId, action: args.action === 'level' ? `level:${args.level}` : args.action, title: sourceTitle })
        }
        else {
          const item = board.evidenceInbox.find(row => documentKey(row.source_id) === documentKey(sourceId))
          requireValue(item, '这份资料不在这块调查板的档案架里，请刷新', 'INVESTIGATION_INBOX_CONFLICT')
          requireValue(typeof args.title === 'string' && args.title.trim() && typeof args.detail === 'string' && args.detail.trim(), '先写下线索标题与摘记，再放上证据板')
          const clue = cluePatch(p, board, { title: args.title.trim(), summary: bounded(args.detail.trim(), 480), detail: args.detail.trim(),
            kind: args.kind || 'excerpt', interpretation: args.interpretation || 'question', status: args.interpretation === 'question' ? 'unresolved' : 'active',
            sources: [{ source_id: sourceId }] }, 'user', {})
          consumeEvidence(board, [clue]); board.knowledgeRevision++; board.updatedAt = now()
          noteUserChange(p, { area: 'inbox', board_id: board.id, item_id: sourceId, action: 'promoted', title: clue.title })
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
        const sources = p.sources.filter(s => cited.some(c => c.sources.some(ref => ref.source_id === s.id))).map(s => sourceCard(p, s))
        const boardSnapshot = boardStateSchema.parse(clone(board))
        boardSnapshot.sources = p.sources.filter(s => board.clues.some(c => c.sources.some(ref => ref.source_id === s.id))
          || board.evidenceInbox.some(item => item.source_id === s.id)).map(s => sourceCard(p, s))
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
          createdAt: now(), updatedAt: now(), knowledgeRevision: 0, layoutRevision: 0, clues: [], relations: [], reports: [], openQuestions: [], nextClue: 1, materialsVersion: 1 })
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
    recordSources(sessionId, sources, callId, turnId) {
      if (!sources.length) return Promise.resolve()
      const turn = turnId === undefined || turnId === null ? '' : bounded(String(turnId), 64)
      const recorded = mutate(sessionId, `sources:${callId}`, sources, p => {
        const aliases = ingestSources(p, sources, callId, true)
        if (Object.keys(aliases).length) p.rackRevision++
        if (turn) {
          // The turn's finds, so a board this turn works on files them as its material.
          const row = p.turnFinds.find(item => item.turn === turn) || (p.turnFinds.push({ turn, ids: [] }), p.turnFinds.at(-1))
          row.ids = [...new Set([...row.ids, ...Object.values(aliases)])].slice(-1024)
          p.turnFinds = p.turnFinds.slice(-32)
        }
        return { sources: aliases }
      })
      // A turn already working on a board files what it finds there now (a later board write would too).
      const pending = recorded.then(async value => {
        const run = turn && [...(snapshots.get(sessionId)?.runs || [])].reverse().find(row => row.turnId === turn && row.status === 'running')
        if (run) await boardTransaction(sessionId, run.boardId, `finds:${callId}`, { callId }, () => ({ filed: true }))
          .catch(error => warn(`资料未能记入调查板：${error?.message ?? error}`))
        return value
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
        const list = citeSourceList(args)
        requireValue(Array.isArray(list) && list.length >= 1 && list.length <= 32, 'sources 需要 1–32 份本轮回答实际用到的资料，格式为 {"sources":[{"source_id":"…"}]}')
        const { accepted: refs, adjusted, unresolved } = citeReferences(p, list)
        if (!refs.length) throw investigationError('INVESTIGATION_SOURCE_MISSING',
          `没有登记任何资料：${JSON.stringify(unresolved)}。source_id 用检索或阅读结果里的 document_uid（doc_ 开头）或完整标题；只登记本会话实际检索或阅读过的资料。`)
        const turn = bounded(String(execution.turnId ?? ''), 64)
        const previous = p.citations.find(row => row.turn === turn)
        const unique = [...new Map([...(previous?.sources || []), ...refs].map(ref => [JSON.stringify([ref.source_id, ref.line_start, ref.line_end]), ref])).values()]
        // A whole-source entry adds nothing next to an entry for specific lines of the same source.
        const merged = unique.filter(ref => ref.line_start || !unique.some(other => other.source_id === ref.source_id && other.line_start)).slice(0, 64)
        p.citations = [...p.citations.filter(row => row.turn !== turn), { turn, at: now(), sources: merged }].slice(-512)
        const run = [...p.runs].reverse().find(row => row.turnId === turn && row.status === 'running')
        const board = run && p.boards.find(row => row.id === run.boardId)
        let staged = 0
        if (board) {
          // What the answer used is related material; a level the user set (or a removal) stands.
          for (const sourceId of [...new Set(refs.map(ref => ref.source_id))].slice(0, 32)) {
            if (placeMaterial(board, sourceId, { level: 'related', actor: 'agent', note: refs.find(ref => ref.source_id === sourceId)?.note, defaultNote: '回答用到的资料' })) staged++
          }
          if (staged) { board.inboxRevision++; board.updatedAt = now() }
        }
        return { turn, cited: merged.length, ...(board ? { board_id: board.id, staged } : {}),
          ...(adjusted.length ? { adjusted, adjusted_note: '超出实际已读范围的行号已收窄或去掉，资料本身已登记；无需重试。' } : {}),
          ...(unresolved.length ? { unresolved, unresolved_note: '这些资料未登记；其余已登记。确实用到时改用 candidates 中的 source_id 单独登记。' } : {}) }
      }, execution.signal)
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
    /**
     * Moves every board of one scope's library into another's (scoped libraries only), for a host that
     * folds one end user into another (an anonymous visitor signing in to an account). The host first
     * makes `sessionScope` answer `toScope` for the moved user's sessions. Boards keep their records;
     * only the index rows move. Returns the number of boards moved.
     */
    async mergeScopes(fromScope, toScope) {
      requireValue(sessionScope, '只有按归属分库时才能合并调查板库', 'INVESTIGATION_SCOPE_MISSING')
      const keyFor = scope => {
        requireValue(typeof scope === 'string' && scope.trim() && scope.length <= 512, '归属标识无效', 'INVESTIGATION_SCOPE_MISSING')
        return hash(`scope:${scope.trim()}`).slice(0, 32)
      }
      const from = keyFor(fromScope), to = keyFor(toScope)
      if (from === to) return { moved: 0 }
      return withLock(`library-merge:${to}`, async () => {
        const { table: fromLib } = await ensureLibrary(from)
        const { table: toLib } = await ensureLibrary(to)
        const moving = librarySchema.parse(clone(fromLib.get('state'))).boards
        let moved = 0
        if (moving.length) {
          const next = await toLib.update('state', current => {
            const state = librarySchema.parse(clone(current))
            const present = new Set(state.boards.map(row => row.id))
            const added = moving.filter(row => !present.has(row.id))
            requireValue(state.boards.length + added.length <= 4096, '合并后调查板超过 4096 块', 'INVESTIGATION_CAPACITY')
            moved = added.length
            state.boards = [...state.boards, ...added]
            state.commitSeq++
            return state
          })
          libraryEntry(to).state = librarySchema.parse(clone(next))
          const emptied = await fromLib.update('state', current => ({ ...librarySchema.parse(clone(current)), boards: [], commitSeq: (current?.commitSeq || 0) + 1 }))
          libraryEntry(from).state = librarySchema.parse(clone(emptied))
        }
        // Open sessions of the folded scope now belong to the other library.
        for (const [sessionId, key] of sessionKeys) if (key === from) sessionKeys.set(sessionId, to)
        notifyAll(to)
        return { moved }
      })
    },
    /**
     * Erases one scope's data (scoped libraries only), for a host that deletes an end user: every board in
     * its library, the library index, and the investigation records of the listed sessions. Record files
     * remain as empty tables. Returns the counts erased.
     */
    async deleteScope(scope, sessionIds = []) {
      requireValue(sessionScope, '只有按归属分库时才能删除调查板库', 'INVESTIGATION_SCOPE_MISSING')
      requireValue(typeof scope === 'string' && scope.trim() && scope.length <= 512, '归属标识无效', 'INVESTIGATION_SCOPE_MISSING')
      const key = hash(`scope:${scope.trim()}`).slice(0, 32)
      return withLock(`library-merge:${key}`, async () => {
        const { table: lib } = await ensureLibrary(key)
        const rows = librarySchema.parse(clone(lib.get('state'))).boards
        for (const row of rows) {
          await withLock(`board:${row.id}`, () => useBoard(row.id, ({ table }) => table.delete('state')))
        }
        const next = await lib.update('state', current => ({ ...librarySchema.parse(clone(current)), boards: [], created: {},
          commitSeq: (current?.commitSeq || 0) + 1 }))
        libraryEntry(key).state = librarySchema.parse(clone(next))
        let sessions = 0
        for (const sessionId of sessionIds) {
          try {
            const { table } = await ensure(sessionId)
            await table.delete('state')
            sessions += 1
          } catch (error) { warn(`删除会话调查记录失败：${error?.message ?? error}`) }
          await releaseSession(sessionId)
        }
        notifyAll(key)
        return { boards: rows.length, sessions }
      })
    },
    /** Long-poll over the session and the shared library: boards written from other sessions also wake it. */
    async watch(sessionId, after, signal) {
      await ensure(sessionId); await ensureLibrary(keyOf(sessionId)); abort(signal)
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
    async close() {
      disposed = true
      for (const rows of listeners.values()) for (const listener of [...rows]) listener(-1)
      listeners.clear()
      await Promise.allSettled([...sharing])
      const opened = [...libraries.values()].map(entry => entry.loading).filter(Boolean)
      await Promise.allSettled([...domains.values(), ...boardTables.values(), ...opened].map(async loading => (await loading).domain.close()))
      await Promise.allSettled([...closingBoards.values(), ...closingSessions.values()])
      domains.clear(); boardTables.clear(); libraries.clear(); sessionKeys.clear(); snapshots.clear()
    },
  }
  return store
}

const stores = new WeakMap()
export function acquireInvestigationStore(facility, options) {
  let entry = stores.get(facility)
  if (!entry) { entry = { service: createInvestigationStore(facility, options), refs: 0, scoped: Boolean(options?.sessionScope) }; stores.set(facility, entry) }
  // One storage facility has one board-library layout: a shared and a scoped store over it would mix them.
  else requireValue(entry.scoped === Boolean(options?.sessionScope), '同一存储上的调查服务必须统一是否按会话归属分开板库', 'INVESTIGATION_SCOPE_CONFLICT')
  entry.refs++
  let released = false
  return { service: entry.service, release: async () => { if (released) return; released = true; if (--entry.refs === 0) { stores.delete(facility); await entry.service.close() } } }
}
