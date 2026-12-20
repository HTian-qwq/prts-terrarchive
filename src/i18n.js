/** Official localizations: exact source identities, independent of reading coverage. */
import { createHash } from 'node:crypto'
import { assertCorpusVersion, corpusVersionSnapshot, documentGame, documentUid,
  naturalDocumentTitle, DATA_VERSION_REF_PATTERN, dataVersionMatches, shortDataVersion } from './store.js'
import { LOCALIZATION_LANGUAGES } from './localization-format.js'

const PACKS = { endfield: 'endfield_official_game', arknights: 'official_game' }
const ID_PATTERNS = { endfield: /^-?[0-9]{1,20}$/u, arknights: /^ak1:[0-9a-f]{24}$/u }
const GAME_LABELS = { endfield: '终末地', arknights: '明日方舟' }
const states = new WeakMap()
const fields = ['text', 'name', 'title', 'actor', 'hint']
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
/** Synthetic Arknights identity: document_id + the Chinese anchor line number. */
export const arknightsStoryTextId = (documentId, lineNumber) =>
  'ak1:' + sha256(`${String(documentId)}\0${String(lineNumber)}`).slice(0, 24)
const normalize = (value) => String(value)
  .replace(/<image[^>]*>[\s\S]*?<\/image>|<image\s*=\s*[^>]*>/giu, '')
  .replace(/<br\s*\/?>/giu, '\n')
  .replace(/<@[^>]*>|<\/>|<\/?(?:color|b|i|size)(?:=[^>]*)?>/giu, '')
  .normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
const aliases = { 'zh-cn': 'CN', 'zh-hans': 'CN', en: 'EN', ja: 'JP', ko: 'KR', tw: 'TC',
  'zh-tw': 'TC', 'zh-hant': 'TC', 'es-mx': 'MX', 'pt-br': 'BR', fr: 'FR', de: 'DE',
  ru: 'RU', it: 'IT', id: 'ID', th: 'TH', vi: 'VN' }
for (const [locale, code] of Object.entries({ 'en-us': 'EN', 'ja-jp': 'JP', 'ko-kr': 'KR',
  'fr-fr': 'FR', 'de-de': 'DE', 'ru-ru': 'RU', 'it-it': 'IT', 'id-id': 'ID', 'th-th': 'TH', 'vi-vn': 'VN' })) {
  aliases[locale] = code
}
const fault = (code, message) => Object.assign(new Error(message), { code,
  retryable: code === 'PACKAGE_VERSION_MISMATCH' })

export const I18N_DESCRIPTION = '查询明日方舟或终末地官方本地化原文。query/title/document_uid/text_ids 四选一；同文异译按来源消歧，中文行号不是译文行号。明日方舟第一版只覆盖官方剧情，按相同脚本的清洗后行序逐行对齐，片段用 literal；终末地使用官方文本 ID。续页原样提交返回的“续页”调用。原文与各语言译文完全相同的条目会合并为一组并汇总出处。'

export const I18N_PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['languages'],
  properties: {
    game: { type: 'string', enum: ['endfield', 'arknights'], description: '查询哪个游戏；单游戏会话可省略，默认 endfield' },
    query: { type: 'string', description: '名称或原句' },
    title: { type: 'string', description: '已有结果的完整篇章标题' },
    document_uid: { type: 'string', description: '已有结果的文档定位' },
    line: { type: 'integer', description: '已有中文结果中的行号' },
    text_ids: { type: 'array', items: { type: 'string' }, description: '返回的文本 ID 字符串，用于精确复查' },
    source_language: { type: 'string', description: '原句语言，默认 CN；支持 en/ja/ko/zh-CN 等代码' },
    languages: { type: 'array', items: { type: 'string' }, description: '1–4 种目标语言：CN/EN/JP/KR/TC/MX/BR/FR/DE/RU/IT/ID/TH/VN' },
    match_mode: { type: 'string', enum: ['exact', 'literal'], description: '默认 exact 精确匹配；片段用 literal' },
    include_ids: { type: 'boolean', description: '核验时返回内部 ID，默认 false' },
    max_matches: { type: 'integer', description: '每页候选数，默认 5，最多 20' },
    max_chars: { type: 'integer', description: '每页原文和译文的字符预算，默认 16000，范围 1000–48000' },
    data_version: { type: 'string', description: '已有结果的资料版本（可省略；续页给出的短版本号即可）' },
    after: { type: 'object', additionalProperties: false,
      required: ['position', 'text_offset'],
      properties: { data_version: { type: 'string' }, request_hash: { type: 'string' },
        position: { type: 'integer' }, text_offset: { type: 'integer' } },
      description: '原样复制 page.continuation.after' },
  },
}

