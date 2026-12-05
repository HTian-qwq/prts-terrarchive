/** Line-numbered reader page over the same executeRead contract the Agent's corpus_read uses. */
import { renderSourceMarkdown, type SourceMarkdownLine } from '../rhine/report-markdown';
import { hasLocator, kindLabel, node, plainError, unwrap, type PageHandle, type PanelApi, type ReaderTarget } from './common';
import { ICONS, iconElement, kindIcon } from './icons';

export interface ReaderPageOptions {
  api: PanelApi;
  params?: ReaderTarget;
  /** Reports the document title once known, for the tab chip. */
  onTitle?(title: string): void;
}

const PAGE_LINES = 150;

const citation = (title: string, start: number, end = start) => `《${title}》第 ${start === end ? start : `${start}-${end}`} 行`;

function iconButton(icon: string, label: string) {
  const button = node('button', 'prts-ghost-button prts-reader-action');
  button.type = 'button';
  button.title = label;
  button.append(iconElement(icon), node('span', '', label));
  return button;
}

export function mountReaderPage(host: HTMLElement, options: ReaderPageOptions): PageHandle {
  const root = node('article', 'prts-panel prts-panel-reader');
  const header = node('header', 'prts-reader-header');
  const badge = iconElement(ICONS.story, 'prts-reader-badge');
  const heading = node('div', 'prts-reader-heading');
  const title = node('h2', 'prts-reader-title');
  const meta = node('div', 'prts-reader-meta');
  heading.append(title, meta);
  const actions = node('div', 'prts-reader-actions');
  const copyButton = iconButton(ICONS.copy, '复制引用');
  const targetButton = iconButton(ICONS.target, '回到定位');
  actions.append(copyButton, targetButton);
  header.append(badge, heading, actions);

  const scroller = node('div', 'prts-reader-scroll');
  const before = node('button', 'prts-ghost-button prts-reader-page');
  before.type = 'button'; before.hidden = true;
  before.append(iconElement(ICONS.up), node('span', '', '读取前文'));
  const body = node('div', 'prts-reader-body');
  const after = node('button', 'prts-ghost-button prts-reader-page');
  after.type = 'button'; after.hidden = true;
  after.append(iconElement(ICONS.down), node('span', '', '继续读取'));
  const end = node('div', 'prts-reader-end', '— 已至文末 —');
  end.hidden = true;
  scroller.append(before, body, after, end);
  const footer = node('footer', 'prts-reader-footer');
  const status = node('span', 'prts-reader-status');
  status.setAttribute('role', 'status');
  const toast = node('span', 'prts-toast');
  toast.setAttribute('aria-live', 'polite');
  footer.append(status, toast);
  root.append(header, scroller, footer);
  host.replaceChildren(root);

  let target: ReaderTarget = {}, lines: SourceMarkdownLine[] = [], cursor: unknown, version: string | undefined;
  let controller: AbortController | undefined, disposed = false, firstLine = 1, busy = false, toastTimer: ReturnType<typeof setTimeout> | undefined;

  const documentTitle = () => title.textContent || target.title || '原文';
  const flash = (text: string) => {
    toast.textContent = text; toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 1600);
  };
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); flash(`已复制 ${text}`); }
    catch { flash('浏览器不允许写入剪贴板'); }
  };
  const scrollToLine = (line?: number) => {
    const row = line ? [...body.querySelectorAll<HTMLElement>('.rhine-reader-line')].find(item => Number(item.dataset.lineEnd || item.dataset.line) >= line) : undefined;
    // Scroll only this page: scrollIntoView would also move the host's sidebar and layout.
    if (row) scroller.scrollTo({ top: Math.max(0, row.offsetTop - scroller.clientHeight / 3), behavior: 'smooth' });
  };

  const draw = (focusLine?: number) => {
    const rows = renderSourceMarkdown(lines);
    const start = target.line, stop = target.lineEnd || target.line;
    for (const row of rows) {
      const a = Number(row.dataset.line), b = Number(row.dataset.lineEnd || row.dataset.line);
      row.classList.toggle('is-target', !!start && b >= start && a <= (stop || start));
      row.classList.toggle('is-narration', !row.querySelector('.rhine-speaker'));
      const number = row.querySelector<HTMLElement>('.rhine-line-number');
      if (number) {
        number.setAttribute('role', 'button');
        number.tabIndex = 0;
        number.title = `复制 ${citation(documentTitle(), a, b)}`;
      }
    }
    body.replaceChildren(...rows);
    before.hidden = firstLine <= 1;
    after.hidden = !cursor;
    end.hidden = !!cursor || !lines.length;
    targetButton.hidden = !target.line;
    const last = lines.at(-1)?.line_number;
    status.textContent = lines.length ? `已载入 L${lines[0].line_number}–${last}` : '此范围没有可显示的正文。';
    if (focusLine) requestAnimationFrame(() => scrollToLine(focusLine));
  };

  async function load(mode: 'open' | 'after' | 'before') {
    if (!hasLocator(target)) { status.textContent = '缺少原文定位，无法读取。'; return; }
    controller?.abort();
    const current = new AbortController(); controller = current;
    busy = true;
    root.classList.add('is-busy');
    before.disabled = after.disabled = true;
    if (mode === 'open') { body.replaceChildren(...Array.from({ length: 12 }, () => node('div', 'prts-reader-skeleton'))); end.hidden = true; }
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
      const resolvedTitle = target.title || data?.document?.title || data?.document?.display_title;
      if (resolvedTitle && resolvedTitle !== title.textContent) { title.textContent = resolvedTitle; options.onTitle?.(resolvedTitle); }
      const height = scroller.scrollHeight;
      if (mode === 'before') { lines = [...incoming, ...lines]; firstLine = incoming[0]?.line_number || firstLine; }
      else if (mode === 'after') lines = [...lines, ...incoming];
      else { lines = incoming; firstLine = incoming[0]?.line_number || 1; }
      if (mode !== 'before') cursor = data?.page?.has_more ? data.page.next_cursor : undefined;
      draw(mode === 'open' ? target.line : undefined);
      // Prepending keeps the line the reader was looking at in place.
      if (mode === 'before') scroller.scrollTop += scroller.scrollHeight - height;
    } catch (error) {
      if (disposed || current !== controller || current.signal.aborted) return;
      status.textContent = `读取未完成：${plainError(error)}`;
      if (mode === 'open') {
        const notice = node('div', 'prts-notice prts-notice-error');
        notice.append(iconElement(ICONS.alert), node('span', '', plainError(error)));
        const retry = node('button', 'prts-link-button', '重试');
        retry.type = 'button';
        retry.addEventListener('click', () => void load('open'));
        notice.append(retry);
        body.replaceChildren(notice);
      }
    } finally {
      if (!disposed && current === controller) {
        busy = false;
        root.classList.remove('is-busy');
        before.disabled = after.disabled = false;
      }
    }
  }

  const navigate = (params: unknown) => {
    const next = (params || {}) as ReaderTarget;
    const sameDocument = next.documentId ? next.documentId === target.documentId : !!next.sourceRef && next.sourceRef === target.sourceRef;
    target = next;
    title.textContent = next.title || '原文';
    badge.innerHTML = kindIcon(next.kind);
    meta.replaceChildren(node('span', 'prts-tag', kindLabel(next.kind)));
    if (next.line) meta.append(node('span', '', `定位第 ${next.line}${next.lineEnd && next.lineEnd !== next.line ? `–${next.lineEnd}` : ''} 行`));
    const loaded = sameDocument && lines.some(line => line.line_number === next.line);
    if (loaded) draw(next.line);
    else { if (!sameDocument) { lines = []; cursor = undefined; version = next.dataVersion; } void load('open'); }
  };

  body.addEventListener('click', event => {
    const number = (event.target as HTMLElement).closest<HTMLElement>('.rhine-line-number');
    const row = number?.closest<HTMLElement>('.rhine-reader-line');
    if (row) void copy(citation(documentTitle(), Number(row.dataset.line), Number(row.dataset.lineEnd || row.dataset.line)));
  });
  body.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!(event.target as HTMLElement).classList.contains('rhine-line-number')) return;
    event.preventDefault();
    (event.target as HTMLElement).click();
  });
  copyButton.addEventListener('click', () => {
    const start = target.line || lines[0]?.line_number;
    if (start) void copy(citation(documentTitle(), start, target.lineEnd || start));
  });
  targetButton.addEventListener('click', () => scrollToLine(target.line));
  before.addEventListener('click', () => void load('before'));
  after.addEventListener('click', () => void load('after'));
  // Continue reading as the end of the loaded text scrolls into view.
  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting) && cursor && !busy) void load('after'); }, { root: scroller, rootMargin: '0px 0px 240px 0px' })
    : undefined;
  observer?.observe(after);
  navigate(options.params);
  return { update: navigate, dispose() { disposed = true; controller?.abort(); observer?.disconnect(); clearTimeout(toastTimer); root.remove(); } };
}
