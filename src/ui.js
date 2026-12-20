/**
 * 设置界面的 Host 半边：通过 Connection 的共享 Fetch 通道
 * 挂载资料管理与静态资源，供 Web 和 Electron 设置 tab 调用。
 *
 * 纯路由逻辑抽成 buildApi()（方法+路径+体 → {status, json}），
 * 宿主传输负责认证；/api/prts-corpus/rpc 接受 {endpoint,payload} JSON。
 *
 * 业务内部路由一览：
 *   GET  /api/prts-corpus/status    当前版本/文档数/下载进度/生效配置（脱敏）
 *   GET  /api/prts-corpus/releases  本地已装 release 清单（大小/版本/是否激活/需解压）
 *   GET  /api/prts-corpus/check-update  联网检查站点是否有更新版本（本地/远程对比）
 *   POST /api/prts-corpus/download  触发下载 { releaseId? }；省略则使用 PRTS.chat current
 *   POST /api/prts-corpus/activate  切换激活版本 { releaseId }（热重载 store）
 *   POST /api/prts-corpus/delete    删除非当前版本 { releaseId }
 *   GET  /api/prts-corpus/config    生效配置 + 用户层（脱敏）
 *   PUT  /api/prts-corpus/config    写配置补丁（立即生效，cloud 工具热重建）
 */
import { lstat, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { brotliDecompress, gunzip } from 'node:zlib'
import { ensureCorpusRelease, ensureOptionalLocalization, missingEnabledGamePacks,
  OPTIONAL_LOCALIZATION_FEATURES, readInstalledOptionalLocalization, RELEASE_ID_PATTERN,
  readCurrentReleasePointer, resolveTrustedCurrentRelease, validateLocalRelease,
  withReleaseMutationLock } from './installer.js'
import { redactConfig } from './state.js'
import { executeRead } from './read.js'
import { applyReadLocalization } from './i18n.js'
import { executeSearch } from './search.js'
import { assertCorpusVersion, corpusVersionSnapshot, documentGame } from './store.js'
import { localArchivePresentation } from './archive-presentation.js'
import { createManualCloudSearch } from './manual-search.js'
import { BrowseError, browseNode, locateDocument, groupFragments } from './browse.js'

const MAX_BODY_BYTES = 1024 * 1024
const SKIN_STYLES_ROOT = resolve(fileURLToPath(new URL('../lib/skins/', import.meta.url)))
const SKIN_STYLESHEETS = Object.freeze({
  'common.css': join(SKIN_STYLES_ROOT, 'common.css'),
  'prts-agent.css': join(SKIN_STYLES_ROOT, 'prts-agent.css'),
  'endfield-aic.css': join(SKIN_STYLES_ROOT, 'endfield-aic.css'),
  'rhine-lab.css': join(SKIN_STYLES_ROOT, 'rhine-lab.css'),
})
const RHINE_ROOT = resolve(fileURLToPath(new URL('../lib/rhine/', import.meta.url)))
const RHINE_ASSETS = Object.freeze({
  'rhine.js': 'text/javascript; charset=utf-8',
  'rhine.css': 'text/css; charset=utf-8',
  'assets/archive-cassette.glb': 'model/gltf-binary',
  'assets/archive-assembly.glb': 'model/gltf-binary',
  'fonts/MiSans-Light.woff2': 'font/woff2',
  'fonts/MiSans-Regular.woff2': 'font/woff2',
  'fonts/MiSans-Demibold.woff2': 'font/woff2',
  'fonts/MiSans-Bold.woff2': 'font/woff2',
  'fonts/MiSans-license.pdf': 'application/pdf',
  'fonts/NOTICE.txt': 'text/plain; charset=utf-8',
})
/** Skin-independent sidebar pages (search, reader, …), built from ui/panel. */
const PANEL_ROOT = resolve(fileURLToPath(new URL('../lib/panel/', import.meta.url)))
const PANEL_ASSETS = Object.freeze({
  'panel.js': 'text/javascript; charset=utf-8',
  'panel.css': 'text/css; charset=utf-8',
})
const ARCHIVE_CATALOG_TYPES = Object.freeze(['story', 'character_bundle', 'character_wiki',
  'story_wiki', 'character_activity_wiki', 'terra_journey', 'entity_profile'])
const ENDFIELD_MAP_ROOT = resolve(fileURLToPath(new URL('../lib/endfield-map/', import.meta.url)))
const ENDFIELD_MAP_MIME = Object.freeze({
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
})
const brotliDecompressAsync = promisify(brotliDecompress)
const gunzipAsync = promisify(gunzip)
const MAX_MAP_COMPRESSED_BYTES = 8 * 1024 * 1024
const MAX_MAP_TEXT_BYTES = 16 * 1024 * 1024
const MAX_MAP_BINARY_BYTES = 32 * 1024 * 1024
const MAX_IDENTITY_CACHE_BYTES = 24 * 1024 * 1024
const MAX_MAP_REQUESTS = 32
const MAP_RESPONSE_TIMEOUT_MS = 60_000
const MAX_IDENTITY_WAITERS = 32
const MAX_IDENTITY_REQUESTS = 64
const ENDFIELD_MAP_ASSETS = (() => {
  const assets = new Set(['map.js'])
  // HTTP 只接受打包时实际存在的逻辑资源名。去掉 .br/.gz 物理后缀后
  // 建表，防止攻击者用随机 .json 路径制造无界的解压 miss 任务。
  for (const name of readdirSync(join(ENDFIELD_MAP_ROOT, 'resources'))) {
    const logical = name.replace(/\.(?:br|gz)$/u, '')
    if (/^map-[0-9a-f]{16}\.(?:json|png)$/u.test(logical)) {
      assets.add(`resources/${logical}`)
    }
  }
  return assets
})()
const identityCache = new Map()
const identityInflight = new Map()
let identityCacheBytes = 0
let activeIdentityDecompressions = 0
let activeIdentityRequests = 0
let activeMapRequests = 0
const identityWaiters = []

/** Serve only packaged, fixed-name stylesheets; caller input never becomes a filesystem path. */
async function serveSkinStylesheet(req, res, fileName) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end()
    return
  }
  const target = SKIN_STYLESHEETS[fileName]
  if (!target) {
    res.writeHead(404)
    res.end()
    return
  }
  try {
    const body = await readFile(target)
    res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  } catch (error) {
    res.writeHead(error?.code === 'ENOENT' ? 404 : 500)
    res.end()
  }
}

const identityFault = (code, message) => Object.assign(new Error(message), { code })

function assertIdentityRequestActive(signal) {
  if (signal?.aborted) throw identityFault('CANCELLED', '地图资源请求已取消')
}

function acquireIdentityRequest() {
  if (activeIdentityRequests >= MAX_IDENTITY_REQUESTS) {
    throw identityFault('MAP_BUSY', '地图资源解压请求过多')
  }
  activeIdentityRequests += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeIdentityRequests -= 1
  }
}

function acquireMapRequest() {
  if (activeMapRequests >= MAX_MAP_REQUESTS) {
    throw identityFault('MAP_BUSY', '地图静态资源请求过多')
  }
  activeMapRequests += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeMapRequests -= 1
  }
}

/**
 * 地图资源会把数 MiB 的 Buffer 交给 ServerResponse。处理函数返回并不代表
 * Buffer 已被 socket 消费，因此总请求槽必须持有到 finish/close；否则不读取
 * 响应的慢客户端可不断累积待发送 Buffer。close/aborted 同时取消尚在排队的
 * identity 解压任务。
 */
function trackMapResponse(req, res, releaseRequest) {
  const controller = new AbortController()
  const hasResponseLifecycle = typeof res.once === 'function'
  let workSettled = false
  let responseSettled = false
  let released = false
  const responseTimer = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort()
    responseSettled = true
    res.destroy?.()
    releaseIfSettled()
  }, MAP_RESPONSE_TIMEOUT_MS)
  responseTimer.unref?.()
  const cleanup = () => {
    clearTimeout(responseTimer)
    req.removeListener?.('aborted', onDisconnect)
    res.removeListener?.('finish', onFinish)
    res.removeListener?.('close', onDisconnect)
  }
  const releaseIfSettled = () => {
    if (released) return
    if (!workSettled || !responseSettled) return
    released = true
    cleanup()
    releaseRequest()
  }
  const onDisconnect = () => {
    if (!controller.signal.aborted) controller.abort()
    responseSettled = true
    releaseIfSettled()
  }
  const onFinish = () => {
    responseSettled = true
    releaseIfSettled()
  }
  req.once?.('aborted', onDisconnect)
  res.once?.('finish', onFinish)
  res.once?.('close', onDisconnect)
  if (req.aborted || res.destroyed) onDisconnect()
  return {
    signal: controller.signal,
    complete(responseHandedOff) {
      workSettled = true
      if (!responseHandedOff) {
        if (!controller.signal.aborted) controller.abort()
        responseSettled = true
      } else if (!hasResponseLifecycle) {
        // 单测或非 Node 兼容宿主可能没有 EventEmitter 接口；这种情况下
        // 无法观察 socket 生命周期，只能在 end() 后视为发送完成。
        responseSettled = true
      }
      releaseIfSettled()
    },
  }
}

