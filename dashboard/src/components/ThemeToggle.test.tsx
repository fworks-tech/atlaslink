import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import ThemeToggle, { applyTheme, resolveInitialTheme } from "./ThemeToggle";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(cleanup);

describe("ThemeToggle", () => {
  it("starts on the identity palette when nothing is stored", () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    render(<ThemeToggle />);
    const btn = screen.getByRole("button", { name: "Toggle theme" });
    expect(btn.getAttribute("title")).toBe("theme: dark");
    expect(btn.getAttribute("aria-pressed")).toBe("false");
  });

  it("starts from the stored theme and toggles + persists", () => {
    window.localStorage.setItem("atlaslink:ui:theme", JSON.stringify("dark"));
    render(<ThemeToggle />);
    const button = screen.getByRole("button", { name: "Toggle theme" });
    expect(button.getAttribute("title")).toBe("theme: dark");
    fireEvent.click(button);
    expect(button.getAttribute("title")).toBe("theme: light");
    expect(JSON.parse(window.localStorage.getItem("atlaslink:ui:theme")!)).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    fireEvent.click(button);
    expect(JSON.parse(window.localStorage.getItem("atlaslink:ui:theme")!)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("keeps Mantine's color-scheme attribute in lockstep", () => {
    window.localStorage.setItem("atlaslink:ui:theme", JSON.stringify("dark"));
    render(<ThemeToggle />);
    fireEvent.click(screen.getByRole("button", { name: "Toggle theme" }));
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe("light");
  });

  it("is keyboard accessible with an aria-pressed state", () => {
    window.localStorage.setItem("atlaslink:ui:theme", JSON.stringify("dark"));
    render(<ThemeToggle />);
    const button = screen.getByRole("button", { name: "Toggle theme" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  // last in this file: a failed persistence write makes the in-memory
  // theme authoritative for the rest of the module's lifetime, by design
  it("keeps the chosen theme when persisting it fails", () => {
    window.localStorage.setItem("atlaslink:ui:theme", JSON.stringify("dark"));
    const { unmount } = render(<ThemeToggle />);
    const first = screen.getByRole("button", { name: "Toggle theme" });
    expect(first.getAttribute("title")).toBe("theme: dark");
    // a blocked store: the write throws (uiPrefs swallows it), storage
    // keeps the old value, but the applied theme must stay authoritative
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    fireEvent.click(first);
    setItem.mockRestore();
    expect(first.getAttribute("title")).toBe("theme: light");
    expect(JSON.parse(window.localStorage.getItem("atlaslink:ui:theme")!)).toBe("dark");
    unmount();
    render(<ThemeToggle />);
    expect(screen.getByRole("button", { name: "Toggle theme" }).getAttribute("title")).toBe("theme: light");
  });
});

describe("applyTheme", () => {
  it("sets both the tailwind palette and the Mantine scheme", () => {
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe("light");
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe("dark");
  });
});

describe("resolveInitialTheme", () => {
  it("prefers the stored theme over the system preference", () => {
    window.localStorage.setItem("atlaslink:ui:theme", JSON.stringify("light"));
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    expect(resolveInitialTheme()).toBe("light");
  });

  it("ignores the system preference and falls back to dark", () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    expect(resolveInitialTheme()).toBe("dark");
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    expect(resolveInitialTheme()).toBe("dark");
  });
});
