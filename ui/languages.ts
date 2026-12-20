/** Native names for the official localization codes returned by the corpus API. */
export const LANGUAGE_LABELS: Record<string, string> = {
  CN: '中文', EN: 'English', JP: '日本語', KR: '한국어', TC: '繁體中文',
  MX: 'Español (LatAm)', BR: 'Português (Brasil)', FR: 'Français', DE: 'Deutsch',
  RU: 'Русский', IT: 'Italiano', ID: 'Bahasa Indonesia', TH: 'ไทย', VN: 'Tiếng Việt',
};

export const languageLabel = (code: string) => LANGUAGE_LABELS[code] || code;
