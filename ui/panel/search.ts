/** User-facing search page: the same executeSearch / cloud retrieval the Agent tools use. */
import type { ArchiveSource } from '../rhine/types';
import { mountManualSearch } from '../rhine/manual-search';
import { hasLocator, kindLabel, node, originLabel, plainError, readerTarget, unwrap, type PageHandle, type PanelApi, type ReaderTarget } from './common';
import { ICONS, iconElement, kindIcon } from './icons';

export interface SearchPageOptions {
  api: PanelApi;
  openReader(target: ReaderTarget): void;
  /** Opens the corpus directory. */
  openBrowse?(): void;
  /** Optional initial query, e.g. from a "search this" action elsewhere. */
  params?: { query?: string };
}

const sourceKey = (source: ArchiveSource) => source.documentUid || source.documentId || source.sourceRef || source.url || source.id;
const EXAMPLES = ['塔露拉', '切尔诺伯格', '博士', '管理员', '源石'];
const GAME_CHIPS: [string, string][] = [['', '两作'], ['arknights', '方舟'], ['endfield', '终末地']];
const TYPE_CHIPS: [string, string][] = [['', '全部'], ['original_story', '剧情'], ['character_bundle', '角色'], ['reviewed_wiki', 'Wiki'], ['entity_profile', '实体'], ['timeline', '时间线']];

/**
 * The form keeps the field names, ids and data attributes that mountManualSearch reads,
 * so request building and option validation stay shared with the Rhine workbench.
 */
const FORM = `
<div class="prts-search-head">
  <label class="prts-field">
    <span class="prts-field-icon">${ICONS.search}</span>
    <input id="rhine-query" name="query" type="search" autocomplete="off" spellcheck="false" aria-label="检索资料"/>
    <button type="submit" class="prts-field-submit" aria-label="检索" title="检索（Enter）">↵</button>
  </label>
  <div class="prts-search-toolbar">
    <div class="prts-segmented" role="group" aria-label="检索来源">
      <button type="button" data-search-mode="local" aria-pressed="true">本地</button><button type="button" data-search-mode="cloud" aria-pressed="false">${ICONS.cloud}云端</button>
    </div>
    <div class="prts-segmented" data-chip-for="games" role="radiogroup" aria-label="游戏范围"></div>
    <button type="button" class="prts-icon-button prts-advanced-toggle" aria-expanded="false" title="高级筛选">${ICONS.sliders}</button>
  </div>
  <div class="prts-chip-row" data-chip-for="resource_types" data-search-for="local" role="radiogroup" aria-label="资料类型"></div>
  <select name="games" hidden><option value="">已启用的资料库</option><option value="arknights">明日方舟</option><option value="endfield">终末地</option></select>
  <details class="rhine-search-advanced prts-advanced"><summary hidden>高级设置</summary>
    <div class="rhine-search-fields prts-advanced-grid">
      <select name="resource_types" hidden><option value=""></option><option value="original_story"></option><option value="character_bundle"></option><option value="reviewed_wiki"></option><option value="entity_profile"></option><option value="timeline"></option></select>
      <label data-search-for="local"><span>匹配方式</span><select name="match_mode"><option value="literal">原文关键词</option><option value="regex">正则表达式</option></select></label>
      <label data-search-for="cloud" hidden><span>检索深度</span><select name="depth"><option value="">服务默认</option><option value="fast">快速</option><option value="standard">标准</option><option value="deep">深入</option></select></label>
      <label data-search-for="cloud" hidden><span>来源范围</span><select name="evidence_policy"><option value="">服务默认</option><option value="mixed">综合资料</option><option value="original_only">仅原文</option></select></label>
      <label data-search-for="cloud" hidden><span>检索方式</span><select name="search_intent"><option value="">自动判断</option><option value="quote_search">台词与引文</option><option value="scene_search">事件与场景</option><option value="single_sentence_search">模糊寻找一句原文</option></select></label>
      <label data-search-for="cloud" hidden><span>候选审核</span><select name="validation"><option value="">服务默认</option><option value="none">跳过审核</option><option value="record_only">记录审核结果</option><option value="llm">启用模型审核</option></select></label>
      <label><span>人物／实体</span><input name="entity_names" placeholder="塔露拉, 科西切" maxlength="2000"/></label>
      <label><span>说话人</span><input name="speakers" placeholder="原文说话人" maxlength="2000"/></label>
      <label><span>活动／篇章</span><input name="activities" placeholder="怒号光明" maxlength="2000"/></label>
      <label data-search-for="cloud" hidden><span>返回上限</span><input name="final_limit" type="number" min="1" max="100" step="1" placeholder="1–100"/></label>
      <label data-search-for="cloud" hidden class="prts-advanced-wide"><span>补充检索词</span><input name="query_variants" placeholder="等义表述，分号分隔" maxlength="4000"/></label>
      <div class="prts-advanced-footer"><span>多项用逗号分隔，只用于本次检索。</span><button type="button" class="rhine-search-reset prts-link-button">恢复默认</button></div>
    </div>
  </details>
  <p class="rhine-query-hint prts-caption"></p>
</div>
<div class="prts-search-meta" role="status" aria-live="polite"></div>
<div class="prts-search-body"></div>`;