async function withIdentityDecompressionSlot(operation, { signal } = {}) {
  assertIdentityRequestActive(signal)
  if (activeIdentityDecompressions < 2) activeIdentityDecompressions += 1
  else {
    if (identityWaiters.length >= MAX_IDENTITY_WAITERS) {
      throw identityFault('MAP_BUSY', '地图资源解压队列已满')
    }
    await new Promise((resolveSlot, rejectSlot) => {
      const waiter = { take: null }
      const onAbort = () => {
        const index = identityWaiters.indexOf(waiter)
        if (index >= 0) identityWaiters.splice(index, 1)
        rejectSlot(identityFault('CANCELLED', '地图资源请求已取消'))
      }
      waiter.take = () => {
        signal?.removeEventListener?.('abort', onAbort)
        resolveSlot()
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      identityWaiters.push(waiter)
    })
  }
  try {
    assertIdentityRequestActive(signal)
    return await operation()
  } finally {
    const next = identityWaiters.shift()
    if (next) next.take()
    else activeIdentityDecompressions -= 1
  }
}

async function readBoundedStaticFile(path, maximum, { signal } = {}) {
  assertIdentityRequestActive(signal)
  const info = await lstat(path)
  assertIdentityRequestActive(signal)
  if (!info.isFile() || info.isSymbolicLink() || info.size > maximum) {
    throw new Error('地图资源类型或大小非法')
  }
  let bytes
  try {
    bytes = await readFile(path, signal ? { signal } : undefined)
  } catch (error) {
    if (signal?.aborted && (error?.name === 'AbortError' || error?.code === 'ABORT_ERR')) {
      throw identityFault('CANCELLED', '地图资源请求已取消')
    }
    throw error
  }
  assertIdentityRequestActive(signal)
  if (bytes.length > maximum) throw new Error('地图资源超过大小上限')
  return bytes
}

/** Fixed assets reject symlinks in every component below the packaged root. */
async function assertRhineAssetPath(target, signal) {
  return assertPackagedAssetPath(RHINE_ROOT, target, signal)
}

async function assertPackagedAssetPath(root, target, signal) {
  let path = root
  for (const component of ['', ...target.slice(root.length + 1).split(sep)]) {
    assertIdentityRequestActive(signal)
    if (component) path = join(path, component)
    const info = await lstat(path)
    if (info.isSymbolicLink() || (path !== target && !info.isDirectory())) {
      throw Object.assign(new Error('资料馆资源不存在'), { code: 'ENOENT' })
    }
  }
}

async function serveRhineAsset(req, res, relative) {
  if (!Object.hasOwn(RHINE_ASSETS, relative)) { res.writeHead(404); res.end(); return }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return
  }
  let release
  try { release = acquireMapRequest() }
  catch { res.writeHead(503, { 'retry-after': '1' }); res.end(); return }
  const response = trackMapResponse(req, res, release)
  let handedOff = false
  try {
    const target = join(RHINE_ROOT, relative)
    await assertRhineAssetPath(target, response.signal)
    const bytes = await readBoundedStaticFile(target, MAX_MAP_BINARY_BYTES, { signal: response.signal })
    assertIdentityRequestActive(response.signal)
    res.writeHead(200, { 'content-type': RHINE_ASSETS[relative], 'content-length': bytes.length,
      'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin' })
    res.end(req.method === 'HEAD' ? undefined : bytes)
    handedOff = true
  } catch (error) {
    if (!response.signal.aborted) {
      res.writeHead(['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error?.code) ? 404 : 500)
      res.end(); handedOff = true
    }
  } finally { response.complete(handedOff) }
}

function acceptedEncodingQuality(header, encoding) {
  const raw = String(header ?? '').trim()
  if (!raw) return encoding === 'identity' ? 1 : 0
  const qualities = new Map()
  for (const part of raw.split(',')) {
    const [namePart, ...parameters] = part.trim().split(';')
    const name = namePart.trim().toLowerCase()
    if (!name) continue
    let quality = 1
    const q = parameters.map((entry) => entry.trim())
      .find((entry) => entry.toLowerCase().startsWith('q='))
    if (q) {
      const parsed = Number(q.slice(2))
      quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
    }
    qualities.set(name, quality)
  }
  if (qualities.has(encoding)) return qualities.get(encoding)
  if (encoding === 'identity') return qualities.get('*') === 0 ? 0 : 1
  return qualities.get('*') ?? 0
}

async function readIdentityTextAsset(target, { signal } = {}) {
  assertIdentityRequestActive(signal)
  try {
    return await readBoundedStaticFile(target, MAX_MAP_TEXT_BYTES, { signal })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  assertIdentityRequestActive(signal)
  const cached = identityCache.get(target)
  if (cached) {
    identityCache.delete(target)
    identityCache.set(target, cached)
    return cached
  }
  if (identityInflight.has(target)) {
    const bytes = await identityInflight.get(target)
    assertIdentityRequestActive(signal)
    return bytes
  }
  // 共享 operation 不绑定创建它的首个 HTTP 请求。每个调用者只取消自己的
  // 等待；否则首个客户端断连会把随后加入的正常客户端一并取消。
  const operation = withIdentityDecompressionSlot(async () => {
    for (const [extension, decompress] of [['.br', brotliDecompressAsync], ['.gz', gunzipAsync]]) {
      try {
        const compressed = await readBoundedStaticFile(`${target}${extension}`,
          MAX_MAP_COMPRESSED_BYTES)
        return await decompress(compressed, { maxOutputLength: MAX_MAP_TEXT_BYTES })
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    throw Object.assign(new Error('地图资源不存在'), { code: 'ENOENT' })
  }).then((bytes) => {
    if (bytes.length <= MAX_IDENTITY_CACHE_BYTES) {
      identityCache.set(target, bytes)
      identityCacheBytes += bytes.length
      while (identityCacheBytes > MAX_IDENTITY_CACHE_BYTES && identityCache.size) {
        const oldest = identityCache.keys().next().value
        const removed = identityCache.get(oldest)
        identityCache.delete(oldest)
        identityCacheBytes -= removed.length
      }
    }
    return bytes
  }).finally(() => { identityInflight.delete(target) })
  identityInflight.set(target, operation)
  const bytes = await operation
  assertIdentityRequestActive(signal)
  return bytes
}

/**
 * 静态回传地图资源。文本类（.js/.json）在包内以 .br/.gz 预压缩副本存放
 * （bin/pack-map-assets.mjs，与 endfield.prts.chat 同一压缩方法）：按请求
 * Accept-Encoding 直接回传对应编码 + Content-Encoding 头，浏览器透明解压，
 * 服务端零解压开销。开发态存在明文原件时自动回退。
 */
async function serveEndfieldMapAsset(req, res, routePrefix) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://dsh.invalid').pathname)
  } catch {
    // WHATWG URL 会原样保留非法百分号序列（如 %E4%A6），decodeURIComponent
    // 对其抛 URIError；这是畸形请求而非服务器故障，按 400 结束。
    res.writeHead(400)
    res.end()
    return
  }
  const relative = pathname.slice(routePrefix.length).replace(/^\/+/, '')
  if (!ENDFIELD_MAP_ASSETS.has(relative)) {
    res.writeHead(404)
    res.end()
    return
  }
  let releaseMapRequest
  try {
    releaseMapRequest = acquireMapRequest()
  } catch (error) {
    res.writeHead(503, { 'retry-after': '1' })
    res.end()
    return
  }
  const response = trackMapResponse(req, res, releaseMapRequest)
  let handedOff = false
  const endResponse = (status, headers, body) => {
    res.writeHead(status, headers)
    res.end(body)
    handedOff = true
  }
  try {
    if (response.signal.aborted) return
    const target = resolve(normalize(join(ENDFIELD_MAP_ROOT, relative)))
    if (target !== ENDFIELD_MAP_ROOT && !target.startsWith(ENDFIELD_MAP_ROOT + sep)) {
      endResponse(403)
      return
    }
    const textAsset = /\.(js|json)$/.test(target)
    const accept = req.headers?.['accept-encoding']
    const candidates = textAsset
      ? [
          { encoding: 'br', extension: '.br', quality: acceptedEncodingQuality(accept, 'br'), priority: 3 },
          { encoding: 'gzip', extension: '.gz', quality: acceptedEncodingQuality(accept, 'gzip'), priority: 2 },
          { encoding: 'identity', extension: '', quality: acceptedEncodingQuality(accept, 'identity'), priority: 1 },
        ].filter((candidate) => candidate.quality > 0)
          .sort((left, right) => right.quality - left.quality || right.priority - left.priority)
      : [{ encoding: 'identity', extension: '', quality: 1, priority: 1 }]
    if (!candidates.length) {
      endResponse(406, { vary: 'accept-encoding' })
      return
    }
    for (const candidate of candidates) {
      let releaseIdentityRequest = null
      try {
        let body
        if (candidate.encoding === 'identity' && textAsset) {
          releaseIdentityRequest = acquireIdentityRequest()
          body = await readIdentityTextAsset(target, { signal: response.signal })
        } else {
          body = await readBoundedStaticFile(`${target}${candidate.extension}`,
            textAsset ? MAX_MAP_COMPRESSED_BYTES : MAX_MAP_BINARY_BYTES,
            { signal: response.signal })
        }
        assertIdentityRequestActive(response.signal)
        endResponse(200, {
          'content-type': ENDFIELD_MAP_MIME[extname(target)] ?? 'application/octet-stream',
          ...(candidate.encoding === 'identity' ? {} : { 'content-encoding': candidate.encoding }),
          'cache-control': target.endsWith('map.js') ? 'no-cache' : 'public, max-age=31536000, immutable',
          ...(textAsset ? { vary: 'accept-encoding' } : {}),
        }, req.method === 'HEAD' ? undefined : body)
        return
      } catch (error) {
        if (error?.code === 'CANCELLED') return
        if (error?.code === 'MAP_BUSY') {
          endResponse(503, { 'retry-after': '1', ...(textAsset ? { vary: 'accept-encoding' } : {}) })
          return
        }
        if (error?.code !== 'ENOENT' && error?.code !== 'EISDIR' && error?.code !== 'ENOTDIR') throw error
      } finally {
        releaseIdentityRequest?.()
      }
    }
    endResponse(404)
  } finally {
    response.complete(handedOff)
  }
}

/** Read the shared Fetch channel's JSON body without buffering an unbounded upload. */
async function readFetchJson(request) {
  const cancelBody = () => {
    return request.body?.cancel().catch(() => { /* The carrier may already have closed its upload. */ })
  }
  if (request.signal.aborted) {
    await cancelBody()
    assertIdentityRequestActive(request.signal)
  }
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    await cancelBody()
    throw new ApiError(415, '请求体必须为 application/json')
  }
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    await cancelBody()
    throw new ApiError(413, '请求体过大')
  }
  const reader = request.body?.getReader()
  if (!reader) throw new ApiError(400, '请求体必须是 JSON')
  const abort = () => {
    void reader.cancel().catch(() => { /* The carrier may already have closed its upload. */ })
  }
  request.signal.addEventListener('abort', abort, { once: true })
  const chunks = []
  let length = 0
  try {
    assertIdentityRequestActive(request.signal)
    while (true) {
      const { done, value } = await reader.read()
      assertIdentityRequestActive(request.signal)
      if (done) break
      length += value.byteLength
      if (length > MAX_BODY_BYTES) {
        abort()
        throw new ApiError(413, '请求体过大')
      }
      chunks.push(value)
    }
    try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) }
    catch { throw new ApiError(400, '请求体必须是 JSON') }
  } finally {
    request.signal.removeEventListener('abort', abort)
    reader.releaseLock()
  }
}