export const I18N_OUTPUT_SCHEMA = {
  type: 'object', properties: {
    status: { type: 'string', enum: ['ok', 'not_found', 'unmapped_source', 'unavailable'] },
    game: { type: 'string' }, data_version: { type: 'string' }, game_version: { type: 'string' },
    source_language: { type: 'string' }, languages: { type: 'array', items: { type: 'string' } },
    matches: { type: 'array', items: { type: 'object', properties: {
      source: { type: 'object' }, translations: { type: 'object' },
      references: { type: 'array', items: { type: 'object' } }, reference_count: { type: 'integer' },
      text_id: { type: 'string' }, source_fields: { type: 'array', items: { type: 'object' } },
    } } },
    page: { type: 'object' }, message: { type: 'string' }, note: { type: 'string' },
  },
}

function language(value) {
  if (typeof value !== 'string') throw fault('INVALID_REQUEST', '语言代码必须是字符串')
  const result = aliases[value.toLowerCase()] || value.toUpperCase()
  if (!LOCALIZATION_LANGUAGES.includes(result)) throw fault('INVALID_REQUEST', `不支持的语言：${value}`)
  return result
}

function integer(value, minimum, maximum, name) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw fault('INVALID_REQUEST', `${name} 必须在 ${minimum}–${maximum} 之间`)
  }
  return value
}

export function normalizeI18nRequest(args, { defaultGame = 'endfield' } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some((key) => !Object.hasOwn(I18N_PARAMETERS.properties, key))) {
    throw fault('INVALID_REQUEST', 'corpus_i18n 包含不支持的参数')
  }
  const game = args.game ?? defaultGame
  if (typeof game !== 'string' || !Object.hasOwn(PACKS, game)) throw fault('INVALID_REQUEST', 'game 只支持 arknights 或 endfield')
  const locators = ['query', 'title', 'document_uid', 'text_ids'].filter((key) => args[key] !== undefined)
  if (locators.length !== 1) throw fault('INVALID_REQUEST', 'query/title/document_uid/text_ids 必须且只能提供一种')
  const locator = locators[0]
  const request = { game }
  if (locator === 'text_ids') {
    if (!Array.isArray(args.text_ids) || !args.text_ids.length || args.text_ids.length > 20
        || args.text_ids.some((id) => typeof id !== 'string' || !ID_PATTERNS[game].test(id))) {
      throw fault('INVALID_REQUEST', game === 'arknights'
        ? 'text_ids 必须是 1–20 个方舟本地化文本 ID 字符串，不能使用数字'
        : 'text_ids 必须是 1–20 个十进制字符串 ID，不能使用数字')
    }
    request.text_ids = [...new Set(args.text_ids)]
  } else {
    if (typeof args[locator] !== 'string' || !args[locator].trim() || args[locator].length > 12000) {
      throw fault('INVALID_REQUEST', `${locator} 必须是非空字符串，最多 12000 字符`)
    }
    request[locator] = args[locator].trim()
    if (locator === 'query' && !normalize(request.query)) throw fault('INVALID_REQUEST', 'query 必须包含可查询的文本')
    if (locator === 'document_uid' && !/^doc_[A-Za-z0-9_-]{16}$/u.test(request.document_uid)) {
      throw fault('INVALID_REQUEST', 'document_uid 必须来自检索结果')
    }
  }
  if (args.line !== undefined) {
    if (!['title', 'document_uid'].includes(locator)) throw fault('INVALID_REQUEST', 'line 只能与文档定位一起使用')
    request.line = integer(args.line, 1, 100_000_000, 'line')
  }
  if (!Array.isArray(args.languages) || args.languages.length < 1 || args.languages.length > 4) {
    throw fault('INVALID_REQUEST', 'languages 必须包含 1–4 种目标语言')
  }
  request.source_language = language(args.source_language ?? 'CN')
  request.languages = [...new Set(args.languages.map(language))]
  request.match_mode = args.match_mode ?? 'exact'
  if (!['exact', 'literal'].includes(request.match_mode)) throw fault('INVALID_REQUEST', 'match_mode 只支持 exact/literal')
  if (args.include_ids !== undefined && typeof args.include_ids !== 'boolean') throw fault('INVALID_REQUEST', 'include_ids 必须是布尔值')
  request.include_ids = args.include_ids ?? false
  request.max_matches = integer(args.max_matches ?? 5, 1, 20, 'max_matches')
  request.max_chars = integer(args.max_chars ?? 16000, 1000, 48000, 'max_chars')
  if (args.data_version !== undefined) {
    if (typeof args.data_version !== 'string' || !DATA_VERSION_REF_PATTERN.test(args.data_version)) throw fault('INVALID_REQUEST', 'data_version 必须是续页给出的资料版本（至少 8 位十六进制）')
    request.data_version = args.data_version
  }
  if (args.after !== undefined) {
    const after = args.after
    if (!after || typeof after !== 'object' || Array.isArray(after)
        || Object.keys(after).some((key) => !['data_version', 'position', 'request_hash', 'text_offset'].includes(key))
        || (after.data_version !== undefined && !DATA_VERSION_REF_PATTERN.test(String(after.data_version)))
        || (after.request_hash !== undefined && !/^[0-9a-f]{8,64}$/u.test(String(after.request_hash)))) {
      throw fault('INVALID_REQUEST', 'after 必须原样使用工具返回的续页位置')
    }
    request.after = { ...after,
      position: integer(after.position, 0, 1_000_000, 'after.position'),
      text_offset: integer(after.text_offset, 0, 10_000_000, 'after.text_offset') }
  }
  return request
}

