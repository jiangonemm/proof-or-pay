import { en, type MessageKey } from './en';
import { zh } from './zh';

export type { MessageKey };

/**
 * Locale registry — the single place languages are wired up.
 *
 * Adding a language:
 *   1. Copy en.ts to <code>.ts and translate every value.
 *      Type it as `Record<MessageKey, string>` (like zh.ts) so the
 *      compiler refuses to build until every key is translated.
 *   2. Import it here and add one line to LOCALES below.
 * The header language switch, browser-language detection and
 * persistence all read from this registry — nothing else changes.
 */
export const LOCALES = {
  en: { label: 'EN', messages: en },
  zh: { label: '中文', messages: zh },
} as const;

export type Locale = keyof typeof LOCALES;

const LS_LANG_KEY = 'proof-or-pay-lang';
const FALLBACK: Locale = 'en';

function isLocale(value: string | null): value is Locale {
  return value !== null && value in LOCALES;
}

/** Saved choice wins; otherwise Chinese browsers get zh, everyone else en. */
function detectLocale(): Locale {
  try {
    const saved = localStorage.getItem(LS_LANG_KEY);
    if (isLocale(saved)) return saved;
  } catch { /* storage unavailable — fall through to browser language */ }
  const nav = (navigator.language ?? '').toLowerCase();
  const match = (Object.keys(LOCALES) as Locale[]).find((code) => nav.startsWith(code));
  return match ?? FALLBACK;
}

let current: Locale = detectLocale();

export function getLocale(): Locale {
  return current;
}

export function setLocale(locale: Locale): void {
  current = locale;
  try { localStorage.setItem(LS_LANG_KEY, locale); } catch { /* non-fatal */ }
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : locale;
}

/**
 * Translate `key`, interpolating {name} placeholders from `params`.
 * Messages may contain trusted inline HTML (<b>, <br/>); parameter
 * values are inserted as-is, so escape user-supplied values first.
 * A key missing in the current locale falls back to English.
 */
export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const template = LOCALES[current].messages[key] ?? LOCALES[FALLBACK].messages[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in params ? String(params[name]) : whole);
}

// Reflect the detected locale on <html lang> from first paint.
document.documentElement.lang = current === 'zh' ? 'zh-CN' : current;
