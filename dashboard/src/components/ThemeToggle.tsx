"use client";

import { useEffect, useSyncExternalStore } from "react";
import { IconSun, IconMoonStars } from "@tabler/icons-react";
import { loadTheme, saveTheme, type Theme } from "@/lib/uiPrefs";

// Applies the resolved theme to <html> and keeps Mantine's color-scheme
// attribute in lockstep so Drawer/Burger follow the same palette.
export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.setAttribute("data-mantine-color-scheme", theme);
}

export function resolveInitialTheme(): Theme {
  // identity first: dark unless the reader chose light (ADR-015)
  return loadTheme() ?? "dark";
}

// one shared theme for every control (header, menu, account, settings):
// independent local state left the other controls stale after a toggle
let currentTheme: Theme | null = null;
// once this tab has chosen, the in-memory selection is authoritative: a
// failed persistence write must not resurrect the stale stored value and
// leave the controls reporting a theme the page is not showing
let themeAuthoritative = false;
const themeListeners = new Set<() => void>();

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  const onStorage = () => {
    if (themeAuthoritative) return;
    const stored = loadTheme();
    if (stored && stored !== currentTheme) {
      currentTheme = stored;
      applyTheme(stored);
      themeListeners.forEach((l) => l());
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    themeListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

// pure snapshot: no state change or DOM write during render
function readTheme(): Theme {
  if (!themeAuthoritative) {
    const stored = loadTheme();
    if (stored) return stored;
  }
  return currentTheme ?? resolveInitialTheme();
}

function writeTheme(next: Theme): void {
  currentTheme = next;
  saveTheme(next);
  // the in-memory choice wins only when persistence did not take it —
  // otherwise a stale stored value would resurrect on the next read and
  // leave the controls reporting a theme the page is not showing
  themeAuthoritative = loadTheme() !== next;
  applyTheme(next);
  themeListeners.forEach((listener) => listener());
}

export default function ThemeToggle({ className }: { className?: string }) {
  const theme = useSyncExternalStore(subscribeTheme, readTheme, () => "dark" as Theme);

  // a snapshot can surface an externally stored theme on rerender; apply it
  // to <html> here so controls never report a theme the page is not showing
  useEffect(() => {
    if (document.documentElement.dataset.theme !== theme) applyTheme(theme);
  }, [theme]);

  const toggle = () => {
    writeTheme(theme === "dark" ? "light" : "dark");
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label="Toggle theme"
      aria-pressed={theme === "light"}
      title={`theme: ${theme}`}
      suppressHydrationWarning
      className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-line text-muted transition-colors hover:border-accent/30 hover:text-gold ${className ?? ""}`}
    >
      {theme === "light" ? <IconSun size={18} stroke={1.6} /> : <IconMoonStars size={18} stroke={1.6} />}
    </button>
  );
}