/** Keep a static-response slot until its body is drained, cancelled, or expires. */
async function fetchStaticAsset(request, target, { signal: lifetimeSignal, textAsset, mime, cacheControl,
  rhineAsset = false, assetRoot = null }) {
  let releaseRequest
  try { releaseRequest = acquireMapRequest() }
  catch { return new Response(null, { status: 503, headers: { 'retry-after': '1' } }) }
  const controller = new AbortController()
  const sourceSignal = AbortSignal.any([request.signal, lifetimeSignal])
  let bytes = null
  let bodyController = null
  let workSettled = false
  let responseSettled = false
  let released = false
  const release = () => {
    if (released || !workSettled || !responseSettled) return
    released = true
    bytes = null
    clearTimeout(timer)
    sourceSignal.removeEventListener('abort', abort)
    releaseRequest()
  }
  const abort = () => {
    if (!controller.signal.aborted) controller.abort()
    if (!responseSettled) {
      responseSettled = true
      bodyController?.error(identityFault('CANCELLED', '资源请求已取消'))
    }
    bytes = null
    release()
  }
  const timer = setTimeout(abort, MAP_RESPONSE_TIMEOUT_MS)
  timer.unref?.()
  sourceSignal.addEventListener('abort', abort, { once: true })
  if (sourceSignal.aborted) abort()
  try {
    assertIdentityRequestActive(controller.signal)
    if (rhineAsset) await assertRhineAssetPath(target, controller.signal)
    if (assetRoot) await assertPackagedAssetPath(assetRoot, target, controller.signal)
    let releaseIdentityRequest
    try {
      if (textAsset) {
        releaseIdentityRequest = acquireIdentityRequest()
        bytes = await readIdentityTextAsset(target, { signal: controller.signal })
      } else {
        bytes = await readBoundedStaticFile(target, MAX_MAP_BINARY_BYTES, { signal: controller.signal })
      }
    } finally { releaseIdentityRequest?.() }
    assertIdentityRequestActive(controller.signal)
    const headers = {
      'content-type': mime,
      'content-length': String(bytes.length),
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    }
    if (request.method === 'HEAD') {
      responseSettled = true
      return new Response(null, { headers })
    }
    let offset = 0
    const body = new ReadableStream({
      start(value) { bodyController = value },
      pull(value) {
        if (offset === bytes.length) {
          responseSettled = true
          value.close()
          release()
          return
        }
        const end = Math.min(offset + 64 * 1024, bytes.length)
        value.enqueue(bytes.subarray(offset, end))
        offset = end
      },
      cancel() { responseSettled = true; release() },
    }, { highWaterMark: 0 })
    return new Response(body, { headers })
  } catch (error) {
    responseSettled = true
    if (controller.signal.aborted || error?.code === 'CANCELLED') return new Response(null, { status: 499 })
    if (error?.code === 'MAP_BUSY') return new Response(null, { status: 503, headers: { 'retry-after': '1' } })
    if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error?.code)) return new Response(null, { status: 404 })
    throw error
  } finally {
    workSettled = true
    release()
  }
}

class ApiError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const releaseDirSize = async (dir) => {
  let total = 0
  const walk = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) await walk(child)
      else if (entry.isFile()) total += (await stat(child)).size
    }
  }
  await walk(dir)
  return total
}

const emptyDataset = (game) => ({
  game, present: false, documentCount: 0, compressedSize: 0, packs: [],
  releaseName: null, releaseTitle: null, gameVersion: null, sourceVersion: null, dataVersion: null,
})

/** 把联合 release 中的 pack 汇总成用户可理解的两个游戏资料库。 */
async function readReleaseDatasets(dir, manifest, packManifests = null, installedPackIds = null) {
  const datasets = {
    arknights: emptyDataset('arknights'),
    endfield: emptyDataset('endfield'),
  }
  const sharedPacks = []
  for (const pack of Array.isArray(manifest?.packs) ? manifest.packs : []) {
    if (installedPackIds && !installedPackIds.includes(pack.pack_id)) continue
    const manifestPath = String(pack?.manifest_path ?? '')
    if (!manifestPath || manifestPath.includes('..') || manifestPath.startsWith('/')) continue
    let detail = packManifests?.get(String(pack?.pack_id ?? ''))
    if (!detail) {
      try { detail = JSON.parse(await readFile(join(dir, manifestPath), 'utf8')) } catch { continue }
    }
    const packId = String(detail.pack_id ?? pack.pack_id ?? '')
    const game = detail.game === 'arknights' || detail.game === 'endfield'
      ? detail.game
      : packId.startsWith('endfield_') ? 'endfield'
        : ['official_game', 'reviewed_wiki', 'terra_journey', 'entities', 'references'].includes(packId) ? 'arknights' : null
    const summary = {
      packId,
      authority: detail.authority ?? pack.authority ?? null,
      documentCount: detail.document_count ?? pack.document_count ?? 0,
      compressedSize: detail.compressed_size ?? pack.compressed_size ?? 0,
      releaseName: detail.release_id ?? null,
      releaseTitle: detail.release_title ?? detail.release_name ?? null,
      gameVersion: detail.game_version ?? null,
      sourceVersion: detail.source_version ?? null,
      dataVersion: detail.data_version ?? pack.data_version ?? null,
    }
    if (!game) { sharedPacks.push(summary); continue }
    const target = datasets[game]
    target.present = true
    target.documentCount += Number(summary.documentCount) || 0
    target.compressedSize += Number(summary.compressedSize) || 0
    target.packs.push(summary)
    // 官方游戏导出的版本信息优先于 reviewed knowledge 的构建哈希。
    if (summary.authority === 'official' || String(summary.authority).includes('official_game')) {
      target.releaseName = summary.releaseName ?? target.releaseName
      target.releaseTitle = summary.releaseTitle ?? target.releaseTitle
      target.gameVersion = summary.gameVersion ?? target.gameVersion
      target.sourceVersion = summary.sourceVersion ?? target.sourceVersion
      target.dataVersion = summary.dataVersion ?? target.dataVersion
    } else {
      target.releaseName ??= summary.releaseName
      target.releaseTitle ??= summary.releaseTitle
      target.gameVersion ??= summary.gameVersion
      target.sourceVersion ??= summary.sourceVersion
      target.dataVersion ??= summary.dataVersion
    }
  }
  return { ...datasets, sharedPacks }
}

