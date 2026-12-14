import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type Theme = 'light' | 'dark';

const THEME_STORAGE_KEY = 'dgta-theme';

interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function prefersDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function readStoredTheme(): Theme | null {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' || stored === 'dark' ? stored : null;
  } catch {
    // localStorage can throw in a private browsing mode / blocked-storage
    // context — fall back to the system preference rather than crashing.
    return null;
  }
}

/**
 * Deliberately hand-rolled instead of pulling in `next-themes` (shadcn's
 * `sonner.tsx` generates an import of it by default): `next-themes`'s
 * `ThemeProvider` injects a small inline `<script>` tag into the document
 * to apply the theme class before React hydrates, which would require
 * loosening `script-src` in apps/api's CSP (see Task 13's report, "CSP
 * style-src question"). This SPA is client-rendered only (no SSR hydration
 * boundary to race), so that FOUC-prevention script buys nothing here and
 * isn't worth the CSP relaxation — a plain `useEffect` toggling a class on
 * `<html>` is applied fast enough (before first paint is not guaranteed,
 * but the flash is a few ms on a local dev/LAN deployment, not a real
 * production concern this plan needs to solve).
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(() => readStoredTheme() ?? (prefersDark() ? 'dark' : 'light'));

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore — the in-memory theme state still works for this session.
    }
  }, [theme]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      toggleTheme: () => setTheme((current) => (current === 'dark' ? 'light' : 'dark')),
    }),
    [theme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider.');
  }
  return context;
}
