/** Corpus directory page: every installed document by game → section → group, in story order. */
import { node, plainError, unwrap, type PageHandle, type PanelApi, type ReaderTarget } from './common';
import { ICONS, iconElement, kindIcon } from './icons';

export interface BrowseItem {
  type: 'group' | 'document';
  id: string;
  title: string;
  subtitle?: string;
  count?: number;
  order?: string;
  document_id?: string;
  kind?: string;
  lines?: number;
  synopsis_document_id?: string;
}
interface BrowseResponse {
  data_version: string;
  node: { id: string; title: string; subtitle?: string; order?: string; count: number; path: { id: string; title: string }[] };
  items: BrowseItem[];
  total: number;
  next_offset: number | null;
}

export interface BrowsePageOptions {
  api: PanelApi;
  openReader(target: ReaderTarget): void;
  openSearch?(): void;
  params?: { node?: string };
}

export const ORDER_LABELS: Record<string, string> = {
  official: '官方顺序', release: '按上线时间', community: '社区整理顺序', curated: '人工校对顺序',
  inferred: '顺序为推断', alphabetical: '按名称排列',
};
const SECTION_ICONS: Record<string, string> = {
  'ak/main': ICONS.story, 'ak/side': ICONS.story, 'ak/mini': ICONS.story, 'ak/other': ICONS.story, 'ak/memory': ICONS.character,
  'ak/operators': ICONS.character, 'ak/rogue': ICONS.story, 'ak/system': ICONS.wiki, 'ak/guide': ICONS.wiki,
  'ak/wiki-stories': ICONS.wiki, 'ak/wiki-characters': ICONS.character, 'ak/entities': ICONS.entity, 'ak/journey': ICONS.web,
  'ak/references': ICONS.timeline, 'ak/synopses': ICONS.wiki, 'ef/main': ICONS.story, 'ef/missions': ICONS.story,
  'ef/regions': ICONS.story, 'ef/interactions': ICONS.character, 'ef/encyclopedia': ICONS.wiki, 'ef/items': ICONS.entity, 'ef/system': ICONS.wiki,
  'ef/archive': ICONS.wiki, 'ef/characters': ICONS.character, 'ef/wiki-stories': ICONS.wiki, 'ef/wiki-characters': ICONS.character,
  'ef/entities': ICONS.entity, 'ef/references': ICONS.timeline,
};
const PAGE = 120;

