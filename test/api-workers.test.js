import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WORKER_ROUTES, createApiWorkerPool } from '../src/api-workers.js'

// A stand-in worker: answers with its thread id after `delay` ms, exits on "/crash", honours aborts.
const WORKER = `
import { parentPort, threadId } from 'node:worker_threads'
const timers = new Map()
parentPort.on('message', (m) => {
  if (m.abort) { clearTimeout(timers.get(m.abort)); parentPort.postMessage({ id: m.abort, error: { message: 'cancelled', code: 'CANCELLED' } }); return }
  if (m.pathname === '/crash') process.exit(3)
  timers.set(m.id, setTimeout(() => parentPort.postMessage({ id: m.id, result: { status: 200, json: { thread: threadId, body: m.body } } }), m.body?.delay ?? 0))
})
`

test('API worker pool spreads reads, cancels, and replaces a lost worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prts-api-workers-'))
  const file = join(dir, 'worker.mjs')
  await writeFile(file, WORKER)
  const pool = createApiWorkerPool({ count: 2, workerUrl: pathToFileURL(file), logger: { warn: () => {} } })
  try {
    assert.ok(pool.handles('POST', '/api/prts-corpus/archive/search'))
    assert.ok(!pool.handles('POST', '/api/prts-corpus/investigation/edit'), 'board writes stay on the host thread')
    assert.equal(WORKER_ROUTES.size, 4)
    // Two slow requests at once land on different workers.
    const [a, b] = await Promise.all([pool.call('POST', '/x', { delay: 80 }), pool.call('POST', '/x', { delay: 80 })])
    assert.notEqual(a.json.thread, b.json.thread)
    // Cancelling reaches the worker.
    const controller = new AbortController()
    const cancelled = pool.call('POST', '/x', { delay: 5000 }, { signal: controller.signal })
    controller.abort()
    await assert.rejects(cancelled, { code: 'CANCELLED' })
    // A worker that dies fails its request; the pool keeps answering.
    await assert.rejects(pool.call('POST', '/crash', {}), { code: 'WORKER_EXIT' })
    await new Promise(resolve => setTimeout(resolve, 100))
    const after = await Promise.all([pool.call('POST', '/x', {}), pool.call('POST', '/x', {})])
    assert.ok(after.every(result => result.status === 200))
  } finally {
    await pool.close()
    await rm(dir, { recursive: true, force: true })
  }
})
