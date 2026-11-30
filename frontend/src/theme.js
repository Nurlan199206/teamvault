// Color theme: 'auto' follows the operating system, 'light' / 'dark' are fixed.
// The choice is kept in the browser and applied as <html data-theme="…"> (see styles.css).
// Button color (accent) and interface tint (tone) work the same way, via data-accent / data-tone.
import { useCallback, useState } from 'react';

const KEY = 'tv.theme';
export const THEMES = ['auto', 'light', 'dark'];

export function getTheme() {
  const t = localStorage.getItem(KEY);
  return THEMES.includes(t) ? t : 'auto';
}

export function applyTheme(t) {
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}

export function useTheme() {
  const [theme, setThemeState] = useState(getTheme);
  const setTheme = useCallback((t) => {
    try { localStorage.setItem(KEY, t); } catch { /* storage disabled */ }
    applyTheme(t);
    setThemeState(t);
  }, []);
  return [theme, setTheme];
}

// swatch: [light, dark] preview colors; the same values are in styles.css.
export const ACCENTS = [
  { id: 'standard', label: 'Стандартный', swatch: ['#2a56c4', '#e0363f'] },
  { id: 'blue', label: 'Синий', swatch: ['#2a56c4', '#5b84f0'] },
  { id: 'red', label: 'Красный', swatch: ['#c4232c', '#e0363f'] },
  { id: 'green', label: 'Зелёный', swatch: ['#1c7a4d', '#2f9e68'] },
  { id: 'violet', label: 'Фиолетовый', swatch: ['#6b3fc0', '#8f66e0'] },
  { id: 'orange', label: 'Оранжевый', swatch: ['#b45309', '#d9711c'] },
];
export const TONES = [
  { id: 'standard', label: 'Стандартный', swatch: ['#e3e6eb', '#0f0f0f'] },
  { id: 'slate', label: 'Графитовый', swatch: ['#dde3ee', '#1c2028'] },
  { id: 'warm', label: 'Тёплый', swatch: ['#ebe5da', '#221e18'] },
];
const CHOICES = { accent: ACCENTS, tone: TONES };

export function getColor(kind) {
  const v = localStorage.getItem(`tv.${kind}`);
  return CHOICES[kind].some((c) => c.id === v) ? v : 'standard';
}

export function applyColor(kind, v) {
  if (v === 'standard') document.documentElement.removeAttribute(`data-${kind}`);
  else document.documentElement.setAttribute(`data-${kind}`, v);
}

export function useColor(kind) {
  const [value, setValue] = useState(() => getColor(kind));
  const set = useCallback((v) => {
    try { localStorage.setItem(`tv.${kind}`, v); } catch { /* storage disabled */ }
    applyColor(kind, v);
    setValue(v);
  }, [kind]);
  return [value, set];
}
