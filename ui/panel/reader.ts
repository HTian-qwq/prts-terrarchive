/** Line-numbered reader page over the same executeRead contract the Agent's corpus_read uses. */
import { renderSourceMarkdown, type SourceMarkdownLine } from '../rhine/report-markdown';
import { languageLabel } from '../languages';
import { hasLocator, kindLabel, node, plainError, unwrap, type PageHandle, type PanelApi, type ReaderTarget } from './common';
import { ICONS, iconElement, kindIcon } from './icons';

export interface ReaderPageOptions {
  api: PanelApi;
  params?: ReaderTarget;
  /** Reports the document title once known, for the tab chip. */
  onTitle?(title: string): void;
  /** Opens the directory at a node, from the breadcrumb. */
  openBrowse?(nodeId: string): void;
}

interface Neighbor { document_id: string; title: string; context: string }
interface Location {
  document: { document_id: string; title: string; kind?: string; synopsis_document_id?: string; synopsis_lines?: number };
  path: { id: string; title: string }[];
  order: string;
  sequence: { id: string; title: string; index: number; total: number };
  previous: Neighbor | null;
  next: Neighbor | null;
}
const ORDER_NOTES: Record<string, string> = { inferred: '顺序为推断', community: '社区整理顺序', release: '按上线时间' };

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
  const crumbs = node('nav', 'prts-crumbs prts-reader-crumbs');
  crumbs.setAttribute('aria-label', '目录位置');
  crumbs.hidden = true;
  const badge = iconElement(ICONS.story, 'prts-reader-badge');
  const heading = node('div', 'prts-reader-heading');
  const title = node('h2', 'prts-reader-title');
  const meta = node('div', 'prts-reader-meta');
  heading.append(title, meta);
  const actions = node('div', 'prts-reader-actions');
  const languageField = node('label', 'prts-field prts-language-field');
  languageField.hidden = true;
  languageField.append(iconElement(ICONS.language, 'prts-field-icon'));
  const languageSelect = node('select');
  languageSelect.setAttribute('aria-label', '剧情显示语言');
  languageSelect.title = '切换剧情显示语言';
  languageField.append(languageSelect);
  const copyButton = iconButton(ICONS.copy, '复制引用');
  const targetButton = iconButton(ICONS.target, '回到定位');
  const previousButton = iconButton(ICONS.left, '上一篇');
  const nextButton = iconButton(ICONS.right, '下一篇');
  previousButton.hidden = nextButton.hidden = true;
  const spacer = node('span', 'prts-spacer');
  actions.append(languageField, copyButton, targetButton, spacer, previousButton, nextButton);
  header.append(crumbs, badge, heading, actions);

  const scroller = node('div', 'prts-reader-scroll');
  const synopsisBox = node('aside', 'prts-synopsis');
  synopsisBox.hidden = true;
  const nextCard = node('button', 'prts-next-card');
  nextCard.type = 'button'; nextCard.hidden = true;
  const before = node('button', 'prts-ghost-button prts-reader-page');
  before.type = 'button'; before.hidden = true;
  before.append(iconElement(ICONS.up), node('span', '', '读取前文'));
  const body = node('div', 'prts-reader-body');
  const after = node('button', 'prts-ghost-button prts-reader-page');
  after.type = 'button'; after.hidden = true;
  after.append(iconElement(ICONS.down), node('span', '', '继续读取'));
  const end = node('div', 'prts-reader-end', '— 已至文末 —');
  end.hidden = true;
  scroller.append(synopsisBox, before, body, after, end, nextCard);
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
  let locateController: AbortController | undefined, location: Location | undefined;
  let displayLanguage = '', languageSignature = '', lastLocalization: any = null;

  const openNeighbor = (neighbor: Neighbor | null | undefined) => {
    if (!neighbor) return;
    navigate({ documentId: neighbor.document_id, title: `${neighbor.context} · ${neighbor.title}`, browse: true });
    scroller.scrollTop = 0;
  };
  /** The document's place in the directory: breadcrumb, story-order neighbours and introduction. */
  async function locate(documentId: string) {
    locateController?.abort();
    const current = new AbortController(); locateController = current;
    location = undefined;
    renderLocation();
    try {
      const value = unwrap(await options.api('archive.locate', { document_id: documentId }, current.signal)) as Location;
      if (disposed || current !== locateController) return;
      location = value;
      if (!target.title || target.title === documentId) {
        title.textContent = `${value.path.at(-1)?.title ?? ''} · ${value.document.title}`;
      }
      renderLocation();
      if (value.document.synopsis_document_id) {
        const data = unwrap(await options.api('read', {
          locator: { document_id: value.document.synopsis_document_id },
          selection: { mode: 'range', start_line: 1, end_line: Math.max(1, value.document.synopsis_lines || 1) },
          max_lines: 20, max_chars: 4000,
        }, current.signal));
        if (disposed || current !== locateController) return;
        const text = (data?.content?.lines || []).map((line: SourceMarkdownLine) => line.text).join('\n').trim();
        if (text) {
          synopsisBox.replaceChildren(node('span', 'prts-synopsis-label', '简介'), node('p', '', text));
          synopsisBox.hidden = firstLine > 1;
        }
      }
    } catch {
      // Documents outside the directory (cloud hits, web pages) simply have no neighbours.
      if (current === locateController) { location = undefined; renderLocation(); }
    }
  }
  function renderLocation() {
    crumbs.hidden = !location;
    previousButton.hidden = nextButton.hidden = !location;
    nextCard.hidden = true;
    if (!location) { synopsisBox.hidden = true; synopsisBox.replaceChildren(); return; }
    crumbs.replaceChildren(...location.path.flatMap((step, index) => {
      const crumb = node(options.openBrowse ? 'button' : 'span', 'prts-crumb', step.title);
      if (options.openBrowse) { (crumb as HTMLButtonElement).type = 'button'; crumb.addEventListener('click', () => options.openBrowse?.(step.id)); }
      return index ? [node('span', 'prts-crumb-separator', '/'), crumb] : [crumb];
    }));
    if (location.document.kind && location.document.kind !== target.kind) {
      target = { ...target, kind: location.document.kind };
      badge.innerHTML = kindIcon(target.kind);
      const tag = meta.querySelector('.prts-tag');
      if (tag) tag.textContent = kindLabel(target.kind);
    }
    previousButton.disabled = !location.previous;
    nextButton.disabled = !location.next;
    previousButton.title = location.previous ? `上一篇：${location.previous.context} · ${location.previous.title}` : '已是第一篇';
    nextButton.title = location.next ? `下一篇：${location.next.context} · ${location.next.title}` : '已是最后一篇';
    const note = ORDER_NOTES[location.order];
    meta.querySelector('.prts-reader-position')?.remove();
    meta.append(node('span', 'prts-reader-position', `${location.sequence.title} 第 ${location.sequence.index + 1} / ${location.sequence.total} 篇${note ? ` · ${note}` : ''}`));
    updateNextCard();
  }
  function updateNextCard() {
    const next = location?.next;
    nextCard.hidden = !next || !!cursor || !lines.length;
    if (!next) return;
    nextCard.replaceChildren(node('span', 'prts-next-label', '下一篇'),
      node('span', 'prts-next-title', next.title), node('span', 'prts-next-context', next.context), iconElement(ICONS.right, 'prts-next-arrow'));
  }

  const documentTitle = () => title.textContent || target.title || '原文';
  const firstVisibleLine = () => {
    const box = scroller.getBoundingClientRect();
    for (const row of body.querySelectorAll<HTMLElement>('.rhine-reader-line')) {
      if (row.getBoundingClientRect().bottom > box.top + 8) return Number(row.dataset.line);
    }
    return undefined;
  };
  const updateLanguageControl = (data: any) => {
    const info = data?.localization;
    const languages = Array.isArray(info?.languages)
      ? info.languages.filter((code: unknown) => typeof code === 'string' && code !== info.source_language)
      : [];
    const show = data?.document?.document_kind === 'story' && Boolean(info?.available) && languages.length > 0;
    languageField.hidden = !show;
    if (!show) return;
    if (displayLanguage && !languages.includes(displayLanguage)) displayLanguage = '';
    const signature = `${info.source_language || 'CN'}:${languages.join(',')}`;
    if (signature !== languageSignature) {
      const options: HTMLElement[] = [node('option', '', '原文')];
      (options[0] as HTMLOptionElement).value = '';
      for (const code of languages) {
        const option = node('option', '', languageLabel(code));
        option.value = code;
        options.push(option);
      }
      languageSelect.replaceChildren(...options);
      languageSignature = signature;
    }
    languageSelect.value = displayLanguage;
  };
  const localizationNote = () => {
    if (!displayLanguage || !lastLocalization || lastLocalization.language !== displayLanguage) return '';
    if (!lastLocalization.translated_lines) return ` · 暂无${languageLabel(displayLanguage)}译文`;
    if (lastLocalization.missing_lines > 0) return ` · ${lastLocalization.missing_lines} 行暂无译文`;
    return '';
  };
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
    synopsisBox.hidden = firstLine > 1 || !synopsisBox.childElementCount;
    updateNextCard();
    end.hidden = !!cursor || !lines.length || !nextCard.hidden;
    targetButton.hidden = !target.line;
    const last = lines.at(-1)?.line_number;
    status.textContent = lines.length
      ? `已载入 L${lines[0].line_number}–${last}${localizationNote()}` : '此范围没有可显示的正文。';
    if (focusLine) requestAnimationFrame(() => scrollToLine(focusLine));
  };

  async function load(mode: 'open' | 'after' | 'before', view: { startLine?: number; focusLine?: number } = {}) {
    if (!hasLocator(target)) { status.textContent = '缺少原文定位，无法读取。'; return; }
    controller?.abort();
    const current = new AbortController(); controller = current;
    busy = true;
    root.classList.add('is-busy');
    before.disabled = after.disabled = true;
    if (mode === 'open') { body.replaceChildren(...Array.from({ length: 12 }, () => node('div', 'prts-reader-skeleton'))); end.hidden = true; }
    status.textContent = mode === 'open' ? '正在读取原文…' : '正在读取…';
    const startLine = mode === 'open' ? (view.startLine ?? Math.max(1, (target.line || 1) - 20))
      : mode === 'before' ? Math.max(1, firstLine - PAGE_LINES) : undefined;
    try {
      const payload = {
        locator: target.documentId ? { document_id: target.documentId } : { source_ref: target.sourceRef },
        ...(version ? { data_version: version } : {}),
        ...(displayLanguage ? { language: displayLanguage } : {}),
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
      lastLocalization = data?.localization ?? null;
      updateLanguageControl(data);
      const resolvedTitle = target.title || data?.document?.title || data?.document?.display_title;
      if (resolvedTitle && resolvedTitle !== title.textContent) { title.textContent = resolvedTitle; options.onTitle?.(resolvedTitle); }
      const height = scroller.scrollHeight;
      if (mode === 'before') { lines = [...incoming, ...lines]; firstLine = incoming[0]?.line_number || firstLine; }
      else if (mode === 'after') lines = [...lines, ...incoming];
      else { lines = incoming; firstLine = incoming[0]?.line_number || 1; }
      if (mode !== 'before') cursor = data?.page?.has_more ? data.page.next_cursor : undefined;
      draw(mode === 'open' ? (view.focusLine ?? target.line) : undefined);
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
    if (next.kind && next.kind !== 'story') languageField.hidden = true;
    meta.replaceChildren(node('span', 'prts-tag', kindLabel(next.kind)));
    if (next.line) meta.append(node('span', '', `定位第 ${next.line}${next.lineEnd && next.lineEnd !== next.line ? `–${next.lineEnd}` : ''} 行`));
    const loaded = sameDocument && lines.some(line => line.line_number === next.line);
    if (!sameDocument) {
      synopsisBox.hidden = true; synopsisBox.replaceChildren();
      if (next.documentId) void locate(next.documentId);
      else { locateController?.abort(); location = undefined; renderLocation(); }
    } else if (location) renderLocation();
    if (loaded) draw(next.line);
    else { if (!sameDocument) { lines = []; cursor = undefined; version = next.dataVersion; } void load('open'); }
  };
  previousButton.addEventListener('click', () => openNeighbor(location?.previous));
  nextButton.addEventListener('click', () => openNeighbor(location?.next));
  nextCard.addEventListener('click', () => openNeighbor(location?.next));
  languageSelect.addEventListener('change', () => {
    const nextLanguage = languageSelect.value;
    if (nextLanguage === displayLanguage) return;
    displayLanguage = nextLanguage;
    lastLocalization = null;
    const topLine = firstVisibleLine();
    void load('open', topLine ? { startLine: Math.max(1, topLine - 5), focusLine: topLine } : {});
  });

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
  return { update: navigate, dispose() { disposed = true; controller?.abort(); locateController?.abort(); observer?.disconnect(); clearTimeout(toastTimer); root.remove(); } };
}
