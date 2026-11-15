import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { I18N_PARAMETERS, I18N_OUTPUT_SCHEMA } from '../src/i18n.js'

const schema = JSON.parse(readFileSync(
  new URL('../contracts/corpus_tools_v1.schema.json', import.meta.url), 'utf8'))

test('官方多语言工具的发布契约与实际注册参数一致', () => {
  const i18n = JSON.parse(readFileSync(new URL('../contracts/corpus_i18n_v1.schema.json', import.meta.url), 'utf8'))
  assert.deepEqual(i18n.$defs.request, I18N_PARAMETERS)
  assert.deepEqual(i18n.$defs.response, I18N_OUTPUT_SCHEMA)
})

test('corpus_search 契约允许零命中建议字段', () => {
  const response = schema.$defs.corpusSearchOkResponse
  const suggestions = response.properties?.suggestions
  assert.ok(suggestions, '契约必须声明 suggestions，否则宿主校验会把提示字段判为非法')
  assert.equal(suggestions.type, 'array')
  assert.equal(suggestions.items.additionalProperties, false)
  assert.deepEqual(suggestions.items.required, ['term', 'canonical', 'alias', 'kind'])
})

test('corpus_search 契约允许别名识别记录', () => {
  const response = schema.$defs.corpusSearchOkResponse
  const resolution = response.properties?.entity_resolution
  assert.ok(resolution, '契约必须声明 entity_resolution，否则宿主校验会拒绝该字段')
  assert.equal(resolution.additionalProperties, false)
  const change = schema.$defs.entityResolutionChange
  assert.deepEqual(change.required, ['input', 'canonical', 'matched_alias'])
})

function resolveLocalRef(root, ref) {
  if (!ref.startsWith('#/')) return undefined
  return ref.slice(2).split('/').reduce((value, rawPart) => {
    const part = rawPart.replaceAll('~1', '/').replaceAll('~0', '~')
    return value?.[part]
  }, root)
}

test('正式工具 contract 的所有本地 $ref 均可解析', () => {
  const pending = [schema]
  while (pending.length) {
    const value = pending.pop()
    if (!value || typeof value !== 'object') continue
    if (typeof value.$ref === 'string' && value.$ref.startsWith('#/')) {
      assert.notEqual(resolveLocalRef(schema, value.$ref), undefined,
        `无法解析本地 schema 引用 ${value.$ref}`)
    }
    pending.push(...Object.values(value))
  }
})

test('自然搜索锚点在请求与响应 contract 中完整绑定 data_version', () => {
  const anchor = schema.$defs.searchPageAnchor
  assert.deepEqual(anchor.required, ['data_version', 'resource_type', 'title', 'position'])
  assert.equal(anchor.additionalProperties, false)
  assert.equal(anchor.properties.data_version.$ref, '#/$defs/sha256')
  assert.equal(anchor.properties.position.minimum, 0)
  assert.equal(anchor.properties.position.maximum, Number.MAX_SAFE_INTEGER)
  assert.equal(schema.$defs.corpusSearchRequest.properties.after.$ref,
    '#/$defs/searchPageAnchor')
  assert.equal(schema.$defs.searchPageInfo.properties.next_after.oneOf[0].$ref,
    '#/$defs/searchPageAnchor')
  assert.ok(schema.$defs.toolError.properties.code.enum.includes('PAGE_ANCHOR_VERSION_MISMATCH'))
})

test('联合读取 contract 覆盖终末地引用、资料摘要与合集位置', () => {
  const sourcePattern = new RegExp(schema.$defs.sourceRef.pattern, 'u')
  assert.equal(sourcePattern.test('prts:endfield:story/dialogue%2Ftest:L12'), true)
  assert.equal(sourcePattern.test('prts:arknights:story/test:L1'), true)
  assert.ok(schema.$defs.lineEntry.properties.line_type.enum.includes('archive'))
  assert.ok(schema.$defs.lineEntry.properties.line_type.enum.includes('voice'))
  for (const field of ['document_uid', 'game', 'resource_type', 'content_type',
    'collection_name', 'collection_type', 'entity_id']) {
    assert.ok(schema.$defs.documentSummary.required.includes(field), field)
    assert.ok(schema.$defs.documentSummary.properties[field], field)
  }
  assert.ok(schema.$defs.readSelection.oneOf.some((selection) =>
    selection.properties?.mode?.const === 'collection'
      && selection.properties?.start_position?.minimum === 1))
  assert.ok(schema.$defs.corpusReadOkResponse.properties.stream)
})
