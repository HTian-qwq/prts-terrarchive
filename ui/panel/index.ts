/** Sidebar pages usable from every skin. Loaded lazily by lib/client.js as window.__PRTS_PANEL__. */
import './panel.css';

export const PANEL_ABI = 1;
export { mountSearchPage } from './search';
export { mountReaderPage } from './reader';
export { mountBrowsePage } from './browse';
export { mountWorkbenchPage } from './workbench';
export type { PageHandle, PanelApi, ReaderTarget } from './common';
