import test from 'node:test'
import assert from 'node:assert/strict'
import { installArchivePtcReceipts } from '../src/archive-presentation.js'

const DATA_VERSION = 'a'.repeat(64)

function harness() {
  const listeners = {}
  const ctx = { on: (name, fn) => { listeners[name] = fn }, effect() {} }
  assert.equal(installArchivePtcReceipts(ctx, () => null), true)
  const agent = {}
  const value = { presentation: { kind: 'prts-archive-sources-v1', data_version: DATA_VERSION,
    sources: [{ id: 'local:1', title: '资料', origin: 'local', state: 'found' }] } }
  /** Settle one nested corpus_search, then the bridge's log hook for the same sub-call. */
  const dispatch = async ({ parent, outerToken }) => {
    listeners['tools/result']({ name: 'corpus_search', callId: 'sub-1', agent, parent, arguments: {} },
      { isError: false, value })
    return listeners['tools/ptc-dispatch-log']({ agent, name: 'corpus_search', subCallId: 'sub-1', isError: false,
      exec: { token: outerToken, callId: 'outer' } }, async () => [{ type: 'text', text: 'ok' }])
  }
  return { dispatch }
}

const receipts = content => content.filter(block => block.type === 'prts-archive-receipt')

test('PTC receipts bind DSH 0.2.3 parents ({ token, environment }) to their run_code call', async () => {
  const { dispatch } = harness()
  const token = Symbol('outer')
  const content = await dispatch({ parent: { token, environment: undefined }, outerToken: token })
  assert.equal(receipts(content).length, 1)
  assert.equal(receipts(content)[0].parentCallId, 'outer')
  assert.equal(receipts(content)[0].meta.sources[0].title, '资料')
})

test('PTC receipts still bind earlier hosts whose parent is the token itself', async () => {
  const { dispatch } = harness()
  const token = Symbol('outer')
  assert.equal(receipts(await dispatch({ parent: token, outerToken: token })).length, 1)
})

test('a sub-call from another run_code execution gets no receipt', async () => {
  const { dispatch } = harness()
  const content = await dispatch({ parent: { token: Symbol('a'), environment: undefined }, outerToken: Symbol('b') })
  assert.deepEqual(receipts(content), [])
})
