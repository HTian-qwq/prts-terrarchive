/** One archive-read worker (see api-workers.js): its own CorpusStore behind the UI API's read routes. */
import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CorpusStore } from './store.js'
import { buildApi } from './ui.js'

const { releasesDir, cursorSecretPath, settings: initial } = workerData
let settings = { enabledGames: ['arknights', 'endfield'], cacheShards: 64, ...initial }
const store = new CorpusStore({ releasesDir, cacheShards: settings.cacheShards, cursorSecretPath })
// The subset of the plugin's shared state the read routes use.
const shared = {
  releasesDir,
  store,
  investigations: null,
  download: { active: false },
  effective: () => settings,
  subscribe: () => () => {},
  notifyRuntime: () => {},
}
const api = buildApi(shared, { logger: { warn: (message) => console.warn(message), info: () => {} } })
const controllers = new Map()

// Follow release switches: reload when current.json changes.
let pointer = null
const watchPointer = async () => {
  try {
    const next = await readFile(join(releasesDir, 'current.json'), 'utf8')
    if (pointer !== null && next !== pointer) store.reset()
    pointer = next
  } catch { /* no release yet */ }
}
await watchPointer()
setInterval(watchPointer, 3000).unref()

parentPort.on('message', async (message) => {
  if (message.settings) { settings = { ...settings, ...message.settings }; store.cacheShards = settings.cacheShards; return }
  if (message.abort) { controllers.get(message.abort)?.abort(); return }
  const controller = new AbortController()
  controllers.set(message.id, controller)
  try {
    const result = await api.call(message.method, message.pathname, message.body, { signal: controller.signal })
    parentPort.postMessage({ id: message.id, result })
  } catch (error) {
    parentPort.postMessage({ id: message.id, error: { message: String(error?.message ?? error), code: error?.code } })
  } finally {
    controllers.delete(message.id)
  }
})
