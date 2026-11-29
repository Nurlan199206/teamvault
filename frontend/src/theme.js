// Color theme: 'auto' follows the operating system, 'light' / 'dark' are fixed.
// The choice is kept in the browser and applied as <html data-theme="…"> (see styles.css).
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
