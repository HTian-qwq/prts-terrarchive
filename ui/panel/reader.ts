/** Line-numbered reader page over the same executeRead contract the Agent's corpus_read uses. */
import { renderSourceMarkdown, type SourceMarkdownLine } from '../rhine/report-markdown';
import { hasLocator, kindLabel, node, plainError, unwrap, type PageHandle, type PanelApi, type ReaderTarget } from './common';

export interface ReaderPageOptions {
  api: PanelApi;
  params?: ReaderTarget;
  /** Reports the document title once known, for the tab chip. */
  onTitle?(title: string): void;
}

const PAGE_LINES = 150;

export function mountReaderPage(host: HTMLElement, options: ReaderPageOptions): PageHandle {
  const root = node('article', 'prts-panel prts-panel-reader');
  const header = node('header', 'prts-reader-header');
  const title = node('h2', 'prts-reader-title');
  const meta = node('div', 'prts-reader-meta');
  header.append(title, meta);
  const before = node('button', 'prts-button prts-reader-before', '读取前文');
  before.type = 'button'; before.hidden = true;
  const body = node('div', 'prts-reader-body');
  const after = node('button', 'prts-button prts-reader-after', '继续读取');
  after.type = 'button'; after.hidden = true;
  const status = node('div', 'prts-reader-status');
  status.setAttribute('role', 'status');
  // Header and status stay outside the scroller, so they need no opaque background.
  const scroller = node('div', 'prts-reader-scroll');
  scroller.append(before, body, after);
  root.append(header, scroller, status);
  host.replaceChildren(root);

  let target: ReaderTarget = {}, lines: SourceMarkdownLine[] = [], cursor: unknown, version: string | undefined;
  let controller: AbortController | undefined, disposed = false, firstLine = 1;

  const draw = (focusLine?: number) => {
    const rows = renderSourceMarkdown(lines);
    const start = target.line, end = target.lineEnd || target.line;
    for (const row of rows) {
      const a = Number(row.dataset.line), b = Number(row.dataset.lineEnd || row.dataset.line);
      row.classList.toggle('is-target', !!start && b >= start && a <= (end || start));
    }
    body.replaceChildren(...rows);
    before.hidden = firstLine <= 1;
    after.hidden = !cursor;
    const last = lines.at(-1)?.line_number;
    status.textContent = lines.length ? `L${lines[0].line_number}–${last}${cursor ? '' : ' · 已至文末'}` : '此范围没有可显示的正文。';
    // Scroll only this page: scrollIntoView would also move the host's sidebar and layout.
    const focus = focusLine ? rows.find(row => Number(row.dataset.lineEnd || row.dataset.line) >= focusLine) : undefined;
    if (focus) scroller.scrollTop = Math.max(0, focus.offsetTop - scroller.clientHeight / 2);
  };

  async function load(mode: 'open' | 'after' | 'before') {
    if (!hasLocator(target)) { status.textContent = '缺少原文定位，无法读取。'; return; }
    controller?.abort();
    const current = new AbortController(); controller = current;
    before.disabled = after.disabled = true;
    status.textContent = mode === 'open' ? '正在读取原文…' : '正在读取…';
    const startLine = mode === 'open' ? Math.max(1, (target.line || 1) - 20)
      : mode === 'before' ? Math.max(1, firstLine - PAGE_LINES) : undefined;
    try {
      const payload = {
        locator: target.documentId ? { document_id: target.documentId } : { source_ref: target.sourceRef },
        ...(version ? { data_version: version } : {}),
        selection: { mode: 'document', ...(mode === 'after' && cursor ? { cursor } : startLine && startLine > 1 ? { start_line: startLine } : {}) },
        max_lines: mode === 'before' ? Math.min(PAGE_LINES, firstLine - startLine!) : PAGE_LINES, max_chars: 24000,
      };
      const data = unwrap(await options.api('read', payload, current.signal));
      if (disposed || current !== controller) return;
      const incoming: SourceMarkdownLine[] = data?.content?.format === 'plain_text'
        ? String(data.content.text || '').split(/\r?\n/u).map((text, index) => ({ line_number: (startLine || 1) + index, text }))
        : data?.content?.lines || [];
      if (!Array.isArray(incoming)) throw new Error('资料响应格式不正确');
      version = data?.data_version || version;
      const documentTitle = target.title || data?.document?.title || data?.document?.display_title;
      if (documentTitle && documentTitle !== title.textContent) { title.textContent = documentTitle; options.onTitle?.(documentTitle); }
      if (mode === 'before') { lines = [...incoming, ...lines]; firstLine = incoming[0]?.line_number || firstLine; }
      else if (mode === 'after') lines = [...lines, ...incoming];
      else { lines = incoming; firstLine = incoming[0]?.line_number || 1; }
      if (mode !== 'before') cursor = data?.page?.has_more ? data.page.next_cursor : undefined;
      draw(mode === 'open' ? target.line : undefined);
    } catch (error) {
      if (!disposed && current === controller && !current.signal.aborted) status.textContent = `读取未完成：${plainError(error)}`;
    } finally {
      if (!disposed && current === controller) before.disabled = after.disabled = false;
    }
  }

  const navigate = (params: unknown) => {
    const next = (params || {}) as ReaderTarget;
    const sameDocument = next.documentId ? next.documentId === target.documentId : !!next.sourceRef && next.sourceRef === target.sourceRef;
    target = next;
    title.textContent = next.title || '原文';
    meta.textContent = [kindLabel(next.kind), next.line ? `定位 L${next.line}${next.lineEnd && next.lineEnd !== next.line ? `–${next.lineEnd}` : ''}` : ''].filter(Boolean).join(' · ');
    const loaded = sameDocument && lines.some(line => line.line_number === next.line);
    if (loaded) draw(next.line);
    else { if (!sameDocument) { lines = []; cursor = undefined; version = next.dataVersion; } void load('open'); }
  };
  before.addEventListener('click', () => void load('before'));
  after.addEventListener('click', () => void load('after'));
  navigate(options.params);
  return { update: navigate, dispose() { disposed = true; controller?.abort(); root.remove(); } };
}
