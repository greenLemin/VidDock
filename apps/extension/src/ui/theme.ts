export const THEME_STORAGE_KEY = 'viddock_theme';

export type ThemePreference = 'system' | 'light' | 'dark';

export function normalizeTheme(value: string | null | undefined): ThemePreference {
  if (value === 'light' || value === 'dark') {
    return value;
  }
  return 'system';
}

export function applyColorSchemeMeta(theme: string | null | undefined): ThemePreference {
  const normalized = normalizeTheme(theme);
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    if (meta) {
      meta.content = normalized === 'system' ? 'light dark' : normalized;
    }
  }
  return normalized;
}

function readStoredTheme(): ThemePreference {
  try {
    if (typeof localStorage === 'undefined') return 'system';
    return normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function initColorTheme(onThemeChange?: (theme: ThemePreference) => void): () => void {
  applyColorSchemeMeta(readStoredTheme());

  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }

  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== THEME_STORAGE_KEY && event.key !== null) {
      return;
    }
    const nextTheme = applyColorSchemeMeta(event.key === null ? null : event.newValue);
    onThemeChange?.(nextTheme);
  };

  window.addEventListener('storage', handleStorage);
  return () => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', handleStorage);
    }
  };
}
