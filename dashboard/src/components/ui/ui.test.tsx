import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

afterEach(cleanup);
import { Badge, Button, Callout, Card, EmptyState, Field, SectionHeader, Sheet } from "./index";

describe("Button", () => {
  it("renders the primary variant with the shared focus ring and min touch height", () => {
    render(<Button variant="primary">Start session</Button>);
    const button = screen.getByRole("button", { name: "Start session" });
    expect(button.className).toContain("bg-accent");
    expect(button.className).toContain("focus-visible:ring-accent");
    expect(button.className).toContain("min-h-[44px]");
    expect(button.getAttribute("type")).toBe("button");
  });

  it("keeps the label and disables the control while busy", () => {
    render(<Button busy>Starting</Button>);
    const button = screen.getByRole("button", { name: "Starting" });
    expect(button).toBeDisabled();
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByTestId("button-spinner")).toBeTruthy();
  });

  it("never styles destructive actions as primary", () => {
    render(<Button variant="danger">Delete project</Button>);
    const button = screen.getByRole("button", { name: "Delete project" });
    expect(button.className).toContain("text-danger");
    expect(button.className).not.toContain("bg-accent ");
  });
});

describe("Badge", () => {
  it("takes its colours from the tone recipe, not a literal", () => {
    render(<Badge tone="gold" dot>waiting on you</Badge>);
    const badge = screen.getByText("waiting on you");
    expect(badge.className).toContain("border-gold/40");
    expect(badge.className).toContain("uppercase");
  });
});

describe("Field", () => {
  it("wires label, hint and error to the control", () => {
    render(<Field label="Email" hint="we never share it" defaultValue="" />);
    const input = screen.getByLabelText("Email");
    expect(input.getAttribute("aria-describedby")).toContain("-hint");
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });

  it("replaces the hint with the error and flags the control", () => {
    render(<Field label="Password" hint="8+ characters" error="too short" />);
    const input = screen.getByLabelText("Password");
    expect(screen.getByRole("alert").textContent).toBe("too short");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain("-error");
  });
});

describe("Layout primitives", () => {
  it("renders a section header with eyebrow, title and actions", () => {
    render(<SectionHeader eyebrow="Projects" title="Your projects" actions={<button type="button">New</button>} />);
    expect(screen.getByText("Projects")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Your projects" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New" })).toBeTruthy();
  });

  it("renders an empty state with one action", () => {
    render(<EmptyState title="No sessions yet" body="Ask Atlas for something." action={<Button variant="primary">Start</Button>} />);
    expect(screen.getByText("No sessions yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
  });

  it("renders a callout as a status region", () => {
    render(<Callout tone="danger" title="Could not load">Try again.</Callout>);
    expect(screen.getByRole("status").className).toContain("border-danger/40");
  });

  it("keeps card hover affordance opt-in", () => {
    const { rerender } = render(<Card>static</Card>);
    expect(screen.getByText("static").className).not.toContain("hover:border-accent");
    rerender(<Card interactive>nav</Card>);
    expect(screen.getByText("nav").className).toContain("hover:border-accent/40");
  });
});

describe("Sheet", () => {
  it("renders nothing while closed and traps focus when open", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Sheet open={false} onClose={onClose} title="Inspector">
        body
      </Sheet>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(
      <Sheet open onClose={onClose} title="Inspector">
        body
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog", { name: "Inspector" });
    expect(document.activeElement).toBe(dialog);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("contains Tab inside the panel and wraps at both ends", () => {
    const onClose = vi.fn();
    render(
      <Sheet open onClose={onClose} title="Inspector">
        <button type="button">first body control</button>
        <button type="button">last body control</button>
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog", { name: "Inspector" });
    expect(screen.queryByRole("button", { name: "Close panel" })).toBeNull();
    const buttons = screen.getAllByRole("button");
    const first = buttons[0];
    const last = buttons[buttons.length - 1];

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    expect(dialog.contains(document.activeElement)).toBe(true);

    dialog.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("locks document scroll while open and restores it on unmount", () => {
    const { unmount } = render(
      <Sheet open onClose={vi.fn()} title="Inspector">
        <p>body</p>
      </Sheet>,
    );
    expect(document.documentElement.style.overflow).toBe("hidden");
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.documentElement.style.overflow).toBe("");
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps focus and uses the latest onClose when its identity changes", () => {
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    const { rerender } = render(
      <Sheet open onClose={firstClose} title="Inspector">
        <input aria-label="Commit message" defaultValue="" />
      </Sheet>,
    );
    const input = screen.getByLabelText("Commit message");
    input.focus();
    expect(document.activeElement).toBe(input);

    rerender(
      <Sheet open onClose={secondClose} title="Inspector">
        <input aria-label="Commit message" defaultValue="" />
      </Sheet>,
    );
    // a new inline callback from the parent must not steal focus back
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(secondClose).toHaveBeenCalledTimes(1);
    expect(firstClose).not.toHaveBeenCalled();
  });
});