/** Search hits arrive wrapped in ⟦⟧; render them as marks without interpreting any markup. */
function highlighted(text: string) {
  const fragment = document.createDocumentFragment();
  const parts = text.split(/(⟦[^⟧]*⟧)/u);
  for (const part of parts) {
    if (part.startsWith('⟦') && part.endsWith('⟧')) fragment.append(node('mark', '', part.slice(1, -1)));
    else if (part) fragment.append(document.createTextNode(part));
  }
  return fragment;
}

export function mountSearchPage(host: HTMLElement, options: SearchPageOptions): PageHandle {
  const root = node('div', 'prts-panel prts-panel-search');
  const form = node('form', 'prts-search-form');
  form.setAttribute('role', 'search');
  form.innerHTML = FORM;
  root.append(form);
  host.replaceChildren(root);
  const input = form.querySelector<HTMLInputElement>('#rhine-query')!;
  const meta = form.querySelector<HTMLElement>('.prts-search-meta')!;
  const body = form.querySelector<HTMLElement>('.prts-search-body')!;
  const advanced = form.querySelector<HTMLDetailsElement>('.prts-advanced')!;
  const advancedToggle = form.querySelector<HTMLButtonElement>('.prts-advanced-toggle')!;
  const controls = mountManualSearch(form, options.api, () => syncChips());

  /** Chips mirror a hidden select so the shared request builder keeps reading form values. */
  const chipGroups = ([['games', GAME_CHIPS], ['resource_types', TYPE_CHIPS]] as const).map(([name, chips]) => {
    const row = form.querySelector<HTMLElement>(`[data-chip-for="${name}"]`)!;
    const select = form.elements.namedItem(name) as HTMLSelectElement;
    const buttons = chips.map(([value, label]) => {
      const button = node('button', name === 'games' ? '' : 'prts-chip', label);
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.addEventListener('click', () => { select.value = value; syncChips(); if (input.value.trim() || results.length) void run(false); });
      row.append(button);
      return { button, value };
    });
    return { select, buttons };
  });
  function syncChips() {
    for (const { select, buttons } of chipGroups) for (const { button, value } of buttons) {
      const option = [...select.options].find(item => item.value === value);
      button.disabled = !!option?.disabled;
      button.setAttribute('aria-checked', String(select.value === value));
    }
  }
  syncChips();
  void controls.refresh().then(syncChips);
  form.querySelector('.rhine-search-reset')!.addEventListener('click', () => {
    for (const { select } of chipGroups) select.value = '';
    syncChips();
  });
  advancedToggle.addEventListener('click', () => { advanced.open = !advanced.open; });
  advanced.addEventListener('toggle', () => advancedToggle.setAttribute('aria-expanded', String(advanced.open)));

  let controller: AbortController | undefined, disposed = false, busy = false, error = '', openedKey = '';
  let results: ArchiveSource[] = [], cursor: unknown, dataVersion: string | undefined, warnings: string[] = [], searched = false;
  let lastRequest: Record<string, unknown> = {}, lastMode: 'local' | 'cloud' = 'local';

  const resultRow = (source: ArchiveSource) => {
    const readable = hasLocator(source);
    const row = node('button', 'prts-result');
    row.type = 'button';
    row.disabled = !readable;
    row.title = readable ? '在阅读器中打开' : '这条结果没有可读取的原文定位';
    row.classList.toggle('is-open', sourceKey(source) === openedKey);
    const icon = iconElement(kindIcon(source.kind, source.origin), 'prts-result-icon');
    const main = node('span', 'prts-result-main');
    const title = node('span', 'prts-result-title', source.title || '未命名资料');
    const info = node('span', 'prts-result-info');
    info.append(node('span', '', kindLabel(source.kind)));
    if (source.origin && source.origin !== 'local') info.append(node('span', 'prts-dot'), node('span', '', originLabel(source.origin)));
    if (source.lineStart) info.append(node('span', 'prts-dot'), node('span', '', `L${source.lineStart}${source.lineEnd && source.lineEnd !== source.lineStart ? `–${source.lineEnd}` : ''}`));
    main.append(title, info);
    const excerpt = (source.excerpt || '').trim();
    if (excerpt) { const text = node('span', 'prts-result-excerpt'); text.append(highlighted(excerpt.slice(0, 320))); main.append(text); }
    row.append(icon, main);
    row.addEventListener('click', () => {
      openedKey = sourceKey(source);
      for (const other of body.querySelectorAll('.prts-result.is-open')) other.classList.remove('is-open');
      row.classList.add('is-open');
      options.openReader(readerTarget(source));
    });
    return row;
  };

  const render = () => {
    meta.replaceChildren();
    if (busy) meta.append(node('span', 'prts-spinner'));
    if (searched && !error) meta.append(node('span', '', busy && !results.length ? '正在检索…'
      : `${results.length} 条结果${cursor ? '+' : ''} · ${lastMode === 'cloud' ? '云端' : '本地'}`));
    for (const warning of warnings) meta.append(node('span', 'prts-meta-warning', warning));

    if (error) {
      const card = node('div', 'prts-notice prts-notice-error');
      card.append(iconElement(ICONS.alert), node('span', '', error));
      const retry = node('button', 'prts-link-button', '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => void run(false));
      card.append(retry);
      body.replaceChildren(card);
      return;
    }
    if (!searched) {
      const empty = node('div', 'prts-empty');
      empty.append(iconElement(ICONS.search, 'prts-empty-icon'), node('p', 'prts-empty-title', '检索 PRTS 资料'),
        node('p', 'prts-empty-text', '剧情原文、干员档案、审校 Wiki、实体与时间线。点结果在旁边打开原文。'));
      const examples = node('div', 'prts-chip-row prts-empty-examples');
      for (const example of EXAMPLES) {
        const chip = node('button', 'prts-chip', example);
        chip.type = 'button';
        chip.addEventListener('click', () => { input.value = example; void run(false); });
        examples.append(chip);
      }
      empty.append(examples);
      if (options.openBrowse) {
        const browse = node('button', 'prts-link-button prts-empty-browse', '或按目录浏览全部资料 →');
        browse.type = 'button';
        browse.addEventListener('click', () => options.openBrowse?.());
        empty.append(browse);
      }
      body.replaceChildren(empty);
      return;
    }
    if (busy && !results.length) {
      body.replaceChildren(...Array.from({ length: 5 }, () => {
        const skeleton = node('div', 'prts-result prts-skeleton');
        skeleton.append(node('span', 'prts-skeleton-icon'), node('span', 'prts-skeleton-lines'));
        return skeleton;
      }));
      return;
    }
    if (!results.length) {
      const empty = node('div', 'prts-empty');
      empty.append(node('p', 'prts-empty-title', '没有找到匹配的资料'), node('p', 'prts-empty-text', '换个关键词，或在高级筛选里放宽范围。'));
      body.replaceChildren(empty);
      return;
    }
    const list = node('div', 'prts-result-list');
    list.append(...results.map(resultRow));
    const rows: HTMLElement[] = [list];
    if (cursor) {
      const more = node('button', 'prts-ghost-button prts-more', busy ? '正在加载…' : '加载更多');
      more.type = 'button'; more.disabled = busy;
      more.addEventListener('click', () => void run(true));
      rows.push(more);
    }
    body.replaceChildren(...rows);
  };

  async function run(append: boolean) {
    let request: Record<string, unknown>;
    try { request = append ? lastRequest : controls.request(input.value.trim()); }
    catch (caught) { searched = true; error = plainError(caught); results = []; render(); input.focus(); return; }
    controller?.abort();
    const current = new AbortController(); controller = current;
    busy = true; error = ''; searched = true;
    if (!append) { results = []; cursor = undefined; dataVersion = undefined; warnings = []; lastRequest = request; lastMode = controls.mode; advanced.open = false; }
    render();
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
      warnings = (data?.warnings || []).map((w: any) => typeof w === 'string' ? w : w?.message || '').filter(Boolean);
    } catch (caught) {
      if (disposed || current !== controller || current.signal.aborted) return;
      error = `检索未完成：${plainError(caught)}`;
    } finally {
      if (!disposed && current === controller) { busy = false; render(); }
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); void run(false); });
  render();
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
