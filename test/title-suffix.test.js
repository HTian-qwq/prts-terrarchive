import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CorpusStore } from '../src/store.js'

test('a title without its activity prefix completes only at a separator boundary', () => {
  const store = Object.create(CorpusStore.prototype)
  store.documents = new Map()
  store.naturalTitleIndex = new Map([
    ['星星不愿入睡 · DS-6 · 旧回忆 · 行动后', ['a']],
    ['星星不愿入睡 · DS-6 · 旧回忆 · 行动前', ['b']],
    ['局部坏死 · 6-15 · 不错的回忆 · 行动后', ['c']],
    ['苦难摇篮 · 7-2 · 别离之夜 · 行动前', ['d']],
  ])
  assert.deepEqual(store.suffixTitleMatches('旧回忆 · 行动后'), ['星星不愿入睡 · DS-6 · 旧回忆 · 行动后'])
  assert.deepEqual(store.suffixTitleMatches('旧回忆·行动后'), ['星星不愿入睡 · DS-6 · 旧回忆 · 行动后'], 'separator spacing does not matter')
  assert.deepEqual(store.suffixTitleMatches('回忆 · 行动后'), [], '“回忆” is not a whole segment of either title')
  assert.equal(store.suffixTitleMatches('行动前').length, 2, 'a suffix shared by several titles is not a completion')
})