export function mountBrowsePage(host: HTMLElement, options: BrowsePageOptions): PageHandle {
  const root = node('div', 'prts-panel prts-panel-browse');
  const header = node('header', 'prts-browse-header');
  const crumbs = node('nav', 'prts-crumbs');
  crumbs.setAttribute('aria-label', '目录位置');
  const titleRow = node('div', 'prts-browse-title-row');
  const title = node('h2', 'prts-browse-title');
  const orderTag = node('span', 'prts-tag prts-order-tag');
  titleRow.append(title, orderTag);
  const tools = node('div', 'prts-browse-tools');
  const field = node('label', 'prts-field prts-field-compact');
  field.append(iconElement(ICONS.search, 'prts-field-icon'));
  const filter = node('input');
  filter.type = 'search'; filter.placeholder = '筛选当前目录'; filter.setAttribute('aria-label', '筛选当前目录');
  field.append(filter);
  tools.append(field);
  if (options.openSearch) {
    const search = node('button', 'prts-ghost-button', '全文检索');
    search.type = 'button';
    search.addEventListener('click', () => options.openSearch?.());
    tools.append(search);
  }
  header.append(crumbs, titleRow, tools);
  const body = node('div', 'prts-browse-body');
  const status = node('div', 'prts-browse-status');
  root.append(header, body, status);
  host.replaceChildren(root);

  let current = '', items: BrowseItem[] = [], nextOffset: number | null = null, info: BrowseResponse['node'] | undefined;
  let controller: AbortController | undefined, disposed = false, busy = false, filterTimer: ReturnType<typeof setTimeout> | undefined;
  const scrollMemory = new Map<string, number>();

  const fetchNode = (id: string, offset: number, signal: AbortSignal) => options.api('archive.browse', { node: id, offset, limit: PAGE, filter: filter.value.trim() }, signal)
    .then(response => unwrap(response) as BrowseResponse);

  const renderCrumbs = () => {
    const path = [{ id: '', title: '全部资料' }, ...(info?.path ?? [])];
    crumbs.replaceChildren(...path.flatMap((step, index) => {
      const last = index === path.length - 1;
      const element = node(last ? 'span' : 'button', last ? 'prts-crumb is-current' : 'prts-crumb', step.title);
      if (!last) { (element as HTMLButtonElement).type = 'button'; element.addEventListener('click', () => open(step.id)); }
      return index ? [node('span', 'prts-crumb-separator', '/'), element] : [element];
    }));
    title.textContent = info?.id ? info.title : '资料浏览';
    orderTag.textContent = info?.order ? ORDER_LABELS[info.order] || '' : '';
    orderTag.hidden = !orderTag.textContent;
    orderTag.classList.toggle('is-inferred', info?.order === 'inferred');
    orderTag.title = info?.order === 'inferred' ? '资料中没有可用的叙事顺序，当前按编号与内容类型排列' : '';
  };

  const row = (item: BrowseItem, context: string) => {
    const element = node('button', `prts-browse-row is-${item.type}`);
    element.type = 'button';
    const icon = item.type === 'group' ? (SECTION_ICONS[item.id] ? iconElement(SECTION_ICONS[item.id], 'prts-result-icon') : node('span', 'prts-browse-bullet'))
      : iconElement(kindIcon(item.kind), 'prts-result-icon');
    const main = node('span', 'prts-result-main');
    const head = node('span', 'prts-browse-row-head');
    head.append(node('span', 'prts-result-title', item.title));
    if (item.subtitle) head.append(node('span', 'prts-browse-sub', item.subtitle));
    main.append(head);
    const meta = node('span', 'prts-result-info');
    if (item.type === 'group') meta.append(node('span', '', `${item.count ?? 0} 篇`));
    else {
      meta.append(node('span', '', `${item.lines ?? 0} 行`));
      if (item.synopsis_document_id) meta.append(node('span', 'prts-dot'), node('span', '', '含简介'));
    }
    main.append(meta);
    element.append(icon, main);
    if (item.type === 'group') element.append(iconElement(ICONS.down, 'prts-chevron'));
    element.addEventListener('click', () => {
      if (item.type === 'group') open(item.id);
      else options.openReader({ documentId: item.document_id, title: context ? `${context} · ${item.title}` : item.title, kind: item.kind, browse: true });
    });
    return element;
  };

  const render = () => {
    renderCrumbs();
    if (!items.length && !busy) {
      const empty = node('div', 'prts-empty');
      empty.append(node('p', 'prts-empty-title', filter.value.trim() ? '没有匹配的条目' : '这里还没有资料'),
        node('p', 'prts-empty-text', filter.value.trim() ? '换个关键词，或清空筛选。' : '请确认已在设置中安装资料包。'));
      body.replaceChildren(empty);
    } else {
      const list = node('div', 'prts-result-list');
      list.append(...items.map(item => row(item, info?.id ? info.title : '')));
      const children: HTMLElement[] = [list];
      if (nextOffset !== null) {
        const more = node('button', 'prts-ghost-button prts-more', busy ? '正在加载…' : `加载更多（还有 ${(info ? totalFiltered : 0) - items.length} 项）`);
        more.type = 'button'; more.disabled = busy;
        more.addEventListener('click', () => void loadMore());
        children.push(more);
        observer?.disconnect(); observer?.observe(more);
      }
      body.replaceChildren(...children);
    }
    status.textContent = info ? `${filter.value.trim() ? `筛选出 ${totalFiltered} 项 · ` : ''}共 ${info.count} 篇` : '';
  };
  let totalFiltered = 0;

  /** The landing page lists each enabled game's sections as tiles. */
  async function renderLanding(signal: AbortSignal) {
    const games = await fetchNode('', 0, signal);
    const sections = await Promise.all(games.items.map(game => fetchNode(game.id, 0, signal)));
    if (disposed || signal.aborted) return;
    info = games.node; items = []; nextOffset = null;
    renderCrumbs();
    const blocks = sections.map((section, index) => {
      const block = node('section', 'prts-landing-game');
      const heading = node('div', 'prts-landing-heading');
      heading.append(node('h3', '', games.items[index].title), node('span', '', `${games.items[index].count} 篇`));
      const grid = node('div', 'prts-landing-grid');
      for (const item of section.items) {
        const tile = node('button', 'prts-tile');
        tile.type = 'button';
        tile.append(iconElement(SECTION_ICONS[item.id] || ICONS.wiki, 'prts-tile-icon'), node('span', 'prts-tile-title', item.title), node('span', 'prts-tile-count', `${item.count}`));
        tile.addEventListener('click', () => open(item.id));
        grid.append(tile);
      }
      block.append(heading, grid);
      return block;
    });
    body.replaceChildren(...blocks);
    status.textContent = '';
  }

  async function open(id: string, keepFilter = false) {
    scrollMemory.set(current, body.scrollTop);
    if (!keepFilter && id !== current) filter.value = '';
    current = id;
    controller?.abort();
    const active = new AbortController(); controller = active;
    busy = true;
    body.replaceChildren(...Array.from({ length: 8 }, () => {
      const skeleton = node('div', 'prts-result prts-skeleton');
      skeleton.append(node('span', 'prts-skeleton-icon'), node('span', 'prts-skeleton-lines'));
      return skeleton;
    }));
    try {
      if (!id && !filter.value.trim()) await renderLanding(active.signal);
      else {
        const response = await fetchNode(id, 0, active.signal);
        if (disposed || active !== controller) return;
        info = response.node; items = response.items; nextOffset = response.next_offset; totalFiltered = response.total;
        busy = false;
        render();
      }
      if (!disposed && active === controller) body.scrollTop = scrollMemory.get(id) ?? 0;
    } catch (error) {
      if (disposed || active !== controller || active.signal.aborted) return;
      const notice = node('div', 'prts-notice prts-notice-error');
      notice.append(iconElement(ICONS.alert), node('span', '', plainError(error)));
      const retry = node('button', 'prts-link-button', id && info?.path.length ? '返回上一级' : '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => void open(id ? info?.path.at(-2)?.id ?? '' : ''));
      notice.append(retry);
      body.replaceChildren(notice);
    } finally {
      if (!disposed && active === controller) busy = false;
    }
  }

  async function loadMore() {
    if (busy || nextOffset === null) return;
    const active = controller ?? new AbortController();
    busy = true; render();
    try {
      const response = await fetchNode(current, nextOffset, active.signal);
      if (disposed || active !== controller) return;
      items = [...items, ...response.items]; nextOffset = response.next_offset; totalFiltered = response.total;
    } catch (error) {
      if (!disposed && !active.signal.aborted) status.textContent = `加载未完成：${plainError(error)}`;
    } finally {
      if (!disposed) { busy = false; render(); }
    }
  }
  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) void loadMore(); }, { root: body, rootMargin: '0px 0px 200px 0px' })
    : undefined;

  filter.addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => void open(current, true), 200);
  });

  renderCrumbs();
  const navigate = (params: unknown) => {
    const target = (params as BrowsePageOptions['params'])?.node;
    void open(typeof target === 'string' ? target : current);
  };
  navigate(options.params);
  return { update: navigate, dispose() { disposed = true; controller?.abort(); observer?.disconnect(); clearTimeout(filterTimer); root.remove(); } };
}
