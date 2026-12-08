/**
 * Investigation workbench page: this turn's sources by citation tier and the tool process,
 * the session's cumulative source rack, and the session's investigation boards.
 * Sources come from the archive snapshot the host derives from the transcript; boards come
 * from the investigation store over RPC and refresh through its long-poll watch.
 */
import type { ArchiveOperation, ArchiveSource, InvestigationSnapshot, InvestigationToolCall } from '../rhine/types';
import { renderReportMarkdown } from '../rhine/report-markdown';
import { hasLocator, kindLabel, node, originLabel, plainError, unwrap, type PageHandle, type PanelApi, type ReaderTarget } from './common';
import { ICONS, iconElement, kindIcon } from './icons';

export interface WorkbenchPageOptions {
  api: PanelApi;
  sessionId: string;
  openReader(target: ReaderTarget): void;
  openBrowse?(): void;
  snapshot?: InvestigationSnapshot;
}
export interface WorkbenchHandle extends PageHandle {
  setSnapshot(snapshot: InvestigationSnapshot): void;
}

type View = 'turn' | 'rack' | 'boards';
interface BoardSummary { id: string; title: string; objective: string; clueCount: number; reportVersion: number; reportStale: boolean; pendingEvidenceCount: number; boxCount?: number; materialCount?: number; updatedAt: string; run?: { status: string; turnId?: string } | null; inThisSession?: boolean; sessionCount?: number }
interface ClueSource { id: string; title: string; kind?: string; origin?: string; documentId?: string; sourceRef?: string; url?: string; dataVersion?: string; lineStart?: number }
interface Clue { id: string; kind: string; title: string; summary: string; detail: string; interpretation: string; status: string; importance: string; sources: { source_id: string; quote?: string; line_start?: number; line_end?: number }[]; authoredBy: string }
interface Relation { id: string; from: string; to: string; type: string; label: string }
interface Citation { turn: string; sources: { source_id: string; line_start?: number; line_end?: number; note?: string; source: ClueSource & { documentUid?: string; excerpt?: string } }[] }

const PHASES: Record<string, string> = { searching: '正在检索', reading: '正在阅读原文', synthesizing: '正在整理回答', complete: '已完成', error: '未完成', idle: '等待提问' };
const OUTCOMES: Record<string, string> = { interrupted: '已停止', error: '未完成' };
const TOOL_LABELS: Record<string, string> = {
  corpus_search: '本地检索', corpus_read: '阅读原文', cloud_search: '云端检索', cloud_inspect: '云端详情', timeline_search: '时间线',
  corpus_navigate: '主线目录', corpus_i18n: '多语言对照', web_search: '网页搜索', web_fetch: '读取网页',
  cite_sources: '登记回答依据', investigation_get: '回看调查板', investigation_open: '打开调查板', investigation_stage: '证据定级', investigation_update: '整理线索', investigation_publish: '发布报告',
};
const CLUE_KINDS: Record<string, string> = { excerpt: '原文', finding: '发现', time: '时间', relation: '关系', question: '疑问', contrast: '对照' };
const INTERPRETATION: Record<string, string> = { observation: '事实', inference: '推断', question: '待解' };
const RELATIONS: Record<string, string> = { supports: '支持', contradicts: '矛盾', precedes: '先于', relates: '相关' };

const sourceKey = (source: ArchiveSource) => source.id || source.documentUid || source.documentId || source.url || source.title;
const firstLine = (source: ArchiveSource) => source.readingRange?.start || source.readRanges?.[0]?.start || source.ranges?.[0]?.start || source.lineStart;
const duration = (start?: number, end?: number) => {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
  const ms = Math.max(0, (end as number) - (start as number));
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
};

