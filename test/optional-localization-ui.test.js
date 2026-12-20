import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSharedState } from '../src/state.js'
import { buildApi } from '../src/ui.js'
import { arknightsLocalizationFixture } from './fixtures/arknights-localization.js'

test('ui API：可选方舟多语言单独下载，状态从可选变为已安装', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prts-ak-optional-ui-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const releasesDir = join(root, 'releases')
  const data = arknightsLocalizationFixture({ optional: true, releaseId: 'test-ak-optional-ui' })
  await data.write(releasesDir)
  const shared = createSharedState({ configPath: join(root, 'config.json'), releasesDir, patchConfig: {} })
  const api = buildApi(shared, { logger: { info: () => {}, warn: () => {} }, fetchImpl: data.fetchImpl })
  const before = await api.call('GET', '/api/prts-corpus/status')
  assert.equal(before.status, 200)
  assert.equal(before.json.optional[0].id, 'arknights-story-i18n')
  assert.equal(before.json.optional[0].installed, false)
  const started = await api.call('POST', '/api/prts-corpus/download-optional',
    { featureId: 'arknights-story-i18n' })
  assert.equal(started.status, 202)
  assert.equal(started.json.started, true)
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!shared.download.active && ['done', 'present', 'error'].includes(shared.download.phase)) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(shared.download.error, null)
  assert.ok(['done', 'present'].includes(shared.download.phase))
  const after = await api.call('GET', '/api/prts-corpus/status')
  assert.equal(after.status, 200)
  assert.equal(after.json.optional[0].installed, true)
  assert.ok(after.json.optional[0].compressedSize > 0)
})
