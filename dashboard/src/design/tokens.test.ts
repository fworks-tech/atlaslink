import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { palette, radii, uiKeys, tones, toneClasses, type Palette } from "./tokens";

const root = join(__dirname, "..", "..");
const css = readFileSync(join(root, "src/app/globals.css"), "utf8");
const mantine = readFileSync(join(root, "mantine-theme.mjs"), "utf8");

/** Reads `--name: value;` declarations out of one CSS block. */
function declarations(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, value] of block.matchAll(/--([a-z-]+):\s*([^;]+);/g)) {
    out[name] = value.trim().replace(/\s+/g, " ");
  }
  return out;
}

/** Merges every block that opens with `selector` (the scale lives in its own). */
function block(selector: string): Record<string, string> {
  const merged: Record<string, string> = {};
  let from = 0;
  let found = false;
  for (;;) {
    const start = css.indexOf(selector, from);
    if (start === -1) break;
    found = true;
    const open = css.indexOf("{", start);
    const close = css.indexOf("}", open);
    Object.assign(merged, declarations(css.slice(open, close)));
    from = close;
  }
  expect(found, `${selector} missing from globals.css`).toBe(true);
  return merged;
}

const dark = block(":root {");
const light = block('[data-theme="light"] {');

const cssNames: Record<keyof Palette, string> = {
  background: "background",
  surface: "surface",
  raised: "raised",
  foreground: "foreground",
  muted: "muted",
  accent: "accent",
  ok: "ok",
  warn: "warn",
  danger: "danger",
  gold: "gold",
  line: "line",
};

describe("design tokens", () => {
  it("keeps the dark palette identical in globals.css and tokens.ts", () => {
    for (const [role, cssName] of Object.entries(cssNames) as Array<[keyof Palette, string]>) {
      expect(dark[cssName], `--${cssName}`).toBe(palette.dark[role]);
    }
  });

  it("keeps the light palette identical in globals.css and tokens.ts", () => {
    for (const [role, cssName] of Object.entries(cssNames) as Array<[keyof Palette, string]>) {
      expect(light[cssName], `--${cssName}`).toBe(palette.light[role]);
    }
  });

  it("exposes the radius scale the stylesheet declares", () => {
    expect(dark["radius-sm"]).toBe(`${radii.sm}px`);
    expect(dark["radius-md"]).toBe(`${radii.md}px`);
    expect(dark["radius-lg"]).toBe(`${radii.lg}px`);
    expect(dark["radius-xl"]).toBe(`${radii.xl}px`);
  });

  it("bridges the identity accent into the Mantine theme", () => {
    // primaryColor violet @ primaryShade.dark 4 must be the accent, or Mantine
    // primitives (Burger, Tooltip, Drawer) paint a different violet than ours
    expect(mantine).toContain(`"${palette.dark.accent}"`);
    expect(mantine).toContain(`"${palette.dark.gold}"`);
  });

  it("gives every tone a fill, border and text recipe", () => {
    for (const tone of tones) {
      const recipe = toneClasses[tone];
      expect(recipe.fill.length).toBeGreaterThan(0);
      expect(recipe.border.length).toBeGreaterThan(0);
      expect(recipe.text.length).toBeGreaterThan(0);
    }
  });

  it("namespaces every storage key so the UI never collides with the app's", () => {
    for (const key of Object.values(uiKeys)) {
      expect(key.startsWith("atlaslink:ui:")).toBe(true);
    }
  });
});
