import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { computeLinesIntegrity } from '../../src/store.js'

const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
    : JSON.stringify(v)
const hash = (v) => createHash('sha256').update(v).digest('hex')
export const AK_DOC = 'story:obt/main/level_main_00-01_beg'
export const AK_FEATURE = 'arknights-story-i18n'
export const AK_LINES = [
  '阿米娅: 博士，早上好。',
  '切尔诺伯格陷入混乱。',
  '杜宾: 可恶……',
]
export const AK_ID = (line) => 'ak1:' + hash(`${AK_DOC}\0${line}`).slice(0, 24)

export function arknightsLocalizationFixture({ releaseId = 'test-ak-i18n', legacy = false, optional = false } = {}) {
  const packId = 'official_game'
  const featureId = AK_FEATURE
  const buffers = new Map(), optionalBuffers = new Map()
  const asset = (path, rows, { remote = false } = {}) => {
    const plain = Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    const bytes = gzipSync(plain)
    if (remote) optionalBuffers.set(`optional/${featureId}/${path}`, bytes)
    else buffers.set(`${packId}/${path}`, bytes)
    return { path, sha256: hash(bytes), compressed_size: bytes.length, uncompressed_size: plain.length }
  }
  const lines = AK_LINES.map((text, index) => ({
    line_number: index + 1, line_type: index === 1 ? 'narration' : 'dialogue',
    speaker_raw: index === 1 ? '' : (index === 0 ? '阿米娅' : '杜宾'), text,
  }))
  const document = {
    document_id: AK_DOC, display_title: '0-1 坍塌 · 行动前', document_category: 'main',
    document_kind: 'story', document_type: 'story', source_story_id: 'obt/main/level_main_00-01_beg',
    source_path: 'zh_CN/gamedata/story/obt/main/level_main_00-01_beg.txt',
    path: 'stories/obt/main/level_main_00-01_beg.txt', line_count: lines.length,
    source_ref_prefix: 'official_game:story:obt/main/level_main_00-01_beg',
  }
  const records = [{
    document, lines, speakers: ['杜宾', '阿米娅'],
    search_index_id: 1, local_integrity: { algorithm: 'sha256:joined-lines-v1', sha256: computeLinesIntegrity(lines) },
  }]
  const shard = { ...asset('shards/00000.jsonl.gz', records), document_count: 1 }
  const ids = AK_LINES.map((_, index) => AK_ID(index + 1))
  const catalogRows = ids.map((id, index) => ({
    text_id: id,
    sources: [{ table: 'story_script', source_story_id: 'obt/main/level_main_00-01_beg', line: index + 1 }],
    references: [{ document_id: AK_DOC, line_start: index + 1, line_end: index + 1, field: 'text', alignment: 'text' }],
  }))
  const localization = legacy ? null : {
    algorithm: 'prts-official-localization-v1', schema_version: 1, game: 'arknights',
    source_language: 'CN', game_version: 'test-ak-20261220', text_count: ids.length,
    catalog: asset('localization/catalog.jsonl.gz', catalogRows, { remote: optional }), languages: {
      CN: asset('localization/CN.jsonl.gz', ids.map((id, i) => [id, AK_LINES[i]]), { remote: optional }),
      EN: asset('localization/EN.jsonl.gz', [
        [ids[0], 'Amiya: Good morning, Doctor.'], [ids[1], 'Chernobog is in chaos.'],
        [ids[2], 'Dobermann: How could this be...'],
      ], { remote: optional }),
      JP: asset('localization/JP.jsonl.gz', [
        [ids[0], 'アーミヤ: おはよう、ドクター。'], [ids[1], ''], [ids[2], 'ドーベルマン: くっ……'],
      ], { remote: optional }),
    },
  }
  const packAssets = [shard, ...(!optional && localization ? [localization.catalog, ...Object.values(localization.languages)] : [])]
  const totals = { compressed_size: packAssets.reduce((n, a) => n + a.compressed_size, 0),
    uncompressed_size: packAssets.reduce((n, a) => n + a.uncompressed_size, 0), document_count: 1, line_count: lines.length }
  const pack = { algorithm: 'prts-browser-corpus-pack-v1', schema_version: 1,
    compiler_version: 'prts-browser-corpus-compiler-test-v1', data_version: hash(JSON.stringify(packAssets)),
    source_version: 'test-ak-source', authority: 'official', ...totals,
    shards: [shard], search_index: { shards: [] }, ...(!optional && localization ? { localization } : {}) }
  const projection = { pack_id: packId, data_version: pack.data_version, authority: pack.authority,
    shards: [{ path: shard.path, sha256: shard.sha256 }], search_index_shards: [],
    ...(!optional && localization ? { localization } : {}) }
  const compiler = 'prts-browser-corpus-compiler-test-v1', snapshot = 'test-ak-i18n'
  const version = hash(canonical({ compiler_version: compiler, source_snapshot: snapshot, packs: [projection] }))
  const summary = { pack_id: packId, manifest_path: `${packId}/pack-manifest.json`, authority: pack.authority,
    data_version: pack.data_version, ...totals, shard_count: packAssets.length }
  const release = { algorithm: 'prts-browser-corpus-release-v1', schema_version: 1, release_id: releaseId,
    data_version: version, corpus_version: version, content_tree_sha256: version,
    source_update_id: `local-snapshot:${snapshot}`, compiler_version: compiler, minimum_agent_version: '0.2.0',
    required_packs: [packId], packs: [summary], ...totals }
  buffers.set(`${packId}/pack-manifest.json`, Buffer.from(JSON.stringify(pack)))
  buffers.set('release-manifest.json', Buffer.from(JSON.stringify(release)))
  if (optional && localization) {
    const assets = [localization.catalog, ...Object.values(localization.languages)]
    optionalBuffers.set(`optional/${featureId}/optional-manifest.json`, Buffer.from(JSON.stringify({
      schema_version: 1, feature_id: featureId, game: 'arknights', pack_id: packId,
      label: '明日方舟官方剧情多语言', description: '官方剧情的中、英、日、韩、繁对照（独立附件）',
      release_id: releaseId, data_version: version, text_count: localization.text_count,
      compressed_size: assets.reduce((n, a) => n + a.compressed_size, 0),
      uncompressed_size: assets.reduce((n, a) => n + a.uncompressed_size, 0),
      localization,
    })))
  }
  const write = async (releasesDir) => {
    for (const [path, bytes] of buffers) {
      const target = join(releasesDir, releaseId, path)
      await mkdir(join(target, '..'), { recursive: true }); await writeFile(target, bytes)
    }
    await writeFile(join(releasesDir, 'current.json'), JSON.stringify({ release_id: releaseId, data_version: version }))
  }
  const fetchImpl = async (url) => {
    const base = 'https://prts.chat/api/agent/data/releases/'
    const path = String(url).slice(base.length)
    if (path === 'current') return Response.json({ code: 200, data: { ...release, mirrors: [] } })
    const relative = path.slice(releaseId.length + 1)
    const bytes = optionalBuffers.get(relative) ?? buffers.get(relative)
    return new Response(bytes ? new Uint8Array(bytes) : 'not found', { status: bytes ? 200 : 404 })
  }
  return { write, buffers, optionalBuffers, release, pack, fetchImpl, version, document, ids, localization }
}
