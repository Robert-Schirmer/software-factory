/** Light, dark, or follow the system setting (the default). Remembered in this browser. */
export type Theme = 'system' | 'light' | 'dark';

const STORAGE_KEY = 'software-factory:theme';
export const THEMES: Theme[] = ['system', 'light', 'dark'];

export function savedTheme(): Theme {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

/** Sets data-theme on <html> for an explicit choice; without it, the CSS follows prefers-color-scheme. */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  try {
    if (theme === 'system') window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Storage unavailable (private mode): the choice lasts until reload.
  }
}
