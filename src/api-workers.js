/**
 * Archive reads (catalog, read, search) on worker threads, for hosts that serve many readers.
 *
 * Search scans run synchronously for tens to hundreds of milliseconds. On the host's own event loop
 * they queue behind each other and stall everything else there (Agent turns, board edits); past a
 * few concurrent searches the scans' own deadlines start to expire. Each worker holds its own
 * read-only CorpusStore over the same release directory and answers the same UI API routes, so
 * concurrent reads run in parallel and the host thread stays free.
 *
 * Release switches: workers watch current.json and reload on change, as the host store does.
 */
import { Worker } from 'node:worker_threads'
import { availableParallelism } from 'node:os'

/** UI API routes a worker answers; everything else stays on the host thread. */
export const WORKER_ROUTES = Object.freeze(new Set([
  'POST /api/prts-corpus/archive/browse', 'POST /api/prts-corpus/archive/locate',
  'POST /api/prts-corpus/archive/search', 'POST /api/prts-corpus/read',
]))

export function createApiWorkerPool({ count, releasesDir, cursorSecretPath, settings, logger, workerUrl } = {}) {
  const size = Math.max(1, Math.min(Number(count) || 1, availableParallelism()))
  const url = workerUrl ?? new URL('./api-worker.js', import.meta.url)
  const slots = []
  const pending = new Map()
  let nextId = 1
  let closed = false

  const spawn = (index) => {
    const worker = new Worker(url, { workerData: { releasesDir, cursorSecretPath, settings } })
    const slot = { worker, busy: 0 }
    worker.on('message', (message) => {
      const request = pending.get(message.id)
      if (!request) return
      pending.delete(message.id)
      slot.busy -= 1
      if (message.error) request.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
      else request.resolve(message.result)
    })
    worker.on('error', (error) => logger?.warn?.(`prts-corpus: API worker ${index} failed: ${error?.stack ?? error}`))
    worker.on('exit', (code) => {
      // Requests in flight on a lost worker fail; a replacement takes its place.
      for (const [id, request] of pending) {
        if (request.slot !== slot) continue
        pending.delete(id)
        request.reject(Object.assign(new Error('资料检索进程已退出，请重试'), { code: 'WORKER_EXIT' }))
      }
      if (!closed) {
        logger?.warn?.(`prts-corpus: API worker ${index} exited (${code}); restarting`)
        slots[index] = spawn(index)
      }
    })
    worker.unref?.()
    return slot
  }
  for (let index = 0; index < size; index += 1) slots.push(spawn(index))

  return {
    size,
    handles: (method, pathname) => WORKER_ROUTES.has(`${method} ${String(pathname).split('?')[0]}`),
    /** Same contract as buildApi().call: resolves { status, json }. */
    call(method, pathname, body, { signal } = {}) {
      if (closed) return Promise.reject(new Error('资料检索已停止'))
      // The least busy worker takes the request.
      const slot = slots.reduce((best, item) => (item.busy < best.busy ? item : best))
      const id = nextId++
      return new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(Object.assign(new Error('已取消'), { code: 'CANCELLED' })); return }
        pending.set(id, { resolve, reject, slot })
        slot.busy += 1
        slot.worker.postMessage({ id, method, pathname, body })
        signal?.addEventListener('abort', () => { if (pending.has(id)) slot.worker.postMessage({ abort: id }) }, { once: true })
      })
    },
    /** New settings (enabled games, cache size) for every worker. */
    configure(next) { for (const slot of slots) slot.worker.postMessage({ settings: next }) },
    async close() {
      closed = true
      for (const request of pending.values()) request.reject(new Error('资料检索已停止'))
      pending.clear()
      await Promise.allSettled(slots.map(slot => slot.worker.terminate()))
    },
  }
}
