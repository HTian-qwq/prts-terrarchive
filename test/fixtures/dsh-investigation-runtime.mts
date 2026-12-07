/** Exercise PRTS against the selected checkout's actual scoped tools, web tools and domain storage. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Storage from '@deepseek-ai/dsh-storage'
import Skills from '@deepseek-ai/dsh-skill'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { executeTool, selectNativeToolRoot, toolList } from './dsh-tools-compat.mts'

const [pluginRoot, dshRoot] = process.argv.slice(2)
const fromHost = (path: string) => import(pathToFileURL(join(dshRoot, path)).href)
const fromPlugin = (path: string) => import(pathToFileURL(join(pluginRoot, path)).href)
const { MemoryStorageBackend } = await fromHost('packages/storage/storage-domain/tests/helpers/memory-backend.ts')
const { applyWebFetchTool } = await fromHost('packages/web/tool-web/src/fetch.ts')
const { applyWebSearchTool } = await fromHost('packages/web/tool-web/src/search.ts')
const { acquireInvestigationStore, createInvestigationStore } = await fromPlugin('src/investigation-store.js')
const { mountInvestigationTools } = await fromPlugin('src/investigation-tools.js')
const { mountWebGuidance } = await fromPlugin('src/web-guidance.js')
const { apply: applySkills } = await fromPlugin('src/skill.js')
const home = await mkdtemp(join(tmpdir(), 'prts-investigation-runtime-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
const root = new Context()
const agent = { session: { id: 'dsh-runtime-test', append() {}, requestContext: () => undefined }, id: 'dsh-runtime-test', model: { current: () => ({ provider: 'fixture', model: 'fixture' }) } }
const url = 'https://fixture.invalid/page'
const BOARD_TOOLS = ['investigation_get', 'investigation_open', 'investigation_stage', 'investigation_update', 'cite_sources', 'investigation_publish']
let searchFails = false
let serial = 0
let hostHandle, agentHandle, scope
const boardTools = (scopeKey: object) => toolList(root, scopeKey).map(tool => tool.name).filter(name => BOARD_TOOLS.includes(name))
const contexts = async (scopeKey: object) => (await root.systemPrompt.assemble({ scope: scopeKey })).contexts
try {
  await root.plugin(SystemPrompt)
  await root.plugin(Tools)
  await root.plugin(Skills)
  await root.plugin(SessionProjectionRegistry)
  await root.plugin(Storage)
  root.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(root, { backend: 'memory', routes: {} })
  root.storage.mount('domain', facility)
  root.provide('storageDomain', facility)
  // DSH 0.2.3's web tools add themselves per live Agent once its provider's route is ready.
  root.provide('agents', { list: () => [agent], get: (id: string) => id === agent.id ? agent : undefined, turnBoundaryOf: () => ({}) })
  await selectNativeToolRoot(root)
  // A board saved before this process started; its user notice must reach the first turn.
  const previous = createInvestigationStore(facility)
  await previous.createUserBoard('dsh-runtime-test', { mutation_id: 'cold-board', title: '重启前保存的调查板' })
  await previous.close()
  root.provide('web', {
    searchReady: async () => true,
    fetchReady: async () => true,
    async search() {
      if (searchFails) throw Object.assign(new Error('DeepSeek search has no API key'), { code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      return { sources: [{ url, title: '测试网页', snippet: '检索摘要' }], truncated: false }
    },
    async fetch() {
      return { url, statusCode: 200, truncated: false, body: { kind: 'html', content:
        '<h1>可见标题</h1><p>已交付的开头</p><div hidden>隐藏内容不可引用</div>' + '<p>正常文字</p>'.repeat(300) + '<p>未交付的尾部</p>' } }
    },
  })
  await root.plugin({ inject: ['storageDomain'], apply(ctx) { hostHandle = acquireInvestigationStore(ctx.storageDomain); ctx.effect(() => hostHandle.release) } }).await()
  await root.plugin({ inject: ['tools', 'systemPrompt', 'storageDomain', 'web', 'agents'], apply(ctx) { scope = createScope(ctx, agent) } }).await()
  assert(scope, 'the Agent scope mounts once its services are available')
  await scope.ctx.plugin({ inject: ['tools', 'systemPrompt', 'storageDomain', 'web', 'agents'], apply(ctx) {
    agentHandle = acquireInvestigationStore(ctx.storageDomain)
    ctx.effect(() => agentHandle.release)
    mountInvestigationTools(ctx, agentHandle.service)
    mountWebGuidance(ctx)
    const fetchTools = applyWebFetchTool(ctx, 1000, 600)
    applyWebSearchTool(ctx, 10, 4, 1000, 1000, (scopeKey: object) => fetchTools?.get?.('web_fetch', scopeKey) !== undefined)
  } }).await()
  await scope.ctx.plugin({ inject: ['skills'], apply: applySkills }).await()
  assert.equal(hostHandle.service, agentHandle.service, 'Host and Agent share a single open-domain owner')
  const store = hostHandle.service
  for (let n = 0; n < 100 && !toolList(root, agent).some(tool => tool.name === 'web_fetch'); n++) await delay(10)
  const execute = (name: string, args: object) => executeTool(root, { name, arguments: args, callId: `call-${++serial}`, agent, signal: new AbortController().signal })
  const success = async (name: string, args: object) => { const result = await execute(name, args); assert.equal(result?.isError, false, JSON.stringify(result)); return result }

  // Board tools and both skills are default tools in every skin.
  assert.deepEqual(boardTools(agent).sort(), [...BOARD_TOOLS].sort())
  assert(await root.skills.get('prts-retrieval', { scope: agent }))
  assert(await root.skills.get('prts-investigation', { scope: agent }))
  root.emit(scopeTarget(root, agent), 'agent/inbox/claimed', { agent, turn: 1, message: {} })
  // DSH assembles contexts before agent/pre-step, including on the first cold turn.
  const firstContext = (await contexts(agent)).find(entry => entry.name === 'prts-terrarchive:investigations')?.text
  assert.match(firstContext || '', /重启前保存的调查板/)
  assert.match(firstContext || '', /"pending_count":1/)
  const opened = await success('investigation_open', { mode: 'new', title: 'DSH 原生回归', objective: '核对接口', reason: '测试' })
  const binding = opened.value
  await success('web_search', { queries: ['fixture'] })
  assert.equal((await store.read(agent.session.id, { section: 'rack' })).total, 1)
  const fetched = await success('web_fetch', { url })
  assert(Object.isFrozen(fetched)); assert(Object.isFrozen(fetched.value))
  const text = fetched.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  assert(text.includes('已交付的开头')); assert(!text.includes('隐藏内容不可引用')); assert(!text.includes('未交付的尾部'))
  assert.equal(fetched.meta.truncated, true)
  // A web source is named by its URL; the stored receipt is exactly the delivered text.
  const receipt = (await store.read(agent.session.id, { section: 'source', source_id: url })).source
  assert.equal(receipt.content, text); assert.equal(receipt.contentTruncated, true)
  assert.equal(receipt.agentReceived, true); assert.equal(receipt.agentRead, true)
  const saved = await success('investigation_update', { board_id: binding.board_id, expected_revision: 0, clues: [{ client_key: 'one', title: '已核验', sources: [{ source_id: url, quote: '已交付的开头' }] }] })
  const denied = await execute('investigation_update', { board_id: binding.board_id, expected_revision: saved.value.revision, clues: [{ title: '不可见', sources: [{ source_id: url, quote: '未交付的尾部' }] }] })
  assert.equal(denied.isError, true)
  assert.match(JSON.stringify(denied.content), /摘录不在/)
  const recalled = await success('investigation_get', { section: 'source', source_id: url })
  assert(!JSON.stringify(recalled.content).includes('"_review"'))
  searchFails = true
  const failed = await execute('web_search', { queries: ['fixture'] }); assert.equal(failed.isError, true)
  assert(JSON.stringify(await contexts(agent)).includes('WEB_PROVIDER_CREDENTIAL_MISSING'))
  assert(!JSON.stringify(await contexts({ session: { id: 'other' } })).includes('WEB_PROVIDER_CREDENTIAL_MISSING'))
  searchFails = false; await success('web_search', { queries: ['fixture'] })
  assert(!JSON.stringify(await contexts(agent)).includes('WEB_PROVIDER_CREDENTIAL_MISSING'))
  assert.equal((await store.read('other', { section: 'rack' })).total, 0)
  const resumed = await success('investigation_get', { board_id: binding.board_id, section: 'clues' })
  assert.equal(resumed.value.clues.length, 1)
  assert.equal(resumed.value.board_id, binding.board_id)
  assert.match(JSON.stringify(await contexts(agent)), /DSH 原生回归/)
  await scope.dispose(); scope = undefined
  assert.deepEqual(boardTools(agent), [])
  assert.equal((await store.read(agent.session.id, { section: 'rack' })).total, 1, 'Host keeps the archive after the Agent unloads')
  console.log('DSH native investigation compatibility passed: scoped tools, frozen results, exact web delivery, quotes, context, storage, disposal')
} finally {
  await scope?.dispose()
  await root.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
}
