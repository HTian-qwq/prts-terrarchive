import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CorpusStore, documentUid } from '../src/store.js'
import { applyReadLocalization, executeI18n, normalizeI18nRequest } from '../src/i18n.js'
import { executeRead } from '../src/read.js'
import { ensureCorpusRelease, ensureOptionalLocalization,
  readInstalledOptionalLocalization, validateLocalRelease } from '../src/installer.js'
import { arknightsLocalizationFixture, AK_DOC, AK_ID, AK_LINES } from './fixtures/arknights-localization.js'

async function fixture(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'prts-ak-i18n-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const releasesDir = join(root, 'releases'), data = arknightsLocalizationFixture(options)
  await data.write(releasesDir)
  const store = new CorpusStore({ releasesDir })
  await store.ready()
  return { ...data, releasesDir, store }
}

test('方舟单游戏会话可省略 game，中文台词可查 EN 和 JP', async (t) => {
  const { store } = await fixture(t)
  const result = await executeI18n(store, { query: AK_LINES[0], languages: ['en', 'ja'] }, { enabledGames: ['arknights'] })
  assert.equal(result.game, 'arknights')
  assert.equal(result.status, 'ok')
  assert.equal(result.matches.length, 1)
  assert.equal(result.matches[0].translations.EN.text, 'Amiya: Good morning, Doctor.')
  assert.equal(result.matches[0].translations.JP.text, 'アーミヤ: おはよう、ドクター。')
  assert.equal(result.matches[0].references[0].document_uid, documentUid(AK_DOC))
})

test('方舟按标题和行号定位，缺失译文与未安装语言分别返回', async (t) => {
  const { store } = await fixture(t)
  const located = await executeI18n(store, {
    game: 'arknights', title: '0-1 坍塌 · 行动前', line: 2, languages: ['EN', 'JP', 'KR'],
  }, { enabledGames: ['arknights'] })
  assert.equal(located.status, 'ok')
  assert.equal(located.matches[0].translations.EN.text, 'Chernobog is in chaos.')
  assert.equal(located.matches[0].translations.JP.status, 'missing_localization')
  assert.equal(located.matches[0].translations.KR.status, 'unavailable')
  assert.equal(located.matches[0].references[0].line_start, 2)
})

test('方舟外语片段可反查，并能显式返回稳定文本 ID', async (t) => {
  const { store } = await fixture(t)
  const found = await executeI18n(store, {
    game: 'arknights', query: 'How could this', source_language: 'en', match_mode: 'literal',
    languages: ['CN'], include_ids: true,
  }, { enabledGames: ['arknights'] })
  assert.equal(found.status, 'ok')
  assert.equal(found.matches.length, 1)
  assert.equal(found.matches[0].text_id, AK_ID(3))
  assert.equal(found.matches[0].translations.CN.text, '杜宾: 可恶……')
  assert.throws(() => normalizeI18nRequest({ game: 'arknights', text_ids: ['not-an-id'], languages: ['EN'] }), /方舟/)
})

