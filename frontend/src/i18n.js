// Interface language: Russian (the source language), English and Chinese.
//
// Strings are written in Russian right in the code and wrapped in t(): t('Сохранить'). The Russian text is
// the key; locales/en.js and locales/zh.js map it to the translation. A key with no translation is shown
// in Russian, so a forgotten string is visible but never breaks the page.
//
// Placeholders: t('Папка «{name}» создана', { name }). A value may be a React node (<b>…</b>); then t()
// returns an array of nodes instead of a string. A translation may also be a function (vars) => string,
// for plural forms.
//
// The choice is kept in the browser; the first visit follows the browser language.
import { Fragment, createElement, useSyncExternalStore } from 'react';
import en from './locales/en.js';
import zh from './locales/zh.js';
import ru from './locales/ru.js';

export const LANGS = [
  { code: 'ru', short: 'RU', name: 'Русский', locale: 'ru-RU' },
  { code: 'en', short: 'EN', name: 'English', locale: 'en-US' },
  { code: 'zh', short: '中', name: '中文', locale: 'zh-CN' },
];
const DICTS = { ru, en, zh };
const KEY = 'tv.lang';

function detect() {
  try {
    const saved = localStorage.getItem(KEY);
    if (DICTS[saved]) return saved;
  } catch { /* storage disabled */ }
  for (const l of navigator.languages || [navigator.language || '']) {
    const code = String(l).toLowerCase().split('-')[0];
    if (DICTS[code]) return code;
  }
  return 'en';
}

let lang = detect();
const listeners = new Set();
document.documentElement.lang = lang;

export const getLang = () => lang;
/** BCP 47 tag of the current language, for dates and sorting. */
export const getLocale = () => LANGS.find((l) => l.code === lang).locale;

export function setLang(code) {
  if (!DICTS[code] || code === lang) return;
  lang = code;
  try { localStorage.setItem(KEY, code); } catch { /* storage disabled */ }
  document.documentElement.lang = code;
  listeners.forEach((fn) => fn());
}

const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
/** Re-renders the component when the language changes. */
export const useLang = () => useSyncExternalStore(subscribe, getLang);

const isNode = (v) => v !== null && typeof v === 'object';

export function t(key, vars) {
  let s = DICTS[lang][key] ?? key;
  if (typeof s === 'function') s = s(vars || {});
  if (!vars) return s;
  const parts = s.split(/\{(\w+)\}/);
  if (!Object.values(vars).some(isNode)) {
    return parts.map((p, i) => (i % 2 ? String(vars[p] ?? `{${p}}`) : p)).join('');
  }
  return parts.map((p, i) => (i % 2 ? createElement(Fragment, { key: i }, vars[p]) : p)).filter((p) => p !== '');
}

/** "5 records" in the current language, with the right plural form. */
export function records(n) {
  if (lang === 'en') return `${n} ${n === 1 ? 'item' : 'items'}`;
  if (lang === 'zh') return `${n} 条记录`;
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return `${n} запись`;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return `${n} записи`;
  return `${n} записей`;
}