async function readLocalReleases(shared, sizeCache = new Map()) {
  const releases = []
  let activeId = null
  let previousId = null
  try {
    const pointer = await readCurrentReleasePointer(shared.releasesDir)
    activeId = pointer.release_id
    previousId = pointer.previous_release_id ?? null
  } catch { /* 尚无激活版本 */ }
  let entries = []
  try {
    entries = await readdir(shared.releasesDir, { withFileTypes: true })
  } catch { return { activeId, previousId, releases } }
  for (const entry of entries) {
    if (!entry.isDirectory() || !RELEASE_ID_PATTERN.test(entry.name)) continue
    const dir = join(shared.releasesDir, entry.name)
    let manifest = null
    let packManifests = null
    let installedPackIds = null
    let installedGames = []
    try {
      const validated = await validateLocalRelease(shared.releasesDir, entry.name, { details: true, allowPartial: true })
      manifest = validated.manifest
      packManifests = validated.packManifests
      installedPackIds = validated.installedPackIds ?? manifest.packs.map((pack) => pack.pack_id)
      installedGames = validated.installedGames ?? []
    } catch { /* 半成品/外来目录：仍列出，标记不完整 */ }
    // 目录大小只对不完整的目录才有意义（用于提示半成品占用）；完整版本直接取
    // 清单里的 compressed_size。此前对每个 release 都全量 stat 一遍，
    // 设置页要等十几秒才出内容。
    let sizeBytes = manifest
      ? (manifest.compressed_size ?? 0)
      : await releaseDirSize(dir).catch(() => 0)
    releases.push({
      releaseId: entry.name,
      active: entry.name === activeId,
      complete: Boolean(manifest),
      installedGames, installedPackIds,
      missingGames: manifest ? missingEnabledGamePacks(manifest, shared.effective().enabledGames, installedPackIds) : shared.effective().enabledGames,
      dataVersion: manifest?.data_version ?? null,
      documentCount: manifest ? manifest.packs.filter((pack) => installedPackIds.includes(pack.pack_id))
        .reduce((sum, pack) => sum + pack.document_count, 0) : null,
      compressedSize: manifest ? manifest.packs.filter((pack) => installedPackIds.includes(pack.pack_id))
        .reduce((sum, pack) => sum + pack.compressed_size, 0) : null,
      releaseDocumentCount: manifest?.document_count ?? null,
      releaseCompressedSize: manifest?.compressed_size ?? null,
      createdAt: manifest?.created_at ?? null,
      sizeBytes,
      needsExtract: true, // 本地分片以 .jsonl.gz 存储，打开时需解压
      datasets: manifest ? await readReleaseDatasets(dir, manifest, packManifests, installedPackIds) : null,
    })
  }
  releases.sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
  return { activeId, previousId, releases }
}

/**
 * 检查是否有更新版本。PRTS.chat current 是最新 release 与内容哈希的信任锚；
 * ModelScope 只承载被该摘要约束的文件字节，不参与版本选择。
 * @param {ReturnType<import('./state.js').createSharedState>} shared
 * @param {{ fetchImpl?: typeof fetch }} [env]
 */
async function checkForUpdate(shared, env = {}, sizeCache) {
  const fetchImpl = env.fetchImpl ?? fetch
  const manualCloudSearch = createManualCloudSearch(shared, { fetchImpl })
  const local = await readLocalReleases(shared, sizeCache)
  const localRelease = local.releases.find((release) => release.active)
  const localInfo = {
    releaseId: local.activeId ?? null,
    dataVersion: localRelease?.dataVersion ?? null,
    documentCount: localRelease?.documentCount ?? null,
    sizeBytes: localRelease?.sizeBytes ?? null,
    installedGames: localRelease?.installedGames ?? [],
    missingGames: localRelease?.missingGames ?? shared.effective().enabledGames,
  }
  try {
    const trusted = await resolveTrustedCurrentRelease({ fetchImpl,
      signal: AbortSignal.timeout(20_000) })
    const remote = {
      releaseId: trusted.releaseId,
      dataVersion: trusted.dataVersion,
      minimumAgentVersion: trusted.minimumAgentVersion,
      documentCount: trusted.documentCount,
      compressedSize: trusted.compressedSize,
      uncompressedSize: trusted.uncompressedSize,
      createdAt: null,
    }
    const updateAvailable = localInfo.missingGames.length > 0 || local.activeId !== trusted.releaseId
      || (localInfo.dataVersion != null && localInfo.dataVersion !== trusted.dataVersion)
    return { source: 'site', local: localInfo, remote, updateAvailable }
  } catch (error) {
    return { source: null, local: localInfo, remote: null, updateAvailable: false,
      error: `检查更新失败：${error?.message ?? error}` }
  }
}

/**
 * 构建纯 API 核心。
 * @param {ReturnType<import('./state.js').createSharedState>} shared
 * @param {{ logger?: object }} [env]
 */