function checkpoint(store, snapshot, signal) {
  assertCorpusVersion(store, snapshot)
  if (signal?.aborted) throw fault('CANCELLED', '本地化查询已取消')
}

function stateFor(store) {
  let state = states.get(store)
  if (!state || state.generation !== store._generation || state.version !== store.dataVersion) {
    state = { generation: store._generation, version: store.dataVersion,
      catalogs: new Map(), languages: new Map(), pending: new Map() }
    states.set(store, state)
  }
  return state
}

async function localizationMetaFor(store, game) {
  const packId = PACKS[game]
  const pack = store.packs.get(packId)
  let meta = pack?.localization
  if (!meta && game === 'arknights' && typeof store.readOptionalLocalization === 'function') {
    meta = await store.readOptionalLocalization('arknights-story-i18n')
  }
  return { packId, meta }
}

async function loadRows(store, snapshot, asset, packId) {
  try {
    const bytes = await store._readPacked(packId, asset.path, store.releaseId, asset)
    assertCorpusVersion(store, snapshot)
    return bytes.toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch (error) {
    assertCorpusVersion(store, snapshot)
    throw fault('INDEX_CORRUPT', `本地化附件读取失败：${error.message}`)
  }
}

async function archiveCatalogFor(store, snapshot, meta, game, packId) {
  const bytes = await store._readPacked(packId, meta.catalog.path, store.releaseId, meta.catalog)
  assertCorpusVersion(store, snapshot)
  const ids = [], documentIds = [], lineNumbers = [], byId = new Map(), byDocument = new Map()
  for (const raw of bytes.toString('utf8').split('\n')) {
    if (!raw) continue
    const entry = JSON.parse(raw)
    if (typeof entry.text_id !== 'string' || !ID_PATTERNS.arknights.test(entry.text_id)
        || byId.has(entry.text_id) || !Array.isArray(entry.references) || entry.references.length !== 1
        || !Array.isArray(entry.sources)) throw fault('INDEX_CORRUPT', '方舟本地化目录记录无效')
    const ref = entry.references[0]
    const found = store.documents.get(ref.document_id), doc = found?.document
    if (!doc || documentGame(doc) !== game || found.packId !== packId
        || ref.field !== 'text' || ref.alignment !== 'text'
        || !Number.isSafeInteger(ref.line_start) || ref.line_start !== ref.line_end
        || ref.line_start < 1 || ref.line_start > doc.line_count) {
      throw fault('INDEX_CORRUPT', '方舟本地化目录指向无效的官方来源')
    }
    const index = ids.length
    byId.set(entry.text_id, index); ids.push(entry.text_id)
    documentIds.push(ref.document_id); lineNumbers.push(ref.line_start)
    const list = byDocument.get(ref.document_id)
    if (list) list.push(index); else byDocument.set(ref.document_id, [index])
  }
  if (ids.length !== meta.text_count) throw fault('INDEX_CORRUPT', '本地化目录数量不一致')
  return {
    rows: null, byId, byDocument, ids,
    hasId: (id) => byId.has(id),
    entry: (id) => {
      const index = byId.get(id), documentId = documentIds[index]
      const doc = store.documents.get(documentId).document
      return { text_id: id, sources: [{ table: 'story_script', source_story_id: doc.source_story_id || '',
        line: lineNumbers[index] }], references: [{ document_id: documentId, line_start: lineNumbers[index],
        line_end: lineNumbers[index], field: 'text', alignment: 'text' }] }
    },
    idsForDocument: (documentId) => (byDocument.get(documentId) || []).map((index) => ids[index]),
  }
}

async function catalogFor(store, state, meta, snapshot, game, packId) {
  if (!state.catalogs.has(game)) {
    const promise = (game === 'arknights'
      ? archiveCatalogFor(store, snapshot, meta, game, packId)
      : (async () => {
          const rows = await loadRows(store, snapshot, meta.catalog, packId)
          const byId = new Map(), byDocument = new Map()
          for (const entry of rows) {
            if (typeof entry.text_id !== 'string' || !ID_PATTERNS[game].test(entry.text_id)
                || byId.has(entry.text_id) || !Array.isArray(entry.references) || !entry.references.length
                || !Array.isArray(entry.sources)) throw fault('INDEX_CORRUPT', '本地化目录记录无效')
            byId.set(entry.text_id, entry)
            for (const ref of entry.references) {
              const doc = store.documents.get(ref.document_id)?.document
              if (!doc || documentGame(doc) !== game
                  || store.documents.get(ref.document_id)?.packId !== packId
                  || !Number.isSafeInteger(ref.line_start) || !Number.isSafeInteger(ref.line_end)
                  || ref.line_start < 1 || ref.line_end < ref.line_start || ref.line_end > doc.line_count
                  || (ref.source_order !== undefined && (!Number.isSafeInteger(ref.source_order) || ref.source_order < 1))
                  || !fields.includes(ref.field) || !['text', 'record', 'document'].includes(ref.alignment)) {
                throw fault('INDEX_CORRUPT', '本地化目录指向无效的官方来源')
              }
              const ids = byDocument.get(ref.document_id) || new Set()
              ids.add(entry.text_id)
              byDocument.set(ref.document_id, ids)
            }
          }
          if (rows.length !== meta.text_count) throw fault('INDEX_CORRUPT', '本地化目录数量不一致')
          return { rows, byId, byDocument, hasId: (id) => byId.has(id), entry: (id) => byId.get(id),
            idsForDocument: (documentId) => [...(byDocument.get(documentId) || [])] }
        })()
    ).catch((error) => { state.catalogs.delete(game); throw error })
    state.catalogs.set(game, promise)
  }
  return state.catalogs.get(game)
}

async function dictionaryFor(store, state, meta, catalog, lang, snapshot, game, packId) {
  if (!meta.languages[lang]) return null
  const cacheKey = `${game}\0${lang}`
  if (state.languages.has(cacheKey)) {
    const cached = state.languages.get(cacheKey)
    state.languages.delete(cacheKey); state.languages.set(cacheKey, cached)
    return cached
  }
  if (!state.pending.has(cacheKey)) {
    const promise = (async () => {
      const value = game === 'arknights'
        ? await loadArknightsDictionary(store, snapshot, meta, catalog, lang, packId)
        : await loadEndfieldDictionary(store, snapshot, meta, catalog, lang, packId)
      assertCorpusVersion(store, snapshot)
      state.languages.set(cacheKey, value)
      while (state.languages.size > 4) state.languages.delete(state.languages.keys().next().value)
      return value
    })().finally(() => state.pending.delete(cacheKey))
    state.pending.set(cacheKey, promise)
  }
  return state.pending.get(cacheKey)
}

async function loadEndfieldDictionary(store, snapshot, meta, catalog, lang, packId) {
  const rows = await loadRows(store, snapshot, meta.languages[lang], packId)
  const byId = new Map(), exact = new Map(), search = []
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string'
        || typeof row[1] !== 'string' || !catalog.hasId(row[0]) || byId.has(row[0])) {
      throw fault('INDEX_CORRUPT', '本地化字典记录无效')
    }
    const [id, text] = row
    byId.set(id, text)
    const key = normalize(text)
    if (key) {
      const ids = exact.get(key) || []; ids.push(id); exact.set(key, ids)
      search.push([id, key])
    }
  }
  if (byId.size !== meta.text_count) throw fault('INDEX_CORRUPT', '本地化字典数量不一致')
  return { byId, exact, search }
}

