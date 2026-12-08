// Mounts the built sidebar workbench (lib/panel) in a real browser with a scripted API and checks
// the header line, the board list request and the refresh on the store's first write.
// Run: PRTS_PLAYWRIGHT_MODULE=<playwright entry> node test/workbench-panel-browser.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium, rhineBrowserOptions } from './helpers/rhine-browser-env.mjs'

const js = await readFile(new URL('../lib/panel/panel.js', import.meta.url), 'utf8')
const css = await readFile(new URL('../lib/panel/panel.css', import.meta.url), 'utf8')
const browser = await chromium.launch(rhineBrowserOptions)
try {
  const page = await browser.newPage()
  await page.setContent(`<style>${css}</style><div id="host" style="width:420px;height:700px"></div>`)
  await page.addScriptTag({ content: js })
  await page.evaluate(() => {
    const state = window.state = { seq: 0, boards: [], calls: [], waiters: [], failGets: 0, nextCursor: null }
    window.bump = () => { state.seq++; for (const wake of state.waiters.splice(0)) wake() }
    const api = async (endpoint, payload) => {
      state.calls.push([endpoint, structuredClone(payload)])
      if (endpoint === 'investigation.watch') {
        if (state.seq <= payload.after) await new Promise(resolve => state.waiters.push(resolve))
        return { commitSeq: state.seq }
      }
      if (state.failGets > 0) { state.failGets--; throw new Error('网络中断') }
      return { commitSeq: state.seq, boards: structuredClone(state.boards), citations: [], nextCursor: state.nextCursor }
    }
    const snapshot = { sessionId: 's', running: true, phase: 'searching', investigationId: 'turn:3', question: '塔露拉在切城事件中\n为什么会变？', sources: [], turnSources: [], operations: [], toolCalls: [] }
    window.snapshot = snapshot
    window.handle = window.__PRTS_PANEL__.mountWorkbenchPage(document.getElementById('host'), { api, sessionId: 's', snapshot, openReader() {} })
  })
  const header = () => page.locator('.prts-workbench-question').innerText()
  await page.waitForFunction(() => window.state.calls.some(([name]) => name === 'investigation.watch'))
  assert.match(await header(), /本轮问题\s*塔露拉在切城事件中 为什么会变？/, 'before any board is in use the header shows the question')
  const listing = await page.evaluate(() => window.state.calls.find(([name]) => name === 'investigation.get')[1])
  assert.deepEqual(listing, { session_id: 's', limit: 128 })
  // The store's very first commit (0 → 1) must refresh the page.
  await page.evaluate(() => {
    window.state.boards = [{ id: 'B-1', title: '塔露拉', objective: '查清塔露拉性格转变的原因与时间点', clueCount: 0, reportVersion: 0, reportStale: false, pendingEvidenceCount: 0,
      updatedAt: 't', run: { status: 'running', turnId: '3' }, inThisSession: true, sessionCount: 1 },
    { id: 'B-2', title: '别的会话的板', objective: '无关目标', clueCount: 4, reportVersion: 0, reportStale: false, pendingEvidenceCount: 0, updatedAt: 't', run: null, inThisSession: false, sessionCount: 1 }]
    window.bump()
  })
  await page.waitForFunction(() => document.querySelector('.prts-workbench-question')?.textContent.includes('调查目标'), null, { timeout: 5000 })
  assert.match(await header(), /调查目标\s*查清塔露拉性格转变的原因与时间点/)
  // A later turn that does not use the board falls back to its own question.
  await page.evaluate(() => window.handle.setSnapshot({ ...window.snapshot, investigationId: 'turn:4', question: '谢谢' }))
  assert.match(await header(), /本轮问题\s*谢谢/)
  await page.locator('[data-view="boards"]').click()
  assert.equal(await page.locator('.prts-board-card').count(), 2)
  await page.locator('[data-view="turn"]').click()

  // A long question is cut by code point: an emoji on the cut is never split into a lone surrogate.
  const long = `${'问'.repeat(159)}😀${'尾'.repeat(40)}`
  await page.evaluate(question => window.handle.setSnapshot({ ...window.snapshot, investigationId: 'turn:5', question }), long)
  const shown = await page.locator('.prts-wb-goal').textContent()
  assert.equal(shown, `${'问'.repeat(159)}😀…`)
  assert.equal(await page.locator('.prts-wb-goal').getAttribute('title'), long)

  // A long objective is clamped like the question, with the full text on hover.
  const objective = '目标'.repeat(600)
  await page.evaluate(objective => {
    window.state.boards[0] = { ...window.state.boards[0], objective, run: { status: 'running', turnId: '5' } }
    window.bump()
  }, objective)
  await page.waitForFunction(() => document.querySelector('.prts-wb-goal-label')?.textContent === '调查目标', null, { timeout: 5000 })
  const goal = page.locator('.prts-wb-goal')
  assert.equal(await goal.getAttribute('title'), objective)
  const box = await page.locator('.prts-workbench-question').boundingBox()
  assert(box && box.height < 120, `the header stays compact with a 1200-character objective (height ${box?.height})`)

  // A listing that fails is retried on its own; the watch does not skip past the change it missed.
  await page.evaluate(() => {
    window.state.failGets = 1
    window.state.boards[0] = { ...window.state.boards[0], objective: '重试后应看到的目标' }
    window.bump()
  })
  await page.waitForFunction(() => document.querySelector('.prts-wb-goal')?.textContent === '重试后应看到的目标', null, { timeout: 12000 })

  // A library longer than one listing says so instead of silently dropping boards.
  await page.evaluate(() => { window.state.nextCursor = 128; window.bump() })
  await page.locator('[data-view="boards"]').click()
  await page.waitForFunction(() => document.querySelector('.prts-wb-more')?.textContent === '仅列出最近更新的 2 块调查板', null, { timeout: 5000 })
  console.log('workbench panel: OK')
} finally { await browser.close() }
