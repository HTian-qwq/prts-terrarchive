#!/usr/bin/env node
/**
 * Build resources/arknights-story-review.json from ArknightsGameData's story_review_table:
 * the release time and entry type of every main chapter, SideStory and 故事集, which the
 * corpus does not carry. Usage: node bin/build-arknights-story-review.mjs <ArknightsGameData dir>
 */
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = resolve(process.argv[2] || '')
if (!process.argv[2]) {
  console.error('usage: build-arknights-story-review.mjs <ArknightsGameData dir>')
  process.exit(2)
}
const table = JSON.parse(await readFile(join(source, 'zh_CN/gamedata/excel/story_review_table.json'), 'utf8'))
let commit = ''
try { commit = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } catch { /* not a git checkout */ }

const TYPES = { MAIN_STORY: 'main', ACTIVITY_STORY: 'side', MINI_STORY: 'mini' }
const time = value => Number.isInteger(value) && value > 0 && value < 4_000_000_000 ? value : null
const entries = {}
for (const [id, row] of Object.entries(table)) {
  const type = TYPES[row.actType] || 'other'
  const start = time(row.startTime) ?? time(row.startShowTime)
  entries[id] = { name: String(row.name || ''), type, ...(start ? { start } : {}) }
}
const output = {
  schema_version: 1,
  source: 'ArknightsGameData zh_CN/gamedata/excel/story_review_table.json',
  ...(commit ? { source_commit: commit } : {}),
  note: 'start is the activity start time (Unix seconds), falling back to startShowTime; keys are story collection ids without the "event:" prefix.',
  entries,
}
const target = fileURLToPath(new URL('../resources/arknights-story-review.json', import.meta.url))
await writeFile(target, `${JSON.stringify(output, null, 1)}\n`)
console.log(`wrote ${Object.keys(entries).length} entries to ${target}`)
