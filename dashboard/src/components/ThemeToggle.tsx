"use client";

import { useSyncExternalStore } from "react";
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
const themeListeners = new Set<() => void>();

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function readTheme(): Theme {
  // a stored choice made outside this store (another mount/session) wins
  const stored = loadTheme();
  if (stored) currentTheme = stored;
  if (currentTheme === null) currentTheme = resolveInitialTheme();
  return currentTheme;
}

function writeTheme(next: Theme): void {
  currentTheme = next;
  saveTheme(next);
  applyTheme(next);
  themeListeners.forEach((listener) => listener());
}

export default function ThemeToggle({ className }: { className?: string }) {
  const theme = useSyncExternalStore(subscribeTheme, readTheme, () => "dark" as Theme);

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