export function buildApi(shared, env = {}) {
  // 保留最近几个版本：当前版本 + 回滚目标 + 余量。
  const KEEP_RELEASES = 3
  const sizeCache = new Map()
  const fetchImpl = env.fetchImpl ?? fetch
  const manualCloudSearch = createManualCloudSearch(shared, { fetchImpl })
  let releaseMutation = Promise.resolve()
  const withReleaseMutation = (operation) => {
    const running = releaseMutation.then(operation)
    releaseMutation = running.catch(() => {})
    return running
  }
  /**
   * 自动清理旧资料版本：只保留最近 KEEP_RELEASES 个（当前版本与回滚目标必须保留），
   * 否则每下载一次就在用户硬盘上多堆一份几百 MB 的旧包。
   * 只删「能通过 Release 校验」的受管目录；半成品/外来目录一律不碰。
   */
  const pruneOldReleases = async ({ keep = KEEP_RELEASES } = {}) => {
    let pointer = null
    try { pointer = await readCurrentReleasePointer(shared.releasesDir) } catch { /* 无激活版本 */ }
    const activeId = pointer?.release_id ?? null
    const previousId = pointer?.previous_release_id ?? null
    let entries = []
    try { entries = await readdir(shared.releasesDir, { withFileTypes: true }) } catch { return [] }
    const candidates = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !RELEASE_ID_PATTERN.test(entry.name)) continue
      if (entry.name === activeId || entry.name === previousId) continue
      if (shared.download?.active && shared.download.releaseId === entry.name) continue
      try {
        const validated = await validateLocalRelease(shared.releasesDir, entry.name, { allowPartial: true })
        candidates.push({ releaseId: entry.name, createdAt: String(validated.manifest?.created_at ?? '') })
      } catch { /* 不是受管版本，绝不自动删除 */ }
    }
    const reserved = (activeId ? 1 : 0) + (previousId ? 1 : 0)
    const room = Math.max(0, keep - reserved)
    candidates.sort((left, right) => right.createdAt.localeCompare(left.createdAt)
      || right.releaseId.localeCompare(left.releaseId))
    const removed = []
    for (const item of candidates.slice(room)) {
      try {
        await rm(join(shared.releasesDir, item.releaseId), { recursive: true, force: true })
        sizeCache.delete(item.releaseId)
        removed.push(item.releaseId)
      } catch (error) {
        env.logger?.warn?.(`prts-corpus: 清理旧版本失败 ${item.releaseId}: ${error?.message ?? error}`)
      }
    }
    if (removed.length) {
      env.logger?.info?.(`prts-corpus: 自动清理 ${removed.length} 个旧版本（保留最近 ${keep} 个）：${removed.join('、')}`)
    }
    return removed
  }

  const startDownload = async ({ releaseId }) => {
    const config = shared.effective()
    const enabledGames = [...config.enabledGames]
    const progress = shared.download
    if (progress.active) throw new ApiError(409, '已有下载任务在进行中')
    // 目标解析包含最长数十秒的网络请求；下载槽位必须在首个 await 之前同步
    // 占用，否则两次并发 POST /download 都能通过 409 检查并发起双任务。
    progress.active = true
    progress.phase = 'listing'
    progress.source = null
    progress.releaseId = null
    progress.filesDone = 0
    progress.filesTotal = null
    progress.bytesDone = 0
    progress.error = null
    progress.finishedAt = null
    shared.notifyRuntime()
    const releaseSlot = () => {
      progress.active = false
      progress.phase = 'idle'
      progress.finishedAt = new Date().toISOString()
      shared.notifyRuntime()
    }
    let target
    let trustedCurrent = null
    try {
      const requested = releaseId ? String(releaseId) : null
      if (requested && !RELEASE_ID_PATTERN.test(requested)) throw new ApiError(400, 'releaseId 非法')
      try {
        // 下载与更新每次都重新取 current，并将这一个对象原样传到
        // installer；不在两次请求间重新选版，也不允许过期 UI 指定旧版。
        trustedCurrent = await resolveTrustedCurrentRelease({ fetchImpl,
          signal: AbortSignal.timeout(20_000) })
      } catch (error) {
        throw new ApiError(502, `无法从 PRTS.chat 获取可信最新版本：${error?.message ?? error}`)
      }
      if (requested && requested !== trustedCurrent.releaseId) {
        throw new ApiError(409, `最新版本已变为 ${trustedCurrent.releaseId}，请重新检查更新`)
      }
      target = trustedCurrent.releaseId
    } catch (error) {
      releaseSlot()
      throw error
    }
    progress.releaseId = target
    shared.notifyRuntime()

    // 后台执行；结果写回 shared.download，界面轮询 status 跟踪
    void (async () => {
      try {
        const result = await ensureCorpusRelease({
          releasesDir: shared.releasesDir,
          releaseId: target,
          enabledGames,
          ...(trustedCurrent ? { trustedCurrent } : {}),
          order: config.downloadOrder,
          siteBaseUrl: config.downloadSiteBaseUrl,
          requireRelease: true,
          fetchImpl,
          logger: env.logger,
          onProgress: (update) => {
            progress.phase = update.phase
            progress.source = update.source
            progress.filesDone = update.filesDone
            progress.filesTotal = update.filesTotal
            progress.bytesDone = update.bytesDone
          },
        })
        progress.phase = result.status === 'present' ? 'present' : 'done'
        sizeCache.delete(target)
        // 新版本就绪 → 热重载 store（若当前激活版本变了）
        if (shared.store) {
          try {
            const pointer = await readCurrentReleasePointer(shared.releasesDir)
            if (pointer.release_id !== shared.store.releaseId
                || (pointer.installation_id ?? null) !== shared.store.installationId) {
              shared.store.reset()
            }
          } catch { /* current.json 异常时保持现状 */ }
        }
      } catch (error) {
        progress.phase = 'error'
        progress.error = `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`
        env.logger?.warn?.(`prts-corpus: 下载失败 ${progress.error}`)
      } finally {
        progress.active = false
        progress.finishedAt = new Date().toISOString()
        shared.notifyRuntime()
        // 新包落位后立刻回收旧包；失败不影响下载结果。
        await pruneOldReleases().catch((error) => {
          env.logger?.warn?.(`prts-corpus: 自动清理旧版本失败：${error?.message ?? error}`)
        })
      }
    })()
    return { started: true, releaseId: target }
  }

  const startOptionalDownload = async ({ featureId } = {}) => {
    const feature = OPTIONAL_LOCALIZATION_FEATURES.find((item) => item.id === featureId)
    if (!feature) throw new ApiError(400, '可选资料不存在')
    const config = shared.effective()
    if (!config.enabledGames.includes(feature.game)) {
      throw new ApiError(400, '请先启用对应游戏的资料')
    }
    const progress = shared.download
    if (progress.active) throw new ApiError(409, '已有下载任务在进行中')
    progress.active = true
    progress.phase = 'listing'
    progress.source = null
    progress.releaseId = null
    progress.filesDone = 0
    progress.filesTotal = null
    progress.bytesDone = 0
    progress.error = null
    progress.finishedAt = null
    shared.notifyRuntime()
    void (async () => {
      try {
        const result = await ensureOptionalLocalization({
          releasesDir: shared.releasesDir, featureId: feature.id,
          siteBaseUrl: config.downloadSiteBaseUrl, fetchImpl,
          logger: env.logger,
          onProgress: (update) => {
            progress.phase = update.phase
            progress.source = update.source
            progress.releaseId = update.releaseId
            progress.filesDone = update.filesDone
            progress.filesTotal = update.filesTotal
            progress.bytesDone = update.bytesDone
          },
        })
        progress.releaseId = result.releaseId
        progress.phase = result.status === 'present' ? 'present' : 'done'
      } catch (error) {
        progress.phase = 'error'
        progress.error = `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`
        env.logger?.warn?.(`prts-corpus: 可选资料下载失败 ${progress.error}`)
      } finally {
        progress.active = false
        progress.finishedAt = new Date().toISOString()
        shared.notifyRuntime()
      }
    })()
    return { started: true, featureId: feature.id }
  }
  // 供启动清理调用（不进入路由，不暴露给 UI）。

  /** 原始路由分发：ApiError/配置校验错误转为响应，其余向上抛给 HTTP 层。 */
  const routeCall = async (method, pathname, body, { signal } = {}) => {
    const route = pathname.replace(/^\/api\/prts-corpus\/?/, '').split('?')[0]
    if (method === 'POST' && route.startsWith('investigation/')) {
      const service = shared.investigations
      if (!service) throw new ApiError(503, '调查板存储尚未就绪')
      const { session_id, ...args } = body || {}
      const action = route.slice('investigation/'.length)
      let value
      if (action === 'get') value = await service.read(session_id, args)
      else if (action === 'watch') value = await service.watch(session_id, Number(args.after) || 0, signal)
      else if (action === 'inbox') value = await service.editInbox(session_id, args, signal)
      else if (action === 'rack') value = await service.saveRack(session_id, args, signal)
      else if (action === 'edit') value = await service.edit(session_id, args, signal)
      else if (action === 'import') value = await service.importLegacy(session_id, args, signal)
      else if (action === 'create') value = await service.createUserBoard(session_id, args, signal)
      else throw new ApiError(404, '未知调查板操作')
      return { status: 200, json: value }
    }
    if (method === 'GET' && route === 'archive/options') {
      const config = shared.effective()
      return { status: 200, json: { games: config.enabledGames, cloud_enabled: Boolean(config.cloudEnabled && config.cloudBaseUrl) } }
    }
    if (method === 'POST' && (route === 'archive/browse' || route === 'archive/locate')) {
      const store = shared.store
      if (!store) throw new ApiError(409, '本地资料尚未就绪')
      try { await store.ready() }
      catch { throw new ApiError(409, '本地资料尚未就绪，请在设置中安装资料包') }
      assertIdentityRequestActive(signal)
      if (body?.data_version !== undefined && body.data_version !== store.dataVersion) {
        throw new ApiError(409, '资料版本已变更，请返回目录重新打开')
      }
      const allowedGames = shared.effective().enabledGames
      try {
        const value = route === 'archive/browse'
          ? browseNode(store, { node: body?.node ?? '', filter: body?.filter ?? '', offset: body?.offset ?? 0, limit: body?.limit ?? 100 }, { allowedGames })
          : locateDocument(store, body?.document_id, { allowedGames })
        // `parts`: the fragments of the same mission that follow (or precede) the document, with their
        // lines, so a reader shows a mission as one text without a request per fragment.
        if (route === 'archive/locate' && body?.parts && typeof body.parts === 'object') {
          const direction = body.parts.direction === 'previous' ? 'previous' : 'next'
          const fragments = groupFragments(store, body.document_id, { direction, allowedGames })
          let budget = Math.min(800, Math.max(40, Math.round(Number(body.parts.max_lines) || 300)))
          const parts = []
          for (const fragment of fragments) {
            if (parts.length && (budget <= 0 || parts.length >= 60)) break
            const result = await executeRead(store, {
              intent_id: `archive-parts-${Date.now().toString(36)}`,
              locator: { document_id: fragment.document_id },
              selection: { mode: 'document', start_line: 1 },
              limits: { max_lines: 500, max_chars: 100000 },
            }, { logger: env.logger, signal })
            assertIdentityRequestActive(signal)
            if (result.status !== 'ok') break
            let localized = result
            if (body?.language) {
              try {
                localized = await applyReadLocalization(store, result,
                  { language: body.language, signal })
              } catch (error) {
                if (error?.code === 'PACKAGE_VERSION_MISMATCH') throw new ApiError(409, error.message)
                if (error?.code === 'INDEX_CORRUPT') throw new ApiError(500, '本地化附件不可用，请重新下载或检查资料')
                if (error?.code === 'CANCELLED') throw new ApiError(400, '资料读取已取消')
                throw error
              }
            }
            const lines = localized.content?.lines ?? []
            parts.push({ ...fragment, document: localized.document, content: { lines }, total_lines: Number(localized.document?.line_count) || lines.length })
            budget -= lines.length
          }
          value.parts = direction === 'previous' ? parts.reverse() : parts
          value.parts_more = fragments.length - parts.length
        }
        return { status: 200, json: value }
      } catch (error) {
        if (error instanceof BrowseError) throw new ApiError(error.code === 'GAME_DISABLED' ? 403 : 404, error.message)
        throw error
      }
    }
    if (method === 'POST' && route === 'archive/cloud-search') return manualCloudSearch(body, { signal })
    if (method === 'POST' && route === 'archive/search') {
      assertIdentityRequestActive(signal)
      const store = shared.store
      if (!store) throw new ApiError(409, '本地资料尚未就绪')
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ApiError(400, '搜索参数必须是对象')
      }
      try { await store.ready() }
      catch { throw new ApiError(409, '本地资料尚未就绪，请在设置中安装资料包') }
      assertIdentityRequestActive(signal)
      const snapshot = corpusVersionSnapshot(store)
      const dataVersion = store.dataVersion
      if (body.data_version !== undefined && body.data_version !== dataVersion) {
        throw new ApiError(409, '资料版本已变更，请重新搜索')
      }
      const enabledGames = shared.effective().enabledGames
      let request = body
      if (body.cursor == null) {
        if (body.games !== undefined && (!Array.isArray(body.games) || !body.games.length
            || body.games.some((game) => !enabledGames.includes(game)))) {
          throw new ApiError(400, '请求的游戏资料库当前未启用或 games 格式不合法')
        }
        request = { ...body, games: body.games || enabledGames }
        if (!String(body.query || '').trim() && body.resource_types === undefined) {
          request.resource_types = [...ARCHIVE_CATALOG_TYPES]
        }
      }
      const result = await executeSearch(store, request, { signal, allowedGames: enabledGames })
      assertIdentityRequestActive(signal)
      assertCorpusVersion(store, snapshot)
      if (result?.error) {
        if (result.error.code === 'CANCELLED') throw identityFault('CANCELLED', '资料检索已取消')
        return { status: /VERSION|CURSOR_POLICY/u.test(result.error.code) ? 409 : 400,
          json: { error: result.error.message, code: result.error.code } }
      }
      // A settings change during a search cannot expose newly disabled material.
      const currentGames = shared.effective().enabledGames
      if ((result.documents || []).some((item) => !currentGames.includes(item.game))) {
        throw new ApiError(409, '资料库范围已变更，请重新搜索')
      }
      const metadata = localArchivePresentation(store, result, dataVersion)
      return { status: 200, json: { sources: metadata.sources, page: result.page,
        data_version: dataVersion, ...(result.warnings ? { warnings: result.warnings } : {}) } }
    }
    // 「点开证据卡 → 读全文」：用与工具一致的 executeRead 拉取目标原文/实体资料。
    // 仅接受 source_ref / document_id 定位，复用同一套契约与数据版本校验。
    if (method === 'POST' && route === 'read') {
      const store = shared.store
      if (!store) throw new ApiError(409, '本地资料尚未就绪')
      // A freshly started host may not have loaded the release yet; wait like browse and search do.
      if (!store.loaded) {
        try { await store.ready() } catch { throw new ApiError(409, '本地资料尚未就绪，请在设置中安装资料包') }
        assertIdentityRequestActive(signal)
      }
      let locator = body?.locator
      const selection = body?.selection ?? { mode: 'document' }
      if (!locator || typeof locator !== 'object') throw new ApiError(400, '缺少定位器')
      // document_uid (doc_…) is what search, cite_sources and boards hand out; it reads the same document.
      if (!locator.document_id && !locator.source_ref && typeof locator.document_uid === 'string') {
        const resolved = store.getDocumentIdByUid?.(locator.document_uid)
        if (!resolved) throw new ApiError(404, '资料版本中找不到该文档，请重新检索')
        locator = { document_id: resolved }
      }
      const hasReadLocator = Boolean(locator.source_ref || locator.document_id)
      const hasActivityLocator = Boolean(locator.activity_id || locator.activity_name)
      const hasCollectionLocator = Boolean(locator.collection_name)
      const streamMode = selection.mode === 'activity' || selection.mode === 'collection'
      const hasExpectedLocator = selection.mode === 'activity' ? hasActivityLocator
        : selection.mode === 'collection' ? hasCollectionLocator : hasReadLocator
      if (!hasExpectedLocator) {
        throw new ApiError(400, streamMode
          ? `${selection.mode} 定位缺少对应的活动/集合名称`
          : '定位器需提供 source_ref / document_id / document_uid')
      }
      const enabledGames = shared.effective().enabledGames
      if (streamMode) {
        let documents
        try {
          documents = selection.mode === 'activity'
            ? store.activityStoryDocuments({ activityId: locator.activity_id,
                activityName: locator.activity_name })
            : store.endfieldCollectionDocuments({ collectionName: locator.collection_name,
                contentTypes: selection.content_types ?? [] })
        } catch (error) {
          if (error?.code === 'DOCUMENT_AMBIGUOUS') {
            throw new ApiError(400, error.message)
          }
          throw error
        }
        if (documents.some((item) => !enabledGames.includes(documentGame(item.document)))) {
          throw new ApiError(400, '该活动或集合所属游戏资料当前未启用')
        }
      } else {
        let documentId = String(locator.document_id || '')
        if (!documentId && locator.source_ref) {
          const sourceRef = String(locator.source_ref)
          const marker = sourceRef.lastIndexOf(':L')
          if (marker > 0) documentId = store.getDocumentIdByPrefix(sourceRef.slice(0, marker)) || ''
        }
        const metadata = documentId ? store.documents.get(documentId)?.document : null
        if (metadata && !enabledGames.includes(documentGame(metadata))) {
          throw new ApiError(400, '该文档所属游戏资料当前未启用')
        }
      }
      // 限制值夹到契约允许的范围，避免客户端传入超限值导致 executeRead 直接报错。
      const clampInt = (value, min, max, fallback) => {
        const n = Number(value)
        if (!Number.isFinite(n)) return fallback
        return Math.min(max, Math.max(min, Math.round(n)))
      }
      const expected = {
        intent_id: `evidence-${Date.now().toString(36)}`,
        ...(body?.data_version ? { expected_data_version: String(body.data_version) } : {}),
        locator,
        selection,
        limits: {
          max_lines: clampInt(body?.max_lines, 1, 500, 500),
          max_chars: clampInt(body?.max_chars, 100, 100000, 100000),
        },
      }
      const result = await executeRead(store, expected, { logger: env.logger, signal })
      assertIdentityRequestActive(signal)
      if (result.status !== 'ok') {
        return { status: 200, json: { ok: false, error: result.error } }
      }
      let localized = result
      try {
        localized = await applyReadLocalization(store, result, { language: body?.language, signal })
      } catch (error) {
        if (error?.code === 'PACKAGE_VERSION_MISMATCH') throw new ApiError(409, error.message)
        if (error?.code === 'CANCELLED') throw new ApiError(400, '资料读取已取消')
        if (error?.code === 'INDEX_CORRUPT') throw new ApiError(500, '本地化附件不可用，请重新下载或检查资料')
        throw error
      }
      assertIdentityRequestActive(signal)
      return { status: 200, json: { ok: true, response: localized } }
    }
    if (method === 'GET' && route === 'status') {
      const store = shared.store
      const ready = Boolean(store?.loaded)
      const config = shared.effective()
      let installed = false
      let installationIssue = null
      let installedGames = []
      let installedPackIds = []
      let missingGames = []
      let releaseId = null
      let releaseDataVersion = null
      try {
        const pointer = await readCurrentReleasePointer(shared.releasesDir)
        releaseId = String(pointer.release_id || '')
        const validated = await validateLocalRelease(shared.releasesDir, releaseId, { details: true, allowPartial: true })
        const { manifest } = validated
        releaseDataVersion = manifest.data_version
        installedGames = validated.installedGames ?? []
        installedPackIds = validated.installedPackIds ?? manifest.packs.map((pack) => pack.pack_id)
        missingGames = missingEnabledGamePacks(manifest, config.enabledGames, installedPackIds)
        installed = Boolean((!pointer.data_version || pointer.data_version === manifest.data_version)
          && missingGames.length === 0)
        if (missingGames.length) installationIssue = `当前版本缺少已启用模块：${missingGames.map((game) =>
          game === 'endfield' ? '终末地' : '明日方舟').join('、')}`
        else if (!installed) installationIssue = 'current.json 或 release-manifest.json 内容无效'
      } catch (error) {
        installationIssue = error?.code === 'ENOENT'
          ? '未找到本地语料；请下载资料或检查资料目录配置'
          : `无法读取本地语料配置：${error?.message ?? error}`
      }
      let storeInfo = { loaded: ready, installed, installationIssue, installedGames, installedPackIds, missingGames,
        releaseId: null, dataVersion: null, documentCount: null, packCount: null }
      if (store && ready && store.releaseId) {
        storeInfo = { ...storeInfo, loaded: true,
          releaseId: store.releaseId, dataVersion: store.dataVersion,
          documentCount: store.documents.size, packCount: store.packs.size }
      }
      const optional = []
      for (const feature of OPTIONAL_LOCALIZATION_FEATURES) {
        if (!config.enabledGames.includes(feature.game)) continue
        const manifest = await readInstalledOptionalLocalization(shared.releasesDir, feature.id,
          { releaseId, dataVersion: releaseDataVersion })
        optional.push({ id: feature.id, game: feature.game, label: feature.label,
          description: feature.description, installed: Boolean(manifest),
          compressedSize: manifest?.compressed_size ?? null })
      }
      return { status: 200, json: { store: storeInfo, download: { ...shared.download },
        config: redactConfig(config), optional } }
    }
    if (method === 'GET' && route === 'releases') {
      const { activeId, previousId, releases } = await readLocalReleases(shared, sizeCache)
      return { status: 200, json: { activeId, previousId, releases } }
    }
    if (method === 'GET' && route === 'check-update') {
      return { status: 200, json: await checkForUpdate(shared, env, sizeCache) }
    }
    if (method === 'GET' && route === 'config') {
      return { status: 200, json: { config: redactConfig(shared.effective(), shared.userLayer()), defaultsPresent: true } }
    }
    if (method === 'PUT' && route === 'config') {
      const effective = await shared.saveConfig(body?.patch ?? body, { signal })
      return { status: 200, json: { config: redactConfig(effective, shared.userLayer()) } }
    }
    if (method === 'POST' && route === 'download') {
      return withReleaseMutation(async () => ({
        status: 202, json: await startDownload(body ?? {}),
      }))
    }
    if (method === 'POST' && route === 'download-optional') {
      return withReleaseMutation(async () => ({
        status: 202, json: await startOptionalDownload(body ?? {}),
      }))
    }
    if (method === 'POST' && route === 'activate') {
      const releaseId = String(body?.releaseId ?? '')
      if (!RELEASE_ID_PATTERN.test(releaseId)) throw new ApiError(400, 'releaseId 非法')
      return withReleaseMutation(async () => {
        if (shared.download.active) {
          throw new ApiError(409, '资料下载期间不能切换激活版本')
        }
        try {
          return await withReleaseMutationLock(shared.releasesDir, async () => {
        let manifest
        try {
          const validated = await validateLocalRelease(shared.releasesDir, releaseId, { verifyHashes: true, details: true, allowPartial: true })
          manifest = validated.manifest
          const missing = missingEnabledGamePacks(manifest, shared.effective().enabledGames, validated.installedPackIds)
          if (missing.length) throw new Error(`缺少已启用模块：${missing.join("、")}`)
        } catch (error) {
          throw new ApiError(400, `版本不完整，无法激活：${error?.message ?? error}`)
        }
        // 记下上一版本，设置页才能提供「回滚」；否则切换一次就把退路弄丢了。
        let previousId = null
        let generation = 1
        try {
          const old = await readCurrentReleasePointer(shared.releasesDir)
          previousId = old.release_id && old.release_id !== releaseId ? old.release_id
            : (old.previous_release_id ?? null)
          generation = Number(old.generation ?? 0) + 1
        } catch { /* 首次激活 */ }
        const pointerTemp = join(shared.releasesDir, `current.json.${randomBytes(6).toString('hex')}.tmp`)
        await writeFile(pointerTemp, JSON.stringify({
          release_id: releaseId, data_version: manifest.data_version,
          channel: 'manual', public_download: true, schema_version: 1,
          installation_id: randomBytes(16).toString('hex'),
          activated_at: new Date().toISOString(),
          generation,
          ...(previousId ? { previous_release_id: previousId } : {}),
          rollback_available: Boolean(previousId),
        }))
        await rename(pointerTemp, join(shared.releasesDir, 'current.json'))
        shared.store?.reset()
        shared.notifyRuntime()
        env.logger?.info?.(`prts-corpus: 激活版本切换为 ${releaseId}`)
        const pruned = await pruneOldReleases().catch(() => [])
        return { status: 200, json: { activated: releaseId, pruned } }
          })
        } catch (error) {
          if (error?.code === 'DOWNLOAD_BUSY') throw new ApiError(409, error.message)
          throw error
        }
      })
    }
    if (method === 'POST' && route === 'prune') {
      return withReleaseMutation(async () => {
        try {
          return await withReleaseMutationLock(shared.releasesDir, async () => ({
            status: 200, json: { removed: await pruneOldReleases() },
          }))
        } catch (error) {
          if (error?.code === 'DOWNLOAD_BUSY') throw new ApiError(409, error.message)
          throw error
        }
      })
    }
    if (method === 'POST' && route === 'delete') {
      const releaseId = String(body?.releaseId ?? '')
      if (!RELEASE_ID_PATTERN.test(releaseId)) throw new ApiError(400, 'releaseId 非法')
      return withReleaseMutation(async () => {
        try {
          return await withReleaseMutationLock(shared.releasesDir, async () => {
        let activeId = null
        try {
          activeId = (await readCurrentReleasePointer(shared.releasesDir)).release_id
        } catch { /* 无激活 */ }
        if (releaseId === activeId) throw new ApiError(409, '不能删除当前激活版本')
        if (shared.download.active && shared.download.releaseId === releaseId) {
          throw new ApiError(409, '该版本正在下载')
        }
        try {
          await validateLocalRelease(shared.releasesDir, releaseId, { allowPartial: true })
        } catch (error) {
          throw new ApiError(400, `目录不是可确认的完整资料版本，拒绝递归删除：${error?.message ?? error}`)
        }
        await rm(join(shared.releasesDir, releaseId), { recursive: true, force: true })
        sizeCache.delete(releaseId)
        return { status: 200, json: { deleted: releaseId } }
          })
        } catch (error) {
          if (error?.code === 'DOWNLOAD_BUSY') throw new ApiError(409, error.message)
          throw error
        }
      })
    }
    throw new ApiError(404, `未知路由 ${method} ${pathname}`)
  }

  return {
    pruneOldReleases,
    async call(method, pathname, body, options = {}) {
      try {
        return await routeCall(method, pathname, body, options)
      } catch (error) {
        if (error?.code?.startsWith('INVESTIGATION_') || error?.code === 'INVALID_INVESTIGATION') return { status: error.code === 'INVESTIGATION_CONFLICT' ? 409 : 400, json: { error: error.message, code: error.code } }
        if (error?.name === 'ZodError') return { status: 400, json: { error: '调查内容格式或长度不正确', code: 'INVALID_INVESTIGATION' } }
        if (error instanceof ApiError) return { status: error.status, json: { error: error.message } }
        if (error?.code === 'INVALID_CONFIG') return { status: 400, json: { error: error.message } }
        if (error?.code === 'PACKAGE_VERSION_MISMATCH') return { status: 409,
          json: { error: error.message, code: error.code } }
        throw error
      }
    },
  }
}