export function mountWorkbenchPage(host: HTMLElement, options: WorkbenchPageOptions): WorkbenchHandle {
  const root = node('div', 'prts-panel prts-panel-workbench');
  const header = node('header', 'prts-workbench-header');
  const status = node('div', 'prts-workbench-status');
  const question = node('div', 'prts-workbench-question');
  const tabs = node('div', 'prts-segmented prts-workbench-tabs');
  tabs.setAttribute('role', 'tablist');
  const tabButtons = new Map<View, HTMLButtonElement>();
  for (const [view, label] of [['turn', '本轮'], ['rack', '资料架'], ['boards', '调查板']] as [View, string][]) {
    const button = node('button');
    button.type = 'button'; button.setAttribute('role', 'tab'); button.dataset.view = view;
    button.append(node('span', '', label), node('span', 'prts-count'));
    button.addEventListener('click', () => { view !== active && select(view); });
    tabButtons.set(view, button);
    tabs.append(button);
  }
  header.append(status, question, tabs);
  const body = node('div', 'prts-workbench-body');
  root.append(header, body);
  host.replaceChildren(root);

  let active: View = 'turn', snapshot: InvestigationSnapshot | undefined = options.snapshot, disposed = false;
  let rendered = '', rackFilter = '', expandedFound = false;
  let boards: BoardSummary[] = [], boardsLoaded = false, boardsError = '', openBoard: string | null = null, boardsTruncated = false;
  let citations: Citation[] = [];
  let boardDetail: { overview: any; clues: Clue[]; relations: Relation[]; sources: Map<string, ClueSource>; report?: any } | null = null;
  let boardController: AbortController | undefined, watchController: AbortController | undefined, commitSeq = 0;
  /** The store revision the loaded listing reflects; -1 until a listing has loaded. */
  let cursor = -1;
  /** The listing on screen missed a change because its last load failed; the watch retries it. */
  let listingStale = false;
  /** Cut by code point, so an emoji on the boundary is never split into a lone surrogate. */
  const clip = (text: string, max: number) => { const chars = Array.from(text); return chars.length > max ? `${chars.slice(0, max).join('')}…` : text; };

  const sourceRow = (source: ArchiveSource, tier?: string) => {
    const readable = hasLocator(source) || !!source.url;
    const row = node(source.url && !hasLocator(source) ? 'a' : 'button', `prts-result prts-source-row${tier ? ` is-${tier}` : ''}`);
    if (row instanceof HTMLAnchorElement) { row.href = source.url!; row.target = '_blank'; row.rel = 'noopener noreferrer'; }
    else { (row as HTMLButtonElement).type = 'button'; (row as HTMLButtonElement).disabled = !readable; }
    row.title = readable ? (source.url && !hasLocator(source) ? '在新窗口打开网页' : '在阅读器中打开') : '没有可读取的原文定位';
    const main = node('span', 'prts-result-main');
    main.append(node('span', 'prts-result-title', source.title || '未命名资料'));
    const info = node('span', 'prts-result-info');
    info.append(node('span', '', kindLabel(source.kind)));
    if (source.origin && source.origin !== 'local') info.append(node('span', 'prts-dot'), node('span', '', originLabel(source.origin)));
    const ranges = source.readRanges?.length ? source.readRanges : source.ranges || [];
    if (ranges.length) info.append(node('span', 'prts-dot'), node('span', '', ranges.slice(0, 3).map(r => r.start === r.end ? `L${r.start}` : `L${r.start}–${r.end}`).join('、') + (ranges.length > 3 ? '…' : '')));
    main.append(info);
    const excerpt = (source.excerpt || '').replace(/[⟦⟧]/gu, '').trim();
    if (excerpt && tier !== 'found') main.append(node('span', 'prts-result-excerpt', excerpt.slice(0, 200)));
    row.append(iconElement(kindIcon(source.kind, source.origin), 'prts-result-icon'), main);
    if (row instanceof HTMLButtonElement) row.addEventListener('click', () => options.openReader({
      documentId: source.documentId, sourceRef: source.sourceRef, title: source.title, kind: source.kind, line: firstLine(source),
      lineEnd: source.readRanges?.[0]?.end, dataVersion: source.dataVersion,
    }));
    return row;
  };

  const section = (title: string, count: number, hint: string, children: HTMLElement[], extra?: HTMLElement) => {
    const block = node('section', 'prts-wb-section');
    const head = node('div', 'prts-wb-section-head');
    head.append(node('h3', '', title), node('span', 'prts-count', String(count)));
    if (hint) head.append(node('span', 'prts-wb-hint', hint));
    block.append(head);
    if (children.length) { const list = node('div', 'prts-result-list'); list.append(...children); block.append(list); }
    else block.append(node('p', 'prts-wb-empty', '无'));
    if (extra) block.append(extra);
    return block;
  };

  const operationRow = (operation: ArchiveOperation | InvestigationToolCall) => {
    const row = node('div', `prts-op is-${operation.state}`);
    const marker = node('span', 'prts-op-marker');
    if (operation.state === 'active') marker.append(node('span', 'prts-spinner'));
    else marker.append(iconElement(operation.state === 'error' ? ICONS.alert : ('kind' in operation && operation.kind === 'read' ? ICONS.story : ICONS.search)));
    const main = node('div', 'prts-op-main');
    const head = node('div', 'prts-op-head');
    head.append(node('span', 'prts-op-tool', TOOL_LABELS[operation.tool] || operation.tool));
    const time = duration(operation.startedAt, operation.completedAt);
    if (time) head.append(node('span', 'prts-op-time', time));
    if ('sourceIds' in operation && operation.sourceIds.length) head.append(node('span', 'prts-op-time', `${operation.sourceIds.length} 份资料`));
    main.append(head);
    if (operation.query) main.append(node('div', 'prts-op-query', operation.query));
    row.append(marker, main);
    return row;
  };

  const currentTurn = () => snapshot?.investigationId?.startsWith('turn:') ? snapshot.investigationId.slice(5) : '';
  /** The Agent's declared answer sources for this turn, as rows with the cited lines as reading range. */
  const declared = (): ArchiveSource[] => (citations.find(row => row.turn === currentTurn())?.sources || []).map(ref => ({
    id: ref.source.id, title: ref.source.title, kind: ref.source.kind || 'source', origin: (ref.source.origin as ArchiveSource['origin']) || 'local', state: 'cited',
    documentId: ref.source.documentId, documentUid: ref.source.documentUid, sourceRef: ref.source.sourceRef, url: ref.source.url, dataVersion: ref.source.dataVersion,
    excerpt: ref.note || '', ...(ref.line_start ? { readRanges: [{ start: ref.line_start, end: ref.line_end || ref.line_start }], readingRange: { start: ref.line_start, end: ref.line_end || ref.line_start } } : {}),
  }));
  const identity = (source: ArchiveSource) => source.documentUid || source.documentId || source.url || source.title;

  function renderTurn() {
    const s = snapshot;
    if (!s || (!s.question && !s.sources?.length && !s.toolCalls?.length)) {
      const empty = node('div', 'prts-empty');
      empty.append(iconElement(ICONS.search, 'prts-empty-icon'), node('p', 'prts-empty-title', '还没有调查记录'),
        node('p', 'prts-empty-text', 'Agent 检索、阅读资料后，这里会列出本轮引用、读过和检索到的资料，以及调查过程。'));
      if (options.openBrowse) { const link = node('button', 'prts-link-button prts-empty-browse', '先去浏览资料 →'); link.type = 'button'; link.addEventListener('click', () => options.openBrowse?.()); empty.append(link); }
      return [empty];
    }
    const used = declared();
    const reported = new Set(used.map(identity));
    const turn = (s.turnSources || []).filter(source => !reported.has(identity(source)));
    const read = turn.filter(source => source.state === 'read' || source.agentRead || source.readRanges?.length);
    const readKeys = new Set(read.map(sourceKey));
    const found = turn.filter(source => !readKeys.has(sourceKey(source)));
    const foundRows = (expandedFound ? found : found.slice(0, 6)).map(source => sourceRow(source, 'found'));
    let more: HTMLElement | undefined;
    if (found.length > 6) {
      more = node('button', 'prts-ghost-button prts-more', expandedFound ? '收起' : `展开其余 ${found.length - 6} 条`);
      (more as HTMLButtonElement).type = 'button';
      more.addEventListener('click', () => { expandedFound = !expandedFound; render(true); });
    }
    // Research tools form the timeline; everything else (shell, files, jobs…) is summarised in one line.
    const operations = s.operations || [];
    const calls = (s.toolCalls || []).filter(call => !operations.some(op => op.id === call.id));
    const research = [...operations, ...calls.filter(call => TOOL_LABELS[call.tool])]
      .sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
    const others = new Map<string, number>();
    for (const call of calls) if (!TOOL_LABELS[call.tool]) others.set(call.tool, (others.get(call.tool) ?? 0) + 1);
    const timeline = node('section', 'prts-wb-section');
    const timelineHead = node('div', 'prts-wb-section-head');
    timelineHead.append(node('h3', '', '调查过程'), node('span', 'prts-count', String(research.length)));
    timeline.append(timelineHead);
    const ops = node('div', 'prts-op-list');
    ops.append(...research.map(operationRow));
    if (!research.length) ops.append(node('p', 'prts-wb-empty', '本轮没有检索或阅读资料'));
    timeline.append(ops);
    if (others.size) timeline.append(node('p', 'prts-wb-others', `其他工具：${[...others].map(([tool, count]) => count > 1 ? `${tool} ×${count}` : tool).join('、')}`));
    return [
      section('回答依据', used.length, used.length ? 'Agent 登记的本轮回答所用资料' : s.running ? '回答完成前登记' : '本轮回答未登记资料', used.map(source => sourceRow(source, 'cited'))),
      section('已读', read.length, '读过原文但未在回答中引用', read.map(source => sourceRow(source, 'read'))),
      section('检索到', found.length, '只出现在检索结果中', foundRows, more),
      timeline,
    ];
  }

  function renderRack() {
    const all = snapshot?.sources || [];
    const filterField = node('label', 'prts-field prts-field-compact prts-wb-filter');
    filterField.append(iconElement(ICONS.search, 'prts-field-icon'));
    const input = node('input');
    input.type = 'search'; input.placeholder = '筛选资料标题'; input.value = rackFilter;
    input.addEventListener('input', () => { rackFilter = input.value; render(true); requestAnimationFrame(() => { const next = body.querySelector<HTMLInputElement>('.prts-wb-filter input'); next?.focus(); next?.setSelectionRange(next.value.length, next.value.length); }); });
    filterField.append(input);
    const query = rackFilter.trim().toLowerCase();
    const visible = query ? all.filter(source => `${source.title} ${source.excerpt}`.toLowerCase().includes(query)) : all;
    const tier = (state: string) => visible.filter(source => (source.state || 'found') === state);
    return [filterField,
      section('曾被引用', tier('cited').length, '', tier('cited').map(source => sourceRow(source, 'cited'))),
      section('已读', tier('read').length, '', tier('read').map(source => sourceRow(source, 'read'))),
      section('检索到', tier('found').length, '', tier('found').slice(0, 200).map(source => sourceRow(source, 'found')))];
  }

  function renderBoards(): HTMLElement[] {
    if (boardsError) {
      const notice = node('div', 'prts-notice prts-notice-error');
      notice.append(iconElement(ICONS.alert), node('span', '', boardsError));
      const retry = node('button', 'prts-link-button', '重试'); retry.type = 'button'; retry.addEventListener('click', () => void loadBoards());
      notice.append(retry);
      return [notice];
    }
    if (!boardsLoaded) return [node('div', 'prts-reader-skeleton'), node('div', 'prts-reader-skeleton')];
    if (openBoard && boardDetail) return renderBoardDetail();
    if (!boards.length) {
      const empty = node('div', 'prts-empty');
      empty.append(iconElement(ICONS.entity, 'prts-empty-icon'), node('p', 'prts-empty-title', '本会话还没有调查板'),
        node('p', 'prts-empty-text', '整理跨章节的大事件、多方关系或时间线时，Agent 会自行建立调查板并保存带出处的线索。调查板在所有 PRTS 会话间共享，换个会话也能接着整理。'));
      return [empty];
    }
    const list = node('div', 'prts-board-list');
    if (boardsTruncated) list.append(node('p', 'prts-wb-more', `仅列出最近更新的 ${boards.length} 块调查板`));
    for (const board of boards) {
      const card = node('button', 'prts-board-card');
      card.type = 'button';
      const head = node('div', 'prts-board-head');
      head.append(node('span', 'prts-board-title', board.title));
      if (board.run?.status === 'running') head.append(node('span', 'prts-tag prts-tag-live', '整理中'));
      else if (board.inThisSession) head.append(node('span', 'prts-tag', '本会话'));
      card.append(head, node('p', 'prts-board-objective', board.objective));
      const meta = node('div', 'prts-result-info');
      meta.append(node('span', '', `${board.clueCount} 条线索`));
      if (board.reportVersion) meta.append(node('span', 'prts-dot'), node('span', '', `报告 v${board.reportVersion}${board.reportStale ? '（有新线索）' : ''}`));
      // The board's evidence box (read / related / key) and how much of it no clue uses yet.
      if (board.boxCount) meta.append(node('span', 'prts-dot'), node('span', '', `证据盒 ${board.boxCount} 份${board.pendingEvidenceCount ? `（${board.pendingEvidenceCount} 份待整理）` : ''}`));
      else if (board.pendingEvidenceCount) meta.append(node('span', 'prts-dot'), node('span', '', `${board.pendingEvidenceCount} 份待整理`));
      if ((board.sessionCount || 0) > 1) meta.append(node('span', 'prts-dot'), node('span', '', `${board.sessionCount} 个会话`));
      card.append(meta);
      card.addEventListener('click', () => void loadBoard(board.id));
      list.append(card);
    }
    return [list];
  }

  function renderBoardDetail(): HTMLElement[] {
    const detail = boardDetail!;
    const overview = detail.overview;
    const back = node('button', 'prts-ghost-button prts-board-back');
    back.type = 'button'; back.append(iconElement(ICONS.left), node('span', '', '全部调查板'));
    back.addEventListener('click', () => { openBoard = null; boardDetail = null; render(true); });
    const head = node('div', 'prts-board-detail-head');
    head.append(node('h3', 'prts-board-title', overview.title), node('p', 'prts-board-objective', overview.objective));
    const blocks: HTMLElement[] = [back, head];
    if (overview.open_questions?.length) {
      const questions = node('section', 'prts-wb-section');
      const qhead = node('div', 'prts-wb-section-head'); qhead.append(node('h3', '', '待解问题'), node('span', 'prts-count', String(overview.open_questions.length)));
      const list = node('ul', 'prts-question-list');
      for (const item of overview.open_questions) list.append(node('li', '', String(item)));
      questions.append(qhead, list);
      blocks.push(questions);
    }
    const live = detail.clues.filter(clue => !['retracted', 'superseded'].includes(clue.status));
    const order = { key: 0, supporting: 1, background: 2 } as Record<string, number>;
    live.sort((a, b) => (order[a.importance] ?? 3) - (order[b.importance] ?? 3));
    const titles = new Map(detail.clues.map(clue => [clue.id, clue.title]));
    const clueCards = live.map(clue => {
      const card = node('article', `prts-clue is-${clue.importance} is-${clue.interpretation}`);
      const top = node('div', 'prts-clue-top');
      top.append(node('span', 'prts-clue-id', clue.id), node('span', 'prts-tag', CLUE_KINDS[clue.kind] || clue.kind),
        node('span', `prts-tag prts-interp-${clue.interpretation}`, INTERPRETATION[clue.interpretation] || clue.interpretation));
      if (clue.authoredBy === 'user') top.append(node('span', 'prts-tag', '用户'));
      card.append(top, node('h4', 'prts-clue-title', clue.title));
      if (clue.summary) card.append(node('p', 'prts-clue-summary', clue.summary));
      if (clue.detail && clue.detail !== clue.summary) {
        const more = node('details', 'prts-clue-detail');
        more.append(node('summary', '', '展开说明'), node('p', '', clue.detail));
        card.append(more);
      }
      const refs = clue.sources.map(ref => {
        const source = detail.sources.get(ref.source_id);
        const chip = node('button', 'prts-source-chip');
        chip.type = 'button';
        const line = ref.line_start ? ` 第 ${ref.line_start}${ref.line_end && ref.line_end !== ref.line_start ? `–${ref.line_end}` : ''} 行` : '';
        chip.textContent = `《${source?.title || ref.source_id}》${line}`;
        if (ref.quote) chip.title = ref.quote;
        const target: ReaderTarget = { documentId: source?.documentId, sourceRef: source?.sourceRef, title: source?.title, kind: source?.kind, line: ref.line_start, lineEnd: ref.line_end, dataVersion: source?.dataVersion };
        if (source?.url && !hasLocator(target)) chip.addEventListener('click', () => window.open(source.url, '_blank', 'noopener'));
        else if (hasLocator(target)) chip.addEventListener('click', () => options.openReader(target));
        else chip.disabled = true;
        return chip;
      });
      if (refs.length) { const row = node('div', 'prts-clue-sources'); row.append(...refs); card.append(row); }
      const links = detail.relations.filter(relation => relation.from === clue.id);
      if (links.length) {
        const row = node('div', 'prts-clue-links');
        for (const relation of links) row.append(node('span', `prts-relation is-${relation.type}`, `${RELATIONS[relation.type] || relation.type} ${relation.to} ${titles.get(relation.to) || ''}${relation.label ? `（${relation.label}）` : ''}`));
        card.append(row);
      }
      return card;
    });
    const clues = node('section', 'prts-wb-section');
    const chead = node('div', 'prts-wb-section-head'); chead.append(node('h3', '', '线索'), node('span', 'prts-count', String(live.length)));
    clues.append(chead);
    if (clueCards.length) { const list = node('div', 'prts-clue-list'); list.append(...clueCards); clues.append(list); }
    else clues.append(node('p', 'prts-wb-empty', '还没有线索'));
    blocks.push(clues);
    if (detail.report) {
      const report = node('section', 'prts-wb-section');
      const rhead = node('div', 'prts-wb-section-head'); rhead.append(node('h3', '', `报告 v${detail.report.version}`), node('span', 'prts-wb-hint', detail.report.title));
      const content = node('div', 'prts-report rhine-markdown');
      renderReportMarkdown(content, detail.report.markdown);
      report.append(rhead, content);
      blocks.push(report);
    }
    return blocks;
  }

  const signature = () => JSON.stringify([active, rackFilter, expandedFound, openBoard, boardsLoaded, boardsError, boardsTruncated, boards, citations, boardDetail ? commitSeq : 0,
    active === 'boards' ? 0 : [snapshot?.phase, snapshot?.outcome, snapshot?.question, snapshot?.sources?.length, snapshot?.turnSources?.length, snapshot?.reportSources?.length,
      (snapshot?.operations || []).map(op => [op.id, op.state, op.sourceIds.length]), (snapshot?.toolCalls || []).map(call => [call.id, call.state]),
      active === 'rack' ? (snapshot?.sources || []).map(source => [source.id, source.state]) : 0]]);

  function renderHeader() {
    const s = snapshot;
    status.replaceChildren();
    const phase = s?.running ? s.phase : s?.outcome && OUTCOMES[s.outcome] ? s.outcome : s?.phase;
    if (s?.running) status.append(node('span', 'prts-spinner'));
    status.append(node('span', `prts-wb-phase is-${phase || 'idle'}`, OUTCOMES[phase || ''] || PHASES[phase || 'idle'] || '等待提问'));
    if (s?.running && s.query) status.append(node('span', 'prts-wb-current', s.query));
    // What this turn investigates: the objective the Agent wrote for the board this turn works on,
    // and until a board is in use, the question as asked. No model is called for this line.
    const turn = currentTurn();
    const working = turn ? boards.filter(board => board.run && String(board.run.turnId ?? '') === turn)
      .sort((a, b) => Number(b.run?.status === 'running') - Number(a.run?.status === 'running'))[0] : undefined;
    const asked = (s?.question || '').replace(/\s+/gu, ' ').trim();
    question.replaceChildren();
    // Both lines are clamped in the header; the full text is on hover.
    const objective = (working?.objective || '').replace(/\s+/gu, ' ').trim();
    if (working && objective) {
      const text = node('span', 'prts-wb-goal', clip(objective, 300));
      text.title = objective;
      question.append(node('span', 'prts-wb-goal-label', '调查目标'), text);
    } else if (asked) {
      const text = node('span', 'prts-wb-goal is-question', clip(asked, 160));
      text.title = asked;
      question.append(node('span', 'prts-wb-goal-label', '本轮问题'), text);
    }
    question.hidden = !question.childElementCount;
    const counts: Record<View, number> = { turn: (s?.turnSources?.length || 0) + declared().filter(r => !(s?.turnSources || []).some(t => identity(t) === identity(r))).length, rack: s?.sources?.length || 0, boards: boards.length };
    for (const [view, button] of tabButtons) {
      button.setAttribute('aria-selected', String(view === active));
      button.setAttribute('aria-pressed', String(view === active));
      button.querySelector('.prts-count')!.textContent = counts[view] ? String(counts[view]) : '';
    }
  }

  function render(force = false) {
    renderHeader();
    const next = signature();
    if (!force && next === rendered) return;
    rendered = next;
    const scroll = body.scrollTop;
    body.replaceChildren(...(active === 'turn' ? renderTurn() : active === 'rack' ? renderRack() : renderBoards()));
    body.scrollTop = scroll;
  }

  function select(view: View) {
    active = view;
    body.scrollTop = 0;
    render(true);
  }

  /** Loads the board listing; false only when the load failed (a superseded load counts as handled). */
  async function loadBoards(): Promise<boolean> {
    boardController?.abort();
    const controller = new AbortController(); boardController = controller;
    let ok = true;
    try {
      // The library is shared by every session; ask for as many boards as one listing may carry.
      const value = unwrap(await options.api('investigation.get', { session_id: options.sessionId, limit: 128 }, controller.signal));
      if (disposed || controller !== boardController) return true;
      boards = value?.boards || []; citations = value?.citations || []; boardsLoaded = true; boardsError = '';
      boardsTruncated = value?.nextCursor !== null && value?.nextCursor !== undefined;
      cursor = Number(value?.commitSeq) || 0;
      listingStale = false;
      if (openBoard) await loadBoard(openBoard, true);
    } catch (error) {
      if (disposed || controller.signal.aborted) return true;
      boardsError = `调查板读取失败：${plainError(error)}`;
      listingStale = true; ok = false;
    }
    render(true);
    startWatch();
    return ok;
  }

  async function loadBoard(id: string, quiet = false) {
    const controller = boardController ?? new AbortController();
    try {
      // The UI read of one board returns the whole board with the sources its clues cite.
      const value = unwrap(await options.api('investigation.get', { session_id: options.sessionId, board_id: id }, controller.signal));
      if (disposed) return;
      const board = value?.board || {};
      openBoard = id;
      boardDetail = { overview: { title: board.title, objective: board.objective, open_questions: board.openQuestions || [] },
        clues: board.clues || [], relations: board.relations || [], report: board.reports?.at(-1),
        sources: new Map((value?.sources || []).map((source: ClueSource) => [source.id, source])) };
      commitSeq++;
    } catch (error) {
      if (!quiet && !disposed) boardsError = `调查板读取失败：${plainError(error)}`;
    }
    if (!quiet) render(true);
  }

  /** Long-polls the investigation store so boards written by the Agent appear without a reload. */
  function startWatch() {
    if (watchController || disposed) return;
    const controller = new AbortController(); watchController = controller;
    // The watch continues from the revision of the listing on screen, so no change falls between
    // loading and watching, including the very first write of a store that reported revision 0.
    // The cursor only advances with a listing that loaded; a failed load is retried after a pause.
    const pause = () => new Promise(resolve => setTimeout(resolve, 5000));
    const loop = async () => {
      while (!disposed && !controller.signal.aborted) {
        try {
          if (listingStale) {
            if (!(await loadBoards())) await pause();
            continue;
          }
          const value = unwrap(await options.api('investigation.watch', { session_id: options.sessionId, after: Math.max(0, cursor) }, controller.signal));
          if (disposed || controller.signal.aborted) return;
          const next = Number(value?.commitSeq) || 0;
          if (next > cursor && !(await loadBoards())) await pause();
        } catch {
          if (disposed || controller.signal.aborted) return;
          await pause();
        }
      }
    };
    void loop();
  }

  render(true);
  void loadBoards();
  return {
    setSnapshot(next) {
      const ended = snapshot?.running && !next.running;
      snapshot = next;
      render();
      if (ended && boardsLoaded) void loadBoards();
    },
    update() { /* navigation params carry nothing for this page */ },
    dispose() { disposed = true; boardController?.abort(); watchController?.abort(); root.remove(); },
  };
}
