/**
 * The design tokens as data. `globals.css` owns the values that paint the
 * document; this module is the same palette for JavaScript consumers (the
 * Mantine bridge, charts, tests). `tokens.test.ts` parses the stylesheet and
 * fails when the two disagree, so a colour change is one edit plus a test run
 * rather than a grep across every component.
 */

export type ThemeName = "dark" | "light";

export interface Palette {
  background: string;
  surface: string;
  raised: string;
  foreground: string;
  muted: string;
  accent: string;
  ok: string;
  warn: string;
  danger: string;
  gold: string;
  line: string;
}

/** Dark is the identity; light is the accommodation. */
export const palette: Record<ThemeName, Palette> = {
  dark: {
    background: "#0a0e1a",
    surface: "#0f1526",
    raised: "#18203a",
    foreground: "#e7ebf6",
    muted: "#8b94ad",
    accent: "#a78bfa",
    ok: "#3ddc97",
    warn: "#f0b429",
    danger: "#ff6b6b",
    gold: "#f0b429",
    line: "rgba(255, 255, 255, 0.07)",
  },
  light: {
    background: "#f5f7fc",
    surface: "#ffffff",
    raised: "#eef1f9",
    foreground: "#10162b",
    muted: "#5a6478",
    accent: "#6d28d9",
    ok: "#0ca678",
    warn: "#b7791f",
    danger: "#e03131",
    gold: "#b7791f",
    line: "rgba(16, 22, 43, 0.1)",
  },
};

/** Tones a component may ask for. `neutral` is the quiet default. */
export const tones = ["neutral", "accent", "gold", "ok", "warn", "danger"] as const;
export type Tone = (typeof tones)[number];

/** Fill / border / text recipe per tone — the only allowed opacities. */
export const toneClasses: Record<Tone, { fill: string; border: string; text: string; dot: string }> = {
  neutral: { fill: "bg-raised/60", border: "border-line", text: "text-muted", dot: "bg-muted" },
  accent: { fill: "bg-accent/10", border: "border-accent/40", text: "text-accent", dot: "bg-accent" },
  gold: { fill: "bg-gold/10", border: "border-gold/40", text: "text-gold", dot: "bg-gold" },
  ok: { fill: "bg-ok/10", border: "border-ok/40", text: "text-ok", dot: "bg-ok" },
  warn: { fill: "bg-warn/10", border: "border-warn/40", text: "text-warn", dot: "bg-warn" },
  danger: { fill: "bg-danger/10", border: "border-danger/40", text: "text-danger", dot: "bg-danger" },
};

export const radii = { sm: 8, md: 12, lg: 16, xl: 20, full: 999 } as const;

/** 4-based spacing scale, the same steps Tailwind emits. */
export const space = [4, 8, 12, 16, 24, 32, 48] as const;

export const motion = { fast: "150ms", base: "200ms", ease: "cubic-bezier(0.2, 0.8, 0.2, 1)" } as const;

/**
 * Categorical chart palette. Ordered by emphasis: the top spender takes the
 * accent, the rest walk the identity hues. Charts are the one place where
 * colour distinguishes series rather than states.
 */
export const chartPalette = [
  "#a78bfa",
  "#f0b429",
  "#3ddc97",
  "#7dd3fc",
  "#ff6b6b",
  "#c4b5fd",
  "#5eead4",
  "#fdba74",
] as const;

/** Minimum touch target on phones — controls never render smaller. */
export const TOUCH_TARGET_PX = 44;

/** localStorage keys the UI owns. One place, so a rename is greppable. */
export const uiKeys = {
  theme: "atlaslink:ui:theme",
  tour: "atlaslink:ui:tour",
  sidebar: "atlaslink:ui:sidebar",
  diagramMode: "atlaslink:ui:diagram",
} as const;