/**
 * 通过 Connection 的共享 Fetch 通道挂 UI API 与资源，支持 Web 和 Electron。
 * 认证由宿主传输负责；WebServer 存在时另挂旧版 RPC 与资源路径。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {ReturnType<import('./state.js').createSharedState>} shared
 */
export function applyUi(ctx, shared) {
  const connection = ctx.get?.('connection') ?? ctx.connection
  if (!connection) return false
  const api = buildApi(shared, { logger: ctx.logger })
  // 启动后再清一次：老用户机器上可能已经堆了十几个版本，不必等下一次下载。
  setTimeout(() => {
    void api.pruneOldReleases?.().catch?. ((error) => {
      ctx.logger?.warn?.(`prts-corpus: 启动清理旧版本失败：${error?.message ?? error}`)
    })
  }, 15_000).unref?.()
  const endpoints = Object.freeze({
    status: ['GET', '/api/prts-corpus/status'],
    releases: ['GET', '/api/prts-corpus/releases'],
    'check-update': ['GET', '/api/prts-corpus/check-update'],
    'config.get': ['GET', '/api/prts-corpus/config'],
    'config.update': ['PUT', '/api/prts-corpus/config'],
    download: ['POST', '/api/prts-corpus/download'],
    'download-optional': ['POST', '/api/prts-corpus/download-optional'],
    activate: ['POST', '/api/prts-corpus/activate'],
    delete: ['POST', '/api/prts-corpus/delete'],
    prune: ['POST', '/api/prts-corpus/prune'],
    read: ['POST', '/api/prts-corpus/read'],
    'archive.search': ['POST', '/api/prts-corpus/archive/search'],
    'archive.cloud-search': ['POST', '/api/prts-corpus/archive/cloud-search'],
    'archive.options': ['GET', '/api/prts-corpus/archive/options'],
    'archive.browse': ['POST', '/api/prts-corpus/archive/browse'],
    'archive.locate': ['POST', '/api/prts-corpus/archive/locate'],
    'investigation.get': ['POST', '/api/prts-corpus/investigation/get'],
    'investigation.watch': ['POST', '/api/prts-corpus/investigation/watch'],
    'investigation.inbox': ['POST', '/api/prts-corpus/investigation/inbox'],
    'investigation.rack': ['POST', '/api/prts-corpus/investigation/rack'],
    'investigation.edit': ['POST', '/api/prts-corpus/investigation/edit'],
    'investigation.import': ['POST', '/api/prts-corpus/investigation/import'],
    'investigation.create': ['POST', '/api/prts-corpus/investigation/create'],
  })
  const call = async (endpoint, payload, signal) => {
    const route = Object.hasOwn(endpoints, endpoint) ? endpoints[endpoint] : null
    if (!route) {
      return { ok: false, error: { code: 'not-found', message: `未知 PRTS RPC 端点 ${endpoint}`, details: {} } }
    }
    if (Buffer.byteLength(JSON.stringify(payload ?? {})) > MAX_BODY_BYTES) {
      return { ok: false, error: { code: 'bad-request', message: '请求体过大', details: {} } }
    }
    try {
      const result = await api.call(route[0], route[1], payload ?? {}, { signal })
      if (result.status >= 400) {
        return { ok: false, error: { code: result.status === 409 ? 'conflict' : 'bad-request',
          message: result.json.error ?? `PRTS API ${result.status}`, details: { status: result.status } } }
      }
      return { ok: true, value: result.json }
    } catch (error) {
      if (signal?.aborted || error?.code === 'CANCELLED' || error?.name === 'AbortError') {
        return { ok: false, error: { code: 'cancelled', message: 'PRTS 请求已取消', details: {} } }
      }
      // 不把原始 error.message 回传浏览器（ENOENT 等会携带宿主绝对路径）；
      // 细节写宿主日志即可。
      ctx.logger?.warn?.(`prts-corpus RPC ${endpoint} 失败：${error?.stack ?? error}`)
      return { ok: false, error: { code: 'internal-error',
        message: 'PRTS 内部错误，详情见宿主日志', details: {} } }
    }
  }
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'prts-corpus: Fetch requests')
  connection.fetch.register({
    path: '/api/prts-corpus/rpc', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const signal = AbortSignal.any([request.signal, lifetime.signal])
      try {
        const body = await readFetchJson(new Request(request, { signal }))
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.endpoint !== 'string') {
          throw new ApiError(400, '请求需包含 endpoint 字符串和 payload')
        }
        return Response.json(await call(body.endpoint, body.payload, signal))
      } catch (error) {
        if (signal.aborted || error?.code === 'CANCELLED') {
          return Response.json({ ok: false, error: { code: 'cancelled', message: 'PRTS 请求已取消', details: {} } })
        }
        if (error?.code?.startsWith('INVESTIGATION_') || error?.code === 'INVALID_INVESTIGATION') return { status: error.code === 'INVESTIGATION_CONFLICT' ? 409 : 400, json: { error: error.message, code: error.code } }
        if (error?.name === 'ZodError') return { status: 400, json: { error: '调查内容格式或长度不正确', code: 'INVALID_INVESTIGATION' } }
        if (error instanceof ApiError) {
          return Response.json({ ok: false, error: { code: 'bad-request', message: error.message, details: {} } },
            { status: error.status })
        }
        throw error
      }
    },
  })
  connection.fetch.register({
    path: '/api/prts-corpus/archive/search', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      const signal = AbortSignal.any([request.signal, lifetime.signal])
      try {
        const body = await readFetchJson(new Request(request, { signal }))
        const result = await api.call('POST', '/api/prts-corpus/archive/search', body, { signal })
        return Response.json(result.json, { status: result.status })
      } catch (error) {
        if (signal.aborted || error?.code === 'CANCELLED') return new Response(null, { status: 499 })
        if (error?.code?.startsWith('INVESTIGATION_') || error?.code === 'INVALID_INVESTIGATION') return { status: error.code === 'INVESTIGATION_CONFLICT' ? 409 : 400, json: { error: error.message, code: error.code } }
        if (error?.name === 'ZodError') return { status: 400, json: { error: '调查内容格式或长度不正确', code: 'INVALID_INVESTIGATION' } }
        if (error instanceof ApiError) return Response.json({ error: error.message }, { status: error.status })
        ctx.logger?.warn?.(`prts-corpus archive.search 失败：${error?.stack ?? error}`)
        return Response.json({ error: '资料检索失败，详情见宿主日志' }, { status: 500 })
      }
    },
  })
  connection.fetch.register({
    path: '/api/prts-corpus/ui-skin.json', methods: ['GET', 'HEAD'], requestBody: 'buffered',
    async fetch(request) {
      const response = Response.json({ uiSkin: shared.effective().uiSkin }, { headers: { 'cache-control': 'no-store' } })
      return request.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response
    },
  })
  for (const [name, target] of Object.entries(SKIN_STYLESHEETS)) {
    connection.fetch.register({
      path: `/api/prts-corpus/skins/${name}`, methods: ['GET', 'HEAD'], requestBody: 'buffered',
      fetch: (request) => fetchStaticAsset(request, target, { signal: lifetime.signal, textAsset: true,
        mime: 'text/css; charset=utf-8', cacheControl: 'no-cache' }),
    })
  }
  for (const relative of ENDFIELD_MAP_ASSETS) {
    const target = join(ENDFIELD_MAP_ROOT, relative)
    connection.fetch.register({
      path: `/api/prts-corpus/endfield-map/${relative}`, methods: ['GET', 'HEAD'], requestBody: 'buffered',
      fetch: (request) => fetchStaticAsset(request, target, { signal: lifetime.signal,
        textAsset: /\.(js|json)$/.test(target),
        mime: ENDFIELD_MAP_MIME[extname(target)],
        cacheControl: relative === 'map.js' ? 'no-cache' : 'public, max-age=31536000, immutable' }),
    })
  }
  for (const [relative, mime] of Object.entries(RHINE_ASSETS)) {
    connection.fetch.register({
      path: `/api/prts-corpus/rhine/${relative}`, methods: ['GET', 'HEAD'], requestBody: 'buffered',
      fetch: (request) => fetchStaticAsset(request, join(RHINE_ROOT, relative), {
        signal: lifetime.signal, textAsset: false, rhineAsset: true, mime, cacheControl: 'no-cache' }),
    })
  }
  for (const [relative, mime] of Object.entries(PANEL_ASSETS)) {
    connection.fetch.register({
      path: `/api/prts-corpus/panel/${relative}`, methods: ['GET', 'HEAD'], requestBody: 'buffered',
      fetch: (request) => fetchStaticAsset(request, join(PANEL_ROOT, relative), {
        signal: lifetime.signal, textAsset: false, assetRoot: PANEL_ROOT, mime, cacheControl: 'no-cache' }),
    })
  }
  ctx.inject(['connection', 'webServer'], (webCtx) => {
    // Older Portable clients use this RPC channel and the unprefixed asset paths.
    applyWebAssets(webCtx, shared)
    try {
      webCtx.connection.rpc.handle('/prts-corpus', call, { authority: 'loopback' })
    } catch (error) {
      // Some carrier-neutral Connection providers cannot resolve the legacy channel's Web dependency.
      if (error?.message !== 'cannot get property "webServer" without inject') throw error
      webCtx.logger?.info?.('prts-corpus: 宿主旧 RPC 通道不可用，设置与资源使用共享 Fetch 通道')
    }
  })
  ctx.logger?.info?.('prts-corpus: settings and assets mounted on /api/prts-corpus')
  return true
}

