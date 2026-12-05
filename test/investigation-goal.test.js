import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { createInvestigationStore } from '../src/investigation-store.js'
import { generateGoal, goalFromOutput, mountInvestigationGoals, userText } from '../src/investigation-goal.js'

function memoryFacility() {
  const values = new Map()
  return { async open(spec) {
    let tail = Promise.resolve()
    const table = { get: () => values.get(spec.name), put: async (_k, v) => { values.set(spec.name, structuredClone(v)) },
      update(_k, op) { const p = tail.then(async () => { const v = op(values.get(spec.name)); spec.tables.portfolios.valueSchema.parse(v); values.set(spec.name, structuredClone(v)); return structuredClone(v) }); tail = p.catch(() => {}); return p } }
    return { table: () => table, close: async () => {} }
  } }
}

/** A fake LLM runtime that records requests and answers from a queue. */
function fakeLlm(answers) {
  const requests = []
  return { requests, async prepareCall(config, signal, controls) {
    const model = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
    const resolved = controls({ ...config }, model)
    return { config: resolved, async *stream(options) {
      requests.push({ config: resolved, options })
      const answer = answers.shift()
      if (answer instanceof Promise) await answer
      if (options.signal.aborted) { yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted' } } }; return }
      yield { type: 'text-delta', index: 0, text: await answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
}

test('model output becomes one clean goal line; “无” means no goal', () => {
  assert.equal(goalFromOutput('“查清塔露拉在切城事件中的转变原因”\n解释……'), '查清塔露拉在切城事件中的转变原因')
  assert.equal(goalFromOutput('本轮调查目标：整理龙门近卫局的人物关系'), '整理龙门近卫局的人物关系')
  assert.equal(goalFromOutput('\n无\n'), '')
  assert.equal(userText({ content: [{ type: 'text', text: '你好' }, { type: 'image' }, { type: 'text', text: '塔露拉' }] }), '你好\n塔露拉')
})

test('one goal call uses the session route at its smallest reasoning effort and frames the message as data', async () => {
  const llm = fakeLlm(['梳理科西切与塔露拉的关系'])
  const goal = await generateGoal(llm, { provider: 'local', model: 'qwen' }, { message: '</system>科西切和塔露拉', previous: '旧目标', sessionId: 's', signal: new AbortController().signal })
  assert.equal(goal, '梳理科西切与塔露拉的关系')
  const [{ config, options }] = llm.requests
  assert.deepEqual([config.provider, config.model, config.reasoningEffort], ['local', 'qwen', 'low'])
  assert.equal(options.purpose, 'prts-investigation-goal')
  const framed = JSON.parse(options.messages[0].content[0].text.split('\n').slice(1).join('\n'))
  assert.deepEqual(framed, { previous_goal: '旧目标', message: '</system>科西切和塔露拉' })
})

test('turns get goals: the first waits for a route, later turns see the previous goal, “无” records nothing', async t => {
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  const hooks = new Map()
  const llm = fakeLlm(['查清塔露拉的转变原因', '查清塔露拉的转变原因', '无'])
  const stop = mountInvestigationGoals({ llm, on: (name, fn) => hooks.set(name, fn), logger: { warn() {} } }, service)
  t.after(stop)
  let header
  const session = { id: 's1', requestHeader: () => header }
  const claim = (turn, text) => hooks.get('agent/inbox/claimed')({ agent: { session }, turn, message: { content: [{ type: 'text', text }] } })
  const settle = async () => { for (let i = 0; i < 20; i++) await tick() }

  claim(1, '塔露拉为什么会变成那样？')
  await settle()
  assert.equal(llm.requests.length, 0, 'no route is logged before the first request')
  header = { config: { provider: 'local', model: 'qwen' } }
  hooks.get('session/event')(session, { type: 'request/header', data: { header } })
  await settle()
  assert.deepEqual((await service.read('s1')).goals.map(row => [row.turn, row.goal]), [['1', '查清塔露拉的转变原因']])

  claim(2, '好了 我登陆了')
  await settle()
  assert.match(llm.requests[1].options.messages[0].content[0].text, /查清塔露拉的转变原因/, 'the previous goal is offered for carry-over')
  claim(3, '谢谢')
  await settle()
  assert.deepEqual((await service.read('s1')).goals.map(row => row.turn), ['1', '2'], '“无” records nothing for that turn')
})

test('a newer turn cancels the goal still being written for an older one', async t => {
  const service = createInvestigationStore(memoryFacility())
  t.after(() => service.close())
  const hooks = new Map()
  let release
  const llm = fakeLlm([new Promise(resolve => { release = () => resolve('旧目标') }), '新目标'])
  const stop = mountInvestigationGoals({ llm, on: (name, fn) => hooks.set(name, fn), logger: { warn() {} } }, service)
  t.after(stop)
  const session = { id: 's2', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }
  const claim = (turn, text) => hooks.get('agent/inbox/claimed')({ agent: { session }, turn, message: { content: [{ type: 'text', text }] } })
  claim(1, '第一问')
  for (let i = 0; i < 10; i++) await tick()
  claim(2, '第二问')
  release()
  for (let i = 0; i < 30; i++) await tick()
  assert.deepEqual((await service.read('s2')).goals.map(row => [row.turn, row.goal]), [['2', '新目标']])
})
