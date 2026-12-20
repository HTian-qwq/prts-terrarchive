import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSharedState } from '../src/state.js'
import { buildApi } from '../src/ui.js'
import { CorpusStore } from '../src/store.js'
import { localizationFixture, DOC } from './fixtures/localization.js'

test('ui API read 可带 language 返回本地化正文与可用语言', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prts-reader-i18n-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const releasesDir = join(root, 'releases')
  await localizationFixture({ releaseId: 'test-reader-i18n' }).write(releasesDir)
  const shared = createSharedState({ configPath: join(root, 'config.json'), releasesDir, patchConfig: {} })
  await shared.loadConfig()
  const store = new CorpusStore({ releasesDir })
  shared.store = store
  await store.ready()
  const api = buildApi(shared, { logger: { info: () => {}, warn: () => {} } })
  const source = await api.call('POST', '/api/prts-corpus/read', {
    locator: { document_id: DOC }, selection: { mode: 'document' },
  })
  assert.equal(source.status, 200)
  assert.equal(source.json.ok, true)
  assert.equal(source.json.response.localization.available, true)
  assert.ok(source.json.response.localization.languages.includes('EN'))
  assert.equal(source.json.response.content.lines[0].text, '相同原文')
  const english = await api.call('POST', '/api/prts-corpus/read', {
    locator: { document_id: DOC }, selection: { mode: 'document' }, language: 'EN',
  })
  assert.equal(english.json.response.localization.language, 'EN')
  assert.equal(english.json.response.localization.translated_lines, 2)
  assert.equal(english.json.response.content.lines[0].text, 'First translation.')
  const japanese = await api.call('POST', '/api/prts-corpus/read', {
    locator: { document_id: DOC }, selection: { mode: 'document' }, language: 'JP',
  })
  assert.equal(japanese.json.response.content.lines[0].text, '相同原文')
  assert.equal(japanese.json.response.localization.missing_lines, 1)
})