async function loadArknightsDictionary(store, snapshot, meta, catalog, lang, packId) {
  // Keep only the aligned value array. Exact/literal query indexes are built on
  // demand, so document+line lookups do not pay for 430k normalized map keys.
  const bytes = await store._readPacked(packId, meta.languages[lang].path, store.releaseId, meta.languages[lang])
  const texts = new Array(meta.text_count)
  let count = 0
  for (const raw of bytes.toString('utf8').split('\n')) {
    if (!raw) continue
    const row = JSON.parse(raw)
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || typeof row[1] !== 'string') {
      throw fault('INDEX_CORRUPT', '本地化字典记录无效')
    }
    const index = catalog.byId.get(row[0])
    if (index === undefined || texts[index] !== undefined) throw fault('INDEX_CORRUPT', '本地化字典记录无效')
    texts[index] = row[1]; count += 1
  }
  if (count !== meta.text_count) throw fault('INDEX_CORRUPT', '本地化字典数量不一致')
  return { compact: true, texts }
}

function dictionaryValue(dictionary, catalog, id) {
  if (!dictionary) return undefined
  if (dictionary.compact) return dictionary.texts[catalog.byId.get(id)]
  return dictionary.byId.get(id)
}

function compactExact(dictionary, catalog) {
  if (!dictionary.exact) {
    const exact = new Map()
    for (let index = 0; index < dictionary.texts.length; index += 1) {
      const key = normalize(dictionary.texts[index])
      if (!key) continue
      const ids = exact.get(key) || []
      ids.push(catalog.ids[index]); exact.set(key, ids)
    }
    dictionary.exact = exact
  }
  return dictionary.exact
}

