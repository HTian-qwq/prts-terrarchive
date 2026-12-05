/** User-facing search page: the same executeSearch / cloud retrieval the Agent tools use. */
import type { ArchiveSource } from '../rhine/types';
import { manualSearchControls, mountManualSearch } from '../rhine/manual-search';
import { hasLocator, kindLabel, node, originLabel, plainError, readerTarget, unwrap, type PageHandle, type PanelApi, type ReaderTarget } from './common';

export interface SearchPageOptions {
  api: PanelApi;
  openReader(target: ReaderTarget): void;
  /** Optional initial query, e.g. from a "search this" action elsewhere. */
  params?: { query?: string };
}

const sourceKey = (source: ArchiveSource) => source.documentUid || source.documentId || source.sourceRef || source.url || source.id;

export function mountSearchPage(host: HTMLElement, options: SearchPageOptions): PageHandle {
  const root = node('div', 'prts-panel prts-panel-search');
  root.innerHTML = `
    <form class="prts-search-form" role="search">
      <div class="prts-search-row">
        <input id="rhine-query" name="query" type="search" autocomplete="off" aria-label="检索资料"/>
        <button type="submit" class="prts-button prts-button-primary">检索</button>
      </div>
      <p class="rhine-query-hint prts-hint"></p>
      ${manualSearchControls}
    </form>
    <div class="prts-search-status" role="status" aria-live="polite"></div>
    <ol class="prts-result-list"></ol>
    <button type="button" class="prts-button prts-search-more" hidden>加载更多</button>`;
  host.replaceChildren(root);
  const form = root.querySelector<HTMLFormElement>('form')!;
  const input = root.querySelector<HTMLInputElement>('#rhine-query')!;
  const status = root.querySelector<HTMLElement>('.prts-search-status')!;
  const list = root.querySelector<HTMLOListElement>('.prts-result-list')!;
  const more = root.querySelector<HTMLButtonElement>('.prts-search-more')!;
  const controls = mountManualSearch(form, options.api, () => undefined);
  void controls.refresh();

  let controller: AbortController | undefined, disposed = false;
  let results: ArchiveSource[] = [], cursor: unknown, dataVersion: string | undefined;
  let lastRequest: Record<string, unknown> = {}, lastMode: 'local' | 'cloud' = 'local';

  const renderResults = () => {
    const rows = results.map(source => {
      const item = node('li', 'prts-result');
      const open = node('button', 'prts-result-open');
      open.type = 'button';
      open.disabled = !hasLocator(source);
      open.title = open.disabled ? '这条结果没有可读取的原文定位' : '在阅读器中打开';
      const head = node('span', 'prts-result-head');
      head.append(node('span', 'prts-result-title', source.title || '未命名资料'),
        node('span', 'prts-tag', kindLabel(source.kind)), node('span', 'prts-tag prts-tag-muted', originLabel(source.origin)));
      const excerpt = node('span', 'prts-result-excerpt', (source.excerpt || '').replace(/[⟦⟧]/gu, '').slice(0, 280));
      open.append(head, excerpt);
      open.addEventListener('click', () => options.openReader(readerTarget(source)));
      item.append(open);
      return item;
    });
    list.replaceChildren(...rows);
    more.hidden = !cursor;
  };

  async function run(append: boolean) {
    let request: Record<string, unknown>;
    try { request = append ? lastRequest : controls.request(input.value.trim()); }
    catch (error) { status.textContent = plainError(error); return; }
    controller?.abort();
    const current = new AbortController(); controller = current;
    if (!append) { results = []; cursor = undefined; dataVersion = undefined; lastRequest = request; lastMode = controls.mode; renderResults(); }
    status.textContent = append ? '正在加载更多…' : '正在检索…';
    more.disabled = true;
    try {
      const payload = { ...request, ...(append && cursor ? { after: cursor, data_version: dataVersion } : {}) };
      const data = unwrap(await options.api(lastMode === 'cloud' ? 'archive.cloud-search' : 'archive.search', payload, current.signal));
      if (disposed || current !== controller) return;
      const incoming: ArchiveSource[] = Array.isArray(data?.sources) ? data.sources : [];
      const unique = new Map(results.map(source => [sourceKey(source), source]));
      for (const source of incoming) unique.set(sourceKey(source), { ...source, dataVersion: source.dataVersion || data.data_version });
      results = [...unique.values()];
      cursor = data?.page?.has_more ? data.page.next_after || data.page.next_cursor || data.page.after : undefined;
      dataVersion = data?.data_version || dataVersion;
      const warnings = (data?.warnings || []).map((w: any) => typeof w === 'string' ? w : w?.message || '').filter(Boolean);
      status.textContent = [results.length ? `共 ${results.length} 条${cursor ? '，还有更多' : ''}` : '没有找到匹配的资料。', ...warnings].join('；');
      if (!append) root.querySelector<HTMLDetailsElement>('.rhine-search-advanced')!.open = false;
      renderResults();
    } catch (error) {
      if (!disposed && current === controller && !current.signal.aborted) status.textContent = `检索未完成：${plainError(error)}`;
    } finally {
      if (!disposed && current === controller) more.disabled = false;
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void run(false); });
  more.addEventListener('click', () => void run(true));
  const navigate = (params: unknown) => {
    const query = (params as SearchPageOptions['params'])?.query;
    if (typeof query === 'string' && query.trim()) { input.value = query.trim(); void run(false); }
  };
  navigate(options.params);
  return {
    update: navigate,
    dispose() { disposed = true; controller?.abort(); controls.dispose(); root.remove(); },
  };
}