test('范围限制对显式游戏生效，方舟附件可经真实安装器校验', async (t) => {
  const data = await fixture(t)
  await assert.rejects(executeI18n(data.store, { game: 'arknights', query: AK_LINES[0], languages: ['EN'] },
    { enabledGames: ['endfield'] }), /未启用/)
  const root = await mkdtemp(join(tmpdir(), 'prts-ak-i18n-install-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await ensureCorpusRelease({ releasesDir: root, order: ['site'], fetchImpl: data.fetchImpl })
  const store = new CorpusStore({ releasesDir: root })
  const result = await executeI18n(store, { title: '0-1 坍塌 · 行动前', line: 3, languages: ['EN'] }, { enabledGames: ['arknights'] })
  assert.equal(result.status, 'ok')
  assert.equal(result.matches[0].translations.EN.text, 'Dobermann: How could this be...')
  assert.equal(AK_ID(3).startsWith('ak1:'), true)
})

test('老版本方舟包没有附件时仍可阅读，查询返回 unavailable', async (t) => {
  const { store } = await fixture(t, { legacy: true })
  const result = await executeI18n(store, { game: 'arknights', query: AK_LINES[0], languages: ['EN'] }, { enabledGames: ['arknights'] })
  assert.equal(result.status, 'unavailable')
  assert.ok(await store.getDocument(AK_DOC))
})

test('方舟剧情多语言作为可选附件安装后才可用，重复请求不会重下', async (t) => {
  const data = await fixture(t, { optional: true })
  const before = await executeI18n(data.store, { game: 'arknights', query: AK_LINES[0], languages: ['EN'] },
    { enabledGames: ['arknights'] })
  assert.equal(before.status, 'unavailable')
  const first = await ensureOptionalLocalization({ releasesDir: data.releasesDir,
    siteBaseUrl: 'https://prts.chat', fetchImpl: data.fetchImpl })
  assert.equal(first.status, 'downloaded')
  assert.ok(await readInstalledOptionalLocalization(data.releasesDir))
  const result = await executeI18n(data.store, { title: '0-1 坍塌 · 行动前', line: 3, languages: ['EN'] },
    { enabledGames: ['arknights'] })
  assert.equal(result.status, 'ok')
  assert.equal(result.matches[0].translations.EN.text, 'Dobermann: How could this be...')
  const again = await ensureOptionalLocalization({ releasesDir: data.releasesDir,
    siteBaseUrl: 'https://prts.chat', fetchImpl: data.fetchImpl })
  assert.equal(again.status, 'present')
  assert.equal(again.files, 0)
  const opened = await executeRead(data.store, {
    intent_id: 'ak-optional-reader', locator: { document_id: AK_DOC },
    selection: { mode: 'document' }, limits: { max_lines: 20, max_chars: 20000 },
  }, {})
  const reader = await applyReadLocalization(data.store, opened, { language: 'EN' })
  assert.equal(reader.localization.available, true)
  assert.equal(reader.content.lines[0].text, 'Good morning, Doctor.')
  await validateLocalRelease(data.releasesDir, data.release.release_id, { verifyHashes: true })
})

test('方舟阅读器按语言显示整行译文并把说话人从行内前缀拆出', async (t) => {
  const { store } = await fixture(t)
  const opened = await executeRead(store, {
    intent_id: 'ak-reader', locator: { document_id: AK_DOC },
    selection: { mode: 'document' }, limits: { max_lines: 20, max_chars: 20000 },
  }, {})
  const english = await applyReadLocalization(store, structuredClone(opened), { language: 'EN' })
  assert.equal(english.localization.language, 'EN')
  assert.equal(english.localization.document_mapped, true)
  assert.equal(english.content.lines[0].speaker_raw, 'Amiya')
  assert.equal(english.content.lines[0].text, 'Good morning, Doctor.')
  assert.equal(english.content.lines[1].text, 'Chernobog is in chaos.')
  assert.equal(english.content.lines[2].speaker_raw, 'Dobermann')
  assert.equal(english.content.lines[2].text, 'How could this be...')
  const japanese = await applyReadLocalization(store, structuredClone(opened), { language: 'JP' })
  assert.equal(japanese.content.lines[1].text, AK_LINES[1])
  assert.equal(japanese.localization.missing_lines, 1)
})

test('服务端 release 的 optional 目录附件无需再复制进官方包目录即可查询', async (t) => {
  const data = await fixture(t, { optional: true })
  for (const [relative, bytes] of data.optionalBuffers) {
    const target = join(data.releasesDir, data.release.release_id, relative)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
  }
  const result = await executeI18n(data.store, {
    game: 'arknights', query: AK_LINES[0], languages: ['EN'],
  }, { enabledGames: ['arknights'] })
  assert.equal(result.status, 'ok')
  assert.equal(result.matches[0].translations.EN.text, 'Amiya: Good morning, Doctor.')
  const reader = await applyReadLocalization(data.store, await executeRead(data.store, {
    intent_id: 'ak-optional-bundle', locator: { document_id: AK_DOC },
    selection: { mode: 'document' }, limits: { max_lines: 20, max_chars: 20000 },
  }, {}), { language: 'EN' })
  assert.equal(reader.localization.available, true)
  assert.equal(reader.content.lines[0].text, 'Good morning, Doctor.')
})
