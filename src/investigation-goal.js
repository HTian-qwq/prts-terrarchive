/**
 * Writes a one-line investigation goal for each PRTS turn with one small auxiliary model call on
 * the session's own route, for the workbench header. The goal is UI data only: it is stored with
 * the session's investigation portfolio and never enters the Agent's requests.
 */

const SYSTEM_PROMPT = [
  '你为《明日方舟》《明日方舟：终末地》资料调查助手的界面写「本轮调查目标」：一句中文陈述句，说明这一轮要查清什么，不超过 40 个汉字。',
  '按以下顺序判断：',
  '1. 本轮消息提出了任何资料问题（包括追问、换个角度、补充要求）：为本轮写目标，追问时可结合此前目标的主题。',
  '2. 本轮消息只是寒暄、确认、催促（例如“好了”“谢谢”“继续”“我登录了”）：原样输出此前目标。',
  '3. 本轮消息没有资料问题，且没有此前目标：只输出“无”。',
  '示例：此前目标“查清塔露拉在切城事件中性格转变的原因”，消息“那科西切最早是什么时候出现的？” → 查清科西切在剧情中最早出现的时间与场景',
  '只输出目标本身：不要引号、前缀、解释或 Markdown。',
].join('\n')

export const GOAL_DEFAULTS = Object.freeze({ maxInputChars: 4000, maxOutputTokens: 400, timeoutMs: 30000 })

/** Text of a logged user message: its text blocks joined. */
export function userText(message) {
  return (message?.content || []).filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n').trim()
}

/** The first non-empty output line, without quotes or a "目标：" prefix; '' for “无”. */
export function goalFromOutput(text) {
  const line = String(text || '').split(/\r?\n/u).map(item => item.trim()).find(Boolean) || ''
  const goal = line.replace(/^(?:本轮)?(?:调查)?目标[:：]\s*/u, '').replace(/^["'“‘「『*]+|["'”’」』*]+$/gu, '').trim()
  return goal === '无' ? '' : goal.slice(0, 200)
}

/**
 * Generate one goal. `llm` is the host LLM runtime; `route` is the session's logged
 * { provider, model }. Resolves to '' when the model says there is no research goal.
 */
export async function generateGoal(llm, route, { message, previous = '', sessionId, signal, limits = GOAL_DEFAULTS }) {
  const input = JSON.stringify({ previous_goal: previous || null, message: message.slice(0, limits.maxInputChars) })
  const call = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: limits.maxOutputTokens }, signal,
    // The smallest reasoning effort the route supports keeps the call short on reasoning models.
    (controls, model) => {
      const effort = model?.reasoning?.efforts?.[0]?.id
      return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
    })
  const messages = [{ id: `prts-goal-${Date.now().toString(36)}`, role: 'user', content: [{ type: 'text', text: `本轮信息（JSON）：\n${input}` }],
    source: { kind: 'prts-terrarchive-investigation-goal' } }]
  let text = ''
  for await (const chunk of call.stream({ ...call.config, messages, system: SYSTEM_PROMPT, sessionId, purpose: 'prts-investigation-goal', signal })) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
      throw new Error(chunk.reason.failure?.message || '调查目标生成失败')
    }
  }
  return goalFromOutput(text)
}

/**
 * Hooks turn admission in the PRTS preset scope. The first turn has no logged route yet, so it
 * waits for the session's first request header. One generation runs per session at a time; a
 * newer turn cancels an older one.
 */
export function mountInvestigationGoals(ctx, service, { limits = GOAL_DEFAULTS } = {}) {
  const running = new Map()
  const waiting = new Map()
  const warn = error => ctx.logger?.warn?.(`调查目标：${error?.message || error}`)
  const start = (session, turn, message, route) => {
    running.get(session.id)?.abort()
    const controller = new AbortController()
    running.set(session.id, controller)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(limits.timeoutMs)])
    void (async () => {
      await service.prepare(session.id)
      const previous = service.latestGoal(session.id) || ''
      const goal = await generateGoal(ctx.llm, route, { message, previous, sessionId: session.id, signal, limits })
      if (goal && !controller.signal.aborted) await service.setGoal(session.id, turn, goal)
    })().catch(error => { if (!controller.signal.aborted) warn(error) })
      .finally(() => { if (running.get(session.id) === controller) running.delete(session.id) })
  }
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const session = agent?.session
    const text = userText(message)
    if (!session?.id || !text || !ctx.llm) return
    const route = session.requestHeader?.()?.config
    if (route?.provider && route?.model) start(session, turn, text, route)
    else waiting.set(session.id, { session, turn, text })
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'request/header') return
    const pending = waiting.get(session.id)
    const route = event.data?.header?.config
    if (!pending || !route?.provider || !route?.model) return
    waiting.delete(session.id)
    start(pending.session, pending.turn, pending.text, route)
  })
  const stop = () => { for (const controller of running.values()) controller.abort(); running.clear(); waiting.clear() }
  ctx.effect?.(() => stop, 'prts: investigation goals')
  return stop
}
