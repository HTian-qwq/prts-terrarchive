/**
 * 新内容形态的回归集（node --test，使用本地当前真实资料包）。
 *
 * 覆盖三处容易“数据有了但用不上”的地方：
 * 1. 剧本里的玩家选项被改写成【选项】行；
 * 2. 活动档案单独作为 activity_archive 资源类型；
 * 3. 零命中时给出最接近的既有实体写法。
 *
 * 运行：npm test（或 node --test test/content-coverage.test.js）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { CorpusStore } from '../src/store.js'
import { executeSearch, warmNearMissIndex } from '../src/search.js'
import { prepareEntityRecognition } from '../src/entity-recognizer.js'
import { projectSearch } from '../src/search-projection.js'

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const releasesDir = resolve(packageDir, 'data', 'releases')
const corpusTest = existsSync(resolve(releasesDir, 'current.json')) ? test : test.skip

let storePromise
function readyStore() {
  // 真实资料只初始化一次；算法边界由 search-resolution.test.js 的固定数据覆盖。
  storePromise ||= (async () => {
    const store = new CorpusStore({ releasesDir })
    await store.ready()
    return store
  })()
  return storePromise
}

function assertSearchSuccess(value) {
  assert.equal(value.error, undefined, JSON.stringify(value.error))
  assert.ok(Array.isArray(value.documents), '成功的底层搜索必须返回 documents')
}

corpusTest('玩家选项：剧本里的【选项】行可以直接按字面检索', async () => {
  const store = await readyStore()
  const value = await executeSearch(store, { query: '【选项】', games: ['arknights'] })
  assert.ok(value.documents?.length > 0, '资料包里应当存在玩家选项行')
  const excerpt = value.documents
    .flatMap((document) => document.matches || [])
    .flatMap((match) => match.excerpt || [])
    .map((line) => line.text || '')
  assert.ok(excerpt.some((text) => text.includes('【选项】')),
    '命中行必须原样保留【选项】标记，方便 agent 直接引用分支')
  const rendered = projectSearch(value, { args: { query: '【选项】' } })
  assert.match(rendered, /篇资料/u, '零命中之外的正常结果仍需给出命中篇数')
})

corpusTest('活动档案：activity_archive 是独立的资源类型', async () => {
  const store = await readyStore()
  const value = await executeSearch(store, {
    games: ['arknights'], resource_types: ['activity_archive'],
  })
  assert.ok(value.documents?.length > 0, '资料包里应当存在活动档案正文')
  for (const document of value.documents) {
    assert.equal(document.resource_type, 'activity_archive',
      '指定 activity_archive 后结果不能混入剧情正文')
  }
})

corpusTest('零命中提示：最接近的实体写法会随结果返回', async () => {
  const store = await readyStore()
  const index = await warmNearMissIndex(store)
  assert.ok(index?.size > 0, '别名索引应当完成预热')

  // regex 的不存在原串保持零命中，实体建议仍可用；避免与自动重搜预期冲突。
  const args = { query: '^玛利图斯X$', match_mode: 'regex', games: ['arknights'],
    resource_types: ['character_voice'], character_names: ['芙蓉'] }
  const value = await executeSearch(store, args)
  assertSearchSuccess(value)
  assert.equal(value.documents.length, 0, '不存在的写法本身不应命中')
  const canonical = (value.suggestions || []).map((item) => item.canonical)
  assert.ok(canonical.includes('玛利图斯'),
    `应当提示最接近的实体写法，实际得到 ${JSON.stringify(canonical)}`)

  const rendered = projectSearch(value, { args })
  assert.match(rendered, /没有精确匹配；最接近的是「玛利图斯」/u)
  assert.match(rendered, /entity_names: \["玛利图斯"\]/u, '提示必须给出可直接复制的调用写法')
})

corpusTest('活动检索：按展示名收窄能取到当期剧情，实体过滤不替代活动名', async () => {
  const store = await readyStore()
  const activity = '时间啊，向前！'
  const narrowed = await executeSearch(store, {
    activity_names: [activity], games: ['arknights'],
  })
  assert.ok(narrowed.documents?.length > 0, '按活动展示名应当能取到当期剧情')
  for (const document of narrowed.documents) {
    assert.equal(document.activity_name, activity, '收窄后不能混入其他活动')
  }
  // entity_names 只匹配正文中出现的实体，不解析活动展示名；写错字段时应当零命中。
  const wrongField = await executeSearch(store, {
    entity_names: [activity], games: ['arknights'],
  })
  assertSearchSuccess(wrongField)
  assert.equal(wrongField.documents.length, 0, 'entity_names 不应被当作活动名使用')
  const hints = projectSearch(wrongField, { args: { entity_names: [activity] } })
  assert.match(hints, /没有精确匹配|没有发现命中文档|没有找到/u,
    '用错字段时仍要给出可读的零命中说明')
})

corpusTest('工具层别名识别：query 里带尾巴也能检索到实体', async () => {
  const store = await readyStore()
  await prepareEntityRecognition(store)
  const value = await executeSearch(store, {
    query: '玛利图斯X是谁', games: ['arknights'],
  })
  assertSearchSuccess(value)
  assert.ok(value.documents.length > 0, '识别到实体后应当重试并命中')
  assert.equal(value.entity_resolution?.query?.canonical, '玛利图斯')
  const rendered = projectSearch(value, { args: { query: '玛利图斯X是谁' } })
  assert.match(rendered, /已用识别到的实体「玛利图斯」重新检索/u, '结果要说明是按哪个实体重试的')
})

corpusTest('工具层别名识别：过滤字段里的写法会被收敛', async () => {
  const store = await readyStore()
  await prepareEntityRecognition(store)
  const value = await executeSearch(store, {
    entity_names: ['玛利图斯X'], games: ['arknights'],
  })
  assertSearchSuccess(value)
  assert.equal(value.entity_resolution?.entity_names?.[0]?.canonical, '玛利图斯')
  const canonical = await executeSearch(store, {
    entity_names: ['玛利图斯'], games: ['arknights'],
  })
  assertSearchSuccess(canonical)
  assert.equal(value.documents.length, canonical.documents.length,
    '收敛后的结果必须与直接写规范名一致')
})

corpusTest('工具层别名识别：AC 也认不出的写法保持零命中', async () => {
  const store = await readyStore()
  await prepareEntityRecognition(store)
  const value = await executeSearch(store, { query: '玛利图是谁', games: ['arknights'] })
  assertSearchSuccess(value)
  assert.equal(value.documents.length, 0)
  assert.equal(value.entity_resolution, undefined, '识别不到实体时不能伪造改写记录')
})

corpusTest('零命中提示：不会把输入自己当成建议', async () => {
  const store = await readyStore()
  await warmNearMissIndex(store)
  const args = { query: '玛利图斯', games: ['arknights'], resource_types: ['reference'] }
  const value = await executeSearch(store, args)
  assertSearchSuccess(value)
  for (const item of value.suggestions || []) {
    assert.notEqual(item.canonical, item.term, '规范名与输入相同时不应提示')
    assert.notEqual(item.alias, item.term, '别名与输入相同时不应提示')
  }
})
