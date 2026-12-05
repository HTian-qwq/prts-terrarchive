/** Shared plumbing for skin-independent sidebar pages. Pages are plain DOM: the host owns React. */
import type { ArchiveSource } from '../rhine/types';

export type PanelApi = (endpoint: string, payload?: unknown, signal?: AbortSignal) => Promise<any>;

/** Where a reader page opens: a document plus an optional line to centre on. */
export interface ReaderTarget {
  documentId?: string;
  sourceRef?: string;
  title?: string;
  kind?: string;
  line?: number;
  lineEnd?: number;
  dataVersion?: string;
  /** Opened from the directory: the reader shows the document's place and story-order neighbours. */
  browse?: boolean;
}

export interface PageHandle {
  /** Re-navigate an already mounted page (same tab, new params). */
  update(params: unknown): void;
  dispose(): void;
}

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function plainError(error: unknown) {
  const message = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').replace(/^Error:\s*/u, '');
  // The page bundle updates on refresh, but the plugin's server code only on a DSH restart.
  if (/未知 PRTS RPC 端点/u.test(message)) return '插件的服务端还是旧版本，缺少这个功能。请重启 DSH 后刷新页面。';
  return message || '未知错误';
}

/** RPC values arrive bare from the host adapter; older carriers wrapped them. */
export function unwrap(response: any) {
  if (response?.ok === false || response?.error) {
    throw new Error(response?.error?.message || (typeof response?.error === 'string' ? response.error : '') || '请求未完成');
  }
  return response?.response ?? response?.data ?? response;
}

export function hasLocator(target: { documentId?: string; sourceRef?: string }) {
  return Boolean(target.documentId || target.sourceRef);
}

export function readerTarget(source: ArchiveSource): ReaderTarget {
  return { documentId: source.documentId, sourceRef: source.sourceRef, title: source.title, kind: source.kind,
    line: source.readingRange?.start || source.lineStart, lineEnd: source.readingRange?.end || source.lineEnd, dataVersion: source.dataVersion };
}

const KIND_LABELS: Record<string, string> = {
  story: '剧情', original_story: '剧情原文', character_bundle: '角色档案', character_wiki: '角色 Wiki', reviewed_wiki: '审校 Wiki',
  entity_profile: '实体资料', timeline: '时间线', web: '网页', mission: '任务', collection: '合集',
};
export const kindLabel = (kind?: string) => (kind && KIND_LABELS[kind]) || kind || '资料';
export const originLabel = (origin?: string) => origin === 'cloud' ? '云端' : origin === 'web' ? '网页' : '本地';
