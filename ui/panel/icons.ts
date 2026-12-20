/** Small stroke icons for sidebar pages; currentColor, 16px viewBox. */
const svg = (body: string) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  search: svg('<circle cx="7" cy="7" r="4.25"/><path d="M10.2 10.2 13.5 13.5"/>'),
  story: svg('<path d="M2.5 3.5c1.8-.7 3.6-.7 5.5.5v9c-1.9-1.2-3.7-1.2-5.5-.5z"/><path d="M13.5 3.5c-1.8-.7-3.6-.7-5.5.5v9c1.9-1.2 3.7-1.2 5.5-.5z"/>'),
  character: svg('<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4"/>'),
  wiki: svg('<path d="M4 2.5h6l2.5 2.5v8.5H4z"/><path d="M10 2.5V5h2.5M6 8h4.5M6 10.5h4.5"/>'),
  entity: svg('<path d="m8 2 5.2 3v6L8 14l-5.2-3V5z"/><path d="M2.8 5 8 8l5.2-3M8 8v6"/>'),
  timeline: svg('<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/>'),
  web: svg('<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.6 1.6 2.3 3.4 2.3 5.5S9.6 11.9 8 13.5C6.4 11.9 5.7 10.1 5.7 8S6.4 4.1 8 2.5"/>'),
  cloud: svg('<path d="M4.5 12h7a2.5 2.5 0 0 0 .3-5A3.8 3.8 0 0 0 4.5 7.6 2.2 2.2 0 0 0 4.5 12"/>'),
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/>'),
  target: svg('<circle cx="8" cy="8" r="5"/><circle cx="8" cy="8" r="1.6"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2"/>'),
  up: svg('<path d="m4.5 9.5 3.5-3.5 3.5 3.5"/>'),
  down: svg('<path d="m4.5 6.5 3.5 3.5 3.5-3.5"/>'),
  left: svg('<path d="m9.5 4.5-3.5 3.5 3.5 3.5"/>'),
  right: svg('<path d="m6.5 4.5 3.5 3.5-3.5 3.5"/>'),
  sliders: svg('<path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6"/><circle cx="10.5" cy="4.5" r="1.5"/><circle cx="5.5" cy="11.5" r="1.5"/>'),
  language: svg('<path d="M2.5 4h6M5.5 2.5V4M7.5 4c-.3 2.3-1.7 4.4-4 5.5"/><path d="M3 6.8c1 1.7 2.4 2.8 4.3 3.4"/><path d="m9 13.5 2.2-5 2.2 5M9.8 11.8h3"/>'),
  alert: svg('<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.5M8 10.8v.2"/>'),
} as const;

export function kindIcon(kind?: string, origin?: string) {
  if (origin === 'web') return ICONS.web;
  switch (kind) {
    case 'story': case 'original_story': case 'official_story': case 'mission': case 'collection': return ICONS.story;
    case 'character_bundle': case 'character_wiki': return ICONS.character;
    case 'reviewed_wiki': case 'wiki_curated': return ICONS.wiki;
    case 'entity_profile': return ICONS.entity;
    case 'timeline': return ICONS.timeline;
    default: return ICONS.wiki;
  }
}

export function iconElement(markup: string, className = 'prts-icon') {
  const span = document.createElement('span');
  span.className = className;
  span.innerHTML = markup;
  return span;
}
