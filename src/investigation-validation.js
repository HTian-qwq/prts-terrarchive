/**
 * The text of `body` that `quote` quotes, or null. Exact (NFKC) matches first; then a match on letters
 * and digits alone, so spacing, punctuation and quotation marks may differ (scanned texts carry stray
 * spaces, models normalise full-width punctuation), and an ellipsis in the quote skips text in order.
 * What comes back is always a span of the original body, never the model's wording.
 */
export function originalQuotation(body, quote) {
  return exactQuotation(body, quote) ?? foldedQuotation(body, quote)
}

const KEEP = /[\p{L}\p{N}]/u
/** Letters and digits of `text` (NFKC, lower case) and, for each, its offset in `text`. */
function fold(text) {
  let folded = ''
  const offsets = []
  let offset = 0
  for (const character of text) {
    for (const part of character.normalize('NFKC').toLowerCase()) {
      if (KEEP.test(part)) { folded += part; offsets.push(offset) }
    }
    offset += character.length
  }
  return { folded, offsets }
}

function foldedQuotation(body, quote) {
  const pieces = quote.split(/…+|\.{3,}|⋯+|——……/u).map(piece => fold(piece).folded).filter(Boolean)
  // Short pieces match too easily: at least 6 letters or digits in all, 2 in each.
  if (!pieces.length || pieces.join('').length < 6 || pieces.some(piece => piece.length < 2)) return null
  const { folded, offsets } = fold(body)
  let from = 0, first = -1, last = -1
  for (const piece of pieces) {
    const at = folded.indexOf(piece, from)
    if (at < 0) return null
    if (first < 0) first = at
    last = at + piece.length - 1
    from = at + piece.length
  }
  // The span from the first quoted character through the last one (a whole surrogate pair at the end).
  const end = offsets[last] + (body.codePointAt(offsets[last]) > 0xffff ? 2 : 1)
  return body.slice(offsets[first], end)
}

function exactQuotation(body, quote) {
  if (body.includes(quote)) return quote
  const needle = quote.normalize('NFKC')
  if (!needle || !body.normalize('NFKC').includes(needle)) return null
  let folded = '', offset = 0
  const boundaries = new Map([[0, 0]])
  for (const character of body) {
    folded += character.normalize('NFKC')
    offset += character.length
    boundaries.set(folded.length, offset)
  }
  for (let start = folded.indexOf(needle); start >= 0; start = folded.indexOf(needle, start + 1)) {
    const end = start + needle.length
    // A match cannot select half of a compatibility character (e.g. one I of Ⅲ).
    if (boundaries.has(start) && boundaries.has(end)) return body.slice(boundaries.get(start), boundaries.get(end))
  }
  return null
}

export function sourceRecovery(source, ref) {
  const locate = { tool: 'investigation_get', arguments: { section: 'sources', query: source.title } }
  const read = source.origin === 'web' && source.url
    ? { tool: 'web_fetch', arguments: { url: source.url } }
    : source.documentUid
      ? { tool: 'corpus_read', arguments: { document_uid: source.documentUid,
        ...(ref.line_start ? { line: ref.line_start } : {}) } }
      : null
  return { source_id: source.id, source_title: source.title, agent_read: source.agentRead,
    requested_range: ref.line_start ? { start: ref.line_start, end: ref.line_end } : null,
    read_ranges: source.ranges, lookup: locate, ...(read ? { read } : {}),
    guidance: '先核对 source_title 是否为目标文档；编号错了须查 sources，不能靠改行号修复。标题正确时按 read 补读，再复制原文与实际范围。' }
}