function publicReference(store, ref) {
  const doc = store.documents.get(ref.document_id).document
  const title = naturalDocumentTitle(doc)
  return { title, document_uid: documentUid(doc.document_id), line_start: ref.line_start,
    line_end: ref.line_end, field: ref.field, alignment: ref.alignment,
    citation: `《${title}》中文定位第 ${ref.line_start}${ref.line_end === ref.line_start ? '' : `–${ref.line_end}`} 行` }
}

function chunk(text, offset, width, available) {
  if (!available) return { status: 'unavailable' }
  if (!text?.trim()) return { status: 'missing_localization' }
  const chars = [...text]
  const start = Math.min(offset, chars.length), end = Math.min(offset + width, chars.length)
  return { status: 'available', text: chars.slice(start, end).join(''),
    ...(offset || end < chars.length ? { character_start: start, character_end: end,
      total_characters: chars.length, truncated: end < chars.length } : {}) }
}

export async function executeI18n(store, raw, { signal, enabledGames = ['endfield'] } = {}) {
  const enabled = [...new Set(enabledGames)].filter((game) => Object.hasOwn(PACKS, game))
  const request = normalizeI18nRequest(raw, { defaultGame: enabled.length === 1 ? enabled[0] : 'endfield' })
  if (!enabled.includes(request.game)) throw fault('INVALID_REQUEST', `当前未启用${GAME_LABELS[request.game]}资料`)
  await store.ready()
  const snapshot = corpusVersionSnapshot(store)
  checkpoint(store, snapshot, signal)
  if ((request.data_version && !dataVersionMatches(request.data_version, snapshot.dataVersion))
      || (request.after?.data_version && !dataVersionMatches(request.after.data_version, snapshot.dataVersion))) {
    throw fault('PACKAGE_VERSION_MISMATCH', '本地化查询所属资料版本已变化，请重新查询')
  }
  const { after, data_version: _version, ...identity } = request
  const requestHash = sha256(JSON.stringify(identity))
  if (after?.request_hash && !requestHash.startsWith(after.request_hash)) throw fault('INVALID_REQUEST', '续页参数与原查询不一致')
  const game = request.game, packId = PACKS[game]
  const base = { game, data_version: snapshot.dataVersion,
    source_language: request.source_language, languages: request.languages }
  const { meta } = await localizationMetaFor(store, game)
  if (!meta) return { ...base, status: 'unavailable', matches: [],
    message: game === 'arknights'
      ? '当前明日方舟官方资料包未安装可选的剧情多语言附件，请在 PRTS 语料设置中下载。'
      : `当前${GAME_LABELS[game]}官方资料包未包含多语言附件，请安装带本地化数据的版本。`,
    page: { has_more: false, continuation: null } }
  base.game_version = meta.game_version
  const state = stateFor(store)
  const catalog = await catalogFor(store, state, meta, snapshot, game, packId)
  checkpoint(store, snapshot, signal)
  const requestedLanguages = [...new Set([request.source_language, ...request.languages])]
  const dictionaries = new Map(await Promise.all(requestedLanguages.map(async (lang) =>
    [lang, await dictionaryFor(store, state, meta, catalog, lang, snapshot, game, packId)])))
  checkpoint(store, snapshot, signal)
  const source = dictionaries.get(request.source_language)
  if (!source) return { ...base, status: 'unavailable', matches: [],
    message: '当前附件没有查询所用的来源语言。', page: { has_more: false, continuation: null } }
  let ids = [], documentId = null
  if (request.query) {
    const query = normalize(request.query)
    if (source.compact) {
      if (request.match_mode === 'exact') ids = compactExact(source, catalog).get(query) || []
      else {
        for (let i = 0; i < source.texts.length; i += 1) {
          if ((i & 4095) === 0) { await new Promise((resolve) => setImmediate(resolve)); checkpoint(store, snapshot, signal) }
          if (normalize(source.texts[i]).includes(query)) ids.push(catalog.ids[i])
        }
      }
    } else if (request.match_mode === 'exact') ids = source.exact.get(query) || []
    else {
      for (let i = 0; i < source.search.length; i += 1) {
        if ((i & 2047) === 0) { await new Promise((resolve) => setImmediate(resolve)); checkpoint(store, snapshot, signal) }
        const [id, text] = source.search[i]
        if (text.includes(query)) ids.push(id)
      }
    }
  } else if (request.text_ids) ids = request.text_ids.filter((id) => catalog.hasId(id))
  else {
    const found = request.document_uid ? await store.getDocumentByUid(request.document_uid)
      : await store.getDocumentByTitle(request.title)
    checkpoint(store, snapshot, signal)
    if (!found) throw fault('DOCUMENT_NOT_FOUND', '找不到指定资料，请使用检索结果中的完整定位')
    if (found.packId !== packId) throw fault('INVALID_REQUEST', `该资料不是${GAME_LABELS[game]}官方原文`)
    documentId = found.record.document.document_id
    if (request.line && request.line > found.record.lines.length) throw fault('LINE_RANGE_INVALID', '中文定位行号超出文档范围')
    ids = catalog.idsForDocument(documentId).filter((id) => {
      const text = dictionaryValue(source, catalog, id) || ''
      // An absent source translation still has a valid identity. Omit only
      // image/markup-only blocks, retaining explicit missing_localization.
      return (!text.trim() || normalize(text)) && catalog.entry(id).references.some((ref) => ref.document_id === documentId
        && (!request.line || (ref.line_start <= request.line && ref.line_end >= request.line)))
    })
    const sourceOrder = (entry) => {
      const ref = entry.references.find((item) => item.document_id === documentId
        && (!request.line || (item.line_start <= request.line && item.line_end >= request.line)))
      const fieldOrder = ['text', 'title', 'name', 'actor', 'hint'].indexOf(ref.field)
      if (ref.alignment !== 'document') return [ref.line_start, fieldOrder, '']
      // Archive Markdown does not have exact line alignment. Preserve the order
      // of the original rich-content/radio blocks rather than sorting int64 IDs.
      return [ref.source_order ?? 0, 0, '']
    }
    ids.sort((left, right) => {
      const a = sourceOrder(catalog.entry(left)), b = sourceOrder(catalog.entry(right))
      return a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2], 'en', { numeric: true })
    })
  }
  // 按名称查询时同一译名常对应上千个文本 ID（每段对话的说话人字段各一份）；原文与所有
  // 请求语言完全一致的条目合并为一组，出处汇总到代表条目，避免逐页翻同一个译名。
  const groupMembers = new Map()
  if (request.query && ids.length > 1) {
    const bySignature = new Map()
    for (const id of ids) {
      const signature = JSON.stringify(requestedLanguages.map((lang) => {
        const value = dictionaryValue(dictionaries.get(lang), catalog, id)
        return value === undefined ? null : value
      }))
      const representative = bySignature.get(signature)
      if (representative === undefined) { bySignature.set(signature, id); groupMembers.set(id, [id]) }
      else groupMembers.get(representative).push(id)
    }
    ids = [...groupMembers.keys()]
  }
  // Preserve source/catalog order for document reads and deterministic query pages.
  let position = after?.position ?? 0, offset = after?.text_offset ?? 0
  if (position > ids.length || (position === ids.length && offset)) throw fault('INVALID_REQUEST', '续页位置超出查询结果')
  const matches = []
  let budget = request.max_chars
  while (position < ids.length && matches.length < request.max_matches && budget >= 100) {
    checkpoint(store, snapshot, signal)
    const id = ids[position], entry = catalog.entry(id)
    const width = Math.floor(budget / (request.languages.length + 1))
    const sourceValue = chunk(dictionaryValue(source, catalog, id), offset, width, true)
    const translations = Object.fromEntries(request.languages.map((lang) => [lang,
      chunk(dictionaryValue(dictionaries.get(lang), catalog, id), offset, width, Boolean(dictionaries.get(lang)))]))
    const values = [sourceValue, ...Object.values(translations)]
    const maximumLength = Math.max(...requestedLanguages.map((lang) => [...(dictionaryValue(dictionaries.get(lang), catalog, id) || '')].length))
    if (offset && offset >= maximumLength) throw fault('INVALID_REQUEST', '记录续页偏移超出正文')
    const members = groupMembers.get(id) || [id]
    const refs = members.flatMap((member) => catalog.entry(member).references)
      .filter((ref) => !documentId || ref.document_id === documentId)
    matches.push({ source: { language: request.source_language, ...sourceValue }, translations,
      ...(members.length > 1 ? { merged_text_count: members.length } : {}),
      references: refs.slice(0, 8).map((ref) => publicReference(store, ref)), reference_count: refs.length,
      ...(request.include_ids ? { text_id: id, source_fields: entry.sources.slice(0, 8),
        source_field_count: entry.sources.length } : {}) })
    budget -= values.reduce((sum, value) => sum + [...(value.text || '')].length, 0)
    if (values.some((value) => value.truncated)) { offset += width; break }
    position += 1; offset = 0
  }
  checkpoint(store, snapshot, signal)
  const hasMore = position < ids.length
  return { ...base, status: ids.length ? 'ok' : documentId ? 'unmapped_source' : 'not_found',
    matches, total_matches: ids.length,
    ...(request.text_ids ? { missing_text_ids: request.text_ids.filter((id) => !catalog.hasId(id)) } : {}),
    note: game === 'arknights'
      ? '返回明日方舟官方剧情脚本的本地化原文；引用请注明语言。中英日韩繁按相同剧情脚本的清洗后行序对齐，中文行号仅为定位锚点；未可靠对齐的文档不会猜测译文。'
      : '返回官方本地化原文；引用请注明语言。中文行号仅用于定位，record/document 对齐不表示跨语言逐行对应。',
    page: { has_more: hasMore, continuation: hasMore ? { ...compactIdentity(identity),
      after: { data_version: shortDataVersion(snapshot.dataVersion),
        request_hash: requestHash.slice(0, 12), position, text_offset: offset } } : null } }
}

