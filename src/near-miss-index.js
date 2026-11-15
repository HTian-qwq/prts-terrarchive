/** 零命中建议的后台索引；按 Store 的资料版本、安装范围和重置代次隔离。 */
import { prepareEntityRecognition } from './entity-recognizer.js'
import { corpusCacheKey } from './store.js'

const states = new WeakMap()
const STRIP = /[\s，。！？、,.!?"'“”‘’「」『』()（）\[\]【】·—\-…~～:：;；]/gu

export function normalizeNearMissTerm(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(STRIP, '')
}

/** 返回预热任务供测试/诊断等待；请求路径可直接忽略该 Promise。 */
export function warmNearMissIndex(store) {
  const key = corpusCacheKey(store)
  let state = states.get(store)
  if (!state || state.key !== key) {
    state = { key, index: null, promise: null, warned: false }
    states.set(store, state)
  }
  if (state.index) return Promise.resolve(state.index)
  if (state.promise) return state.promise
  state.promise = (async () => {
    await prepareEntityRecognition(store)
    // prepare 可能在等待期间遇到切版；旧任务不得发布到新代次。
    if (states.get(store) !== state || corpusCacheKey(store) !== key) return null
    const index = new Map()
    for (const group of store._aliasGroups || []) {
      for (const alias of group.aliases) {
        const term = normalizeNearMissTerm(alias)
        if (term.length < 2 || index.has(term)) continue
        index.set(term, { canonical: group.canonical, alias })
      }
    }
    state.index = index
    return index
  })().catch((error) => {
    if (states.get(store) === state && corpusCacheKey(store) === key && !state.warned) {
      state.warned = true
      console.warn('[prts-terrarchive] 零命中建议索引预热失败，可在后续请求重试：', error)
    }
    return null
  }).finally(() => { state.promise = null })
  return state.promise
}

export function nearMissIndex(store) {
  const state = states.get(store)
  return state?.key === corpusCacheKey(store) ? state.index : null
}