function applyWebAssets(ctx, shared) {
  const webServer = ctx.webServer
  const registerAsset = (route) => webServer.register({
    ...route,
    handler: (req, res, peer) => {
      // A WebServer that admits routes itself passes the admitted Peer; DSH 0.2.3's
      // Connection also rejects a second admit from this scope. Older carriers pass
      // no Peer, so match /api admission here; providers without admit keep their
      // static-asset behavior.
      if (peer !== undefined) return route.handler(req, res)
      const admission = ctx.connection.admit?.(req)
      if (admission && 'rejection' in admission) {
        res.writeHead(admission.rejection); res.end(); return
      }
      return route.handler(req, res)
    },
  })
  ctx.effect(() => {
    const disposeSkin = registerAsset({
      kind: 'exact', path: '/prts-corpus/ui-skin.json',
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405); res.end(); return
        }
        const body = Buffer.from(JSON.stringify({ uiSkin: shared.effective().uiSkin }))
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(req.method === 'HEAD' ? undefined : body)
      },
    })
    const disposeAgentSkin = registerAsset({
      kind: 'exact', path: '/prts-corpus/skins/prts-agent.css',
      handler: (req, res) => serveSkinStylesheet(req, res, 'prts-agent.css'),
    })
    const disposeCommonSkin = registerAsset({
      kind: 'exact', path: '/prts-corpus/skins/common.css',
      handler: (req, res) => serveSkinStylesheet(req, res, 'common.css'),
    })
    const disposeAicSkin = registerAsset({
      kind: 'exact', path: '/prts-corpus/skins/endfield-aic.css',
      handler: (req, res) => serveSkinStylesheet(req, res, 'endfield-aic.css'),
    })
    const disposeRhineSkin = registerAsset({
      kind: 'exact', path: '/prts-corpus/skins/rhine-lab.css',
      handler: (req, res) => serveSkinStylesheet(req, res, 'rhine-lab.css'),
    })
    const disposeRhineAssets = Object.keys(RHINE_ASSETS).map((relative) => registerAsset({
      kind: 'exact', path: `/prts-corpus/rhine/${relative}`,
      handler: (req, res) => serveRhineAsset(req, res, relative),
    }))
    const disposeBundle = registerAsset({
      kind: 'prefix', path: '/prts-corpus/endfield-map',
      handler: (req, res) => serveEndfieldMapAsset(req, res, '/prts-corpus/endfield-map'),
    })
    const disposeResources = registerAsset({
      kind: 'prefix', path: '/webmap3d/resources',
      handler: (req, res) => serveEndfieldMapAsset(req, res, '/webmap3d'),
    })
    return () => {
      disposeResources()
      disposeBundle()
      for (const dispose of disposeRhineAssets) dispose()
      disposeRhineSkin()
      disposeAicSkin()
      disposeCommonSkin()
      disposeAgentSkin()
      disposeSkin()
    }
  }, 'prts-corpus: skin and Endfield map assets')
}