/** Split an Arknights serialized script line without leaking a speaker prefix into the body. */
function splitArknightsLocalizedLine(sourceLine, value) {
  const speaker = String(sourceLine?.speaker_raw || '').trim()
  if (!speaker) return { speaker_raw: String(sourceLine?.speaker_raw || ''), text: value }
  const escaped = speaker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const hasPrefix = new RegExp(`^\\s*${escaped}\\s*[：:]\\s*`, 'u').test(String(sourceLine?.text || ''))
  if (!hasPrefix) return { speaker_raw: String(sourceLine?.speaker_raw || ''), text: value }
  const match = /^\s*([^:：\n]{1,80})\s*[：:]\s*([\s\S]*)$/u.exec(value)
  if (match && match[2].trim()) {
    return { speaker_raw: match[1].trim(), text: match[2].trimStart() }
  }
  return { speaker_raw: String(sourceLine?.speaker_raw || ''), text: value }
}

/**
 * Overlay one installed official localization onto a successful read result.
 * The source line numbers remain the Chinese anchors; only the visible body and
 * speaker text are replaced, so pagination and citations stay stable.
 */
export async function applyReadLocalization(store, result,
  { language: requestedLanguage = null, signal } = {}) {
  if (!result || result.status !== 'ok' || !result.document) return result
  const game = documentGame(result.document)
  if (!Object.hasOwn(PACKS, game)) return result
  await store.ready()
  const snapshot = corpusVersionSnapshot(store)
  checkpoint(store, snapshot, signal)
  const { packId, meta } = await localizationMetaFor(store, game)
  const info = {
    game, available: Boolean(meta),
    source_language: meta?.source_language ?? 'CN',
    languages: meta ? Object.keys(meta.languages) : [],
    ...(meta?.game_version ? { game_version: meta.game_version } : {}),
  }
  result.localization = info
  if (!meta || result.document?.document_kind !== 'story'
      || requestedLanguage == null || requestedLanguage === '') return result
  let requested
  try { requested = language(requestedLanguage) } catch {
    info.message = '不支持的语言'
    return result
  }
  if (requested === meta.source_language) { info.language = requested; return result }
  if (!meta.languages[requested] || result.content?.format !== 'lines'
      || !Array.isArray(result.content.lines)) {
    info.message = '当前资料未安装该语言。'
    return result
  }
  info.language = requested
  const state = stateFor(store)
  const catalog = await catalogFor(store, state, meta, snapshot, game, packId)
  checkpoint(store, snapshot, signal)
  const dictionary = await dictionaryFor(store, state, meta, catalog, requested, snapshot, game, packId)
  checkpoint(store, snapshot, signal)
  if (!dictionary) { info.message = '当前资料未安装该语言。'; return result }
  const documentId = String(result.document.document_id || '')
  const found = documentId ? await store.getDocument(documentId) : null
  const sourceLines = found?.record?.lines ?? found?.lines ?? []
  let translated = 0, missing = 0, missingSpeakers = 0
  const localizedLines = []
  for (const line of result.content.lines) {
    const next = { ...line }
    const source = sourceLines[Number(line.line_number) - 1]
    if (source) {
      if (game === 'arknights') {
        const id = arknightsStoryTextId(documentId, line.line_number)
        if (catalog.hasId(id)) {
          const value = dictionaryValue(dictionary, catalog, id)
          if (typeof value === 'string' && value.trim()) {
            const split = splitArknightsLocalizedLine(source, value)
            next.speaker_raw = split.speaker_raw
            next.text = split.text
            translated += 1
          } else missing += 1
        } else if (String(source.text || '').trim()) {
          missing += 1
        }
      } else {
        const textId = source.localization?.text?.text_id
        if (typeof textId === 'string') {
          if (catalog.hasId(textId)) {
            const value = dictionaryValue(dictionary, catalog, textId)
            if (typeof value === 'string' && value.trim()) {
              next.text = value
              translated += 1
            } else missing += 1
          } else if (String(source.text || '').trim()) {
            missing += 1
          }
        }
        const actorId = source.localization?.actor?.text_id
        if (typeof actorId === 'string' && catalog.hasId(actorId)) {
          const value = dictionaryValue(dictionary, catalog, actorId)
          if (typeof value === 'string' && value.trim()) next.speaker_raw = value
          else if (next.speaker_raw) missingSpeakers += 1
        }
      }
    }
    localizedLines.push(next)
  }
  result.content.lines = localizedLines
  info.document_mapped = translated > 0
  info.translated_lines = translated
  info.missing_lines = missing
  if (missingSpeakers) info.missing_speakers = missingSpeakers
  checkpoint(store, snapshot, signal)
  return result
}

/** 续页调用只保留用户实际给出的参数，默认值不重复回显。 */
function compactIdentity(identity) {
  const defaults = { source_language: 'CN', match_mode: 'exact', include_ids: false, max_matches: 5, max_chars: 16000 }
  return Object.fromEntries(Object.entries(identity).filter(([key, value]) =>
    value !== undefined && value !== null && defaults[key] !== value))
}

function renderValue(value) {
  if (!value) return '（无）'
  if (value.status === 'unavailable') return '（未安装该语言）'
  if (value.status === 'missing_localization') return '（该语言无对应译文或未建立可靠对齐）'
  const range = value.truncated || value.character_start
    ? ` 〔第 ${value.character_start + 1}–${value.character_end} 字 / 共 ${value.total_characters} 字〕` : ''
  return `${value.text}${range}`
}

/** 文本投影：与其他检索工具一致，按条目分块展示原文、译文与出处，不直接回显 JSON。 */
export function renderI18n(_args, value) {
  if (!value || typeof value !== 'object') return [{ type: 'text', text: '[corpus_i18n:error] 无法投影本地化结果' }]
  const gameLabel = GAME_LABELS[value.game] || '官方'
  const lines = [`# ${gameLabel}官方本地化（${value.game_version || '版本未知'}）：${value.source_language} → ${(value.languages || []).join('/')}`]
  if (value.status !== 'ok') {
    lines.push(value.message || (value.status === 'not_found'
      ? '未找到匹配原文。默认 exact 精确匹配整条文本；片段请设 match_mode="literal"。明日方舟第一版只覆盖官方剧情。'
      : value.status === 'unmapped_source' ? '该定位没有可对齐的本地化文本。' : `状态：${value.status}`))
  }
  if (value.total_matches) {
    const raw = value.matches.reduce((sum, match) => sum + (match.merged_text_count || 1), 0)
    lines.push(`共 ${value.total_matches} 组不同原文/译文${raw > value.matches.length ? `；本页 ${value.matches.length} 组合并自 ${raw} 条同文文本` : ''}。`)
  }
  value.matches.forEach((match, index) => {
    lines.push('', `${index + 1}. ${match.source.language}：${renderValue(match.source)}`)
    for (const [lang, translation] of Object.entries(match.translations || {})) lines.push(`   ${lang}：${renderValue(translation)}`)
    const refs = (match.references || []).slice(0, 3).map((ref) => ref.citation)
    if (refs.length) lines.push(`   出处${match.reference_count > refs.length ? `（共 ${match.reference_count} 处，示例）` : ''}：${refs.join('；')}`)
    if (match.text_id) lines.push(`   text_id=${match.text_id}`)
  })
  if (value.missing_text_ids?.length) lines.push(`未找到的 text_ids：${value.missing_text_ids.join('、')}`)
  if (value.note) lines.push('', value.note)
  if (value.page?.has_more && value.page.continuation) lines.push(`续页：corpus_i18n(${JSON.stringify(value.page.continuation)})`)
  return [{ type: 'text', text: lines.join('\n') }]
}
