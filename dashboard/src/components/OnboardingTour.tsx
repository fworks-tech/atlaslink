"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui";
import { uiKeys } from "@/design/tokens";

interface Step {
  /** `data-tour` value on the element this step talks about. */
  target: string;
  title: string;
  body: string;
}

/** The five things a new reader needs: ask, who is here, the thread, the gate, the record. */
const STEPS: Step[] = [
  {
    target: "composer",
    title: "Ask Atlas",
    body: "Write the task the way you would hand it to a colleague. The room opens with Atlas and the agents it delegates to.",
  },
  {
    target: "presence",
    title: "Who is in the room",
    body: "Every human and agent working this session shows here, with what they are doing right now.",
  },
  {
    target: "thread",
    title: "One shared thread",
    body: "Humans and agents write in the same place. Reasoning, tool calls and decisions stay on the record.",
  },
  {
    target: "approval",
    title: "The approval gate",
    body: "When an agent needs a decision it parks the run and asks. Nothing ships until a human answers.",
  },
  {
    target: "diagram",
    title: "The record, if you want it",
    body: "Diagram, agents and the project workspace open on demand — they never crowd the conversation.",
  },
];

function completed(): boolean {
  try {
    return window.localStorage.getItem(uiKeys.tour) === "done";
  } catch {
    return true;
  }
}

function markCompleted(): void {
  try {
    window.localStorage.setItem(uiKeys.tour, "done");
  } catch {
    // a blocked store just means the tour is offered again next visit
  }
}

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/**
 * First-run tour (ADR-015 §4.6): five anchored steps, skippable, replayable
 * with `?tour=1`. Steps whose target is not on screen are skipped, so the same
 * tour serves the composer and the room.
 *
 * Every state update here reads the DOM, an external system, so each one runs
 * in a timer or animation-frame callback rather than in an effect body.
 */
export function OnboardingTour({ onOpenChange, screenKey }: { onOpenChange?: (open: boolean) => void; screenKey?: string } = {}) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const forced = searchParams.get("tour") === "1";
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [present, setPresent] = useState<string[]>([]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  const steps = useMemo(() => STEPS.filter((s) => present.includes(s.target)), [present]);
  const step = steps[index];

  // which anchors exist on this screen (re-measured on screen change, even
  // when the pathname stays /atlas — a session switch swaps the anchors)
  useEffect(() => {
    const measure = (): void => {
      const found = STEPS.filter((s) => document.querySelector(`[data-tour="${s.target}"]`)).map((s) => s.target);
      setPresent(found);
      if (found.length > 0 && (forced || !completed())) {
        setOpen(true);
        // preserve progress on re-measurement; only clamp to what exists now
        setIndex((cur) => Math.min(cur, Math.max(0, found.length - 1)));
      }
    };
    const first = window.setTimeout(measure, 0);
    const settled = window.setTimeout(measure, 800);
    return () => {
      window.clearTimeout(first);
      window.clearTimeout(settled);
    };
  }, [forced, pathname, screenKey]);

  // where the current anchor sits; keep the highlight glued to it through
  // resize/scroll/size changes instead of freezing the opening rectangle
  useEffect(() => {
    if (!open || !step) return;
    const el = document.querySelector(`[data-tour="${step.target}"]`);
    if (!el) {
      // the anchor left the screen: skip to the next surviving step (deferred
      // out of the effect body — these are DOM-driven state updates)
      const skip = window.setTimeout(() => {
        const nextIdx = steps.findIndex((s, i) => i > index && document.querySelector(`[data-tour="${s.target}"]`));
        setRect(null);
        if (nextIdx >= 0) setIndex(nextIdx);
        else setOpen(false);
      }, 0);
      return () => window.clearTimeout(skip);
    }
    // jsdom has no layout engine: scrolling is best-effort
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
    let frame = 0;
    const update = (): void => {
      cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const box = el.getBoundingClientRect();
        setRect({ top: box.top, left: box.left, width: box.width, height: box.height });
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      observer?.disconnect();
    };
  }, [open, step, index, steps]);

  const close = useCallback(
    (persist = true) => {
      setOpen(false);
      setRect(null);
      if (persist) markCompleted();
      if (forced) {
        const params = new URLSearchParams(searchParams.toString());
        params.delete("tour");
        const query = params.toString();
        router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
      }
    },
    [forced, pathname, router, searchParams],
  );

  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  }, [close]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open || !step) return null;

  const last = index === steps.length - 1;
  const cardTop = rect ? Math.max(16, Math.min(rect.top + rect.height + 12, Math.max(16, window.innerHeight - 220))) : 120;

  return (
    <div className="pointer-events-none fixed inset-0 z-[60]" role="dialog" aria-modal="false" aria-label="Tour">
      {rect ? (
        <div
          data-testid="tour-highlight"
          className="absolute rounded-card border-2 border-accent transition-all duration-200"
          style={{
            top: rect.top - 6,
            left: rect.left - 6,
            width: rect.width + 12,
            height: rect.height + 12,
            boxShadow: "0 0 0 9999px rgba(4, 8, 20, 0.72)",
          }}
        />
      ) : (
        <div className="absolute inset-0 bg-[rgba(4,8,20,0.72)]" />
      )}
      <div
        role="status"
        aria-live="polite"
        data-testid="tour-card"
        className="pointer-events-auto absolute left-1/2 w-[min(92vw,26rem)] -translate-x-1/2 rounded-card border border-line bg-surface p-4 shadow-pop"
        style={{ top: cardTop }}
      >
        <p className="text-[10px] font-medium uppercase tracking-widest text-accent">
          {index + 1} / {steps.length}
        </p>
        <h2 className="mt-1 text-base font-semibold text-foreground">{step.title}</h2>
        <p className="mt-1 text-sm leading-6 text-muted">{step.body}</p>
        <div className="mt-4 flex items-center justify-between gap-2">
          <Button variant="ghost" size="sm" onClick={() => close()}>
            Skip tour
          </Button>
          <div className="flex items-center gap-2">
            {index > 0 ? (
              <Button variant="secondary" size="sm" onClick={() => setIndex((i) => Math.max(0, i - 1))}>
                Back
              </Button>
            ) : null}
            <Button variant="primary" size="sm" onClick={() => (last ? close() : setIndex((i) => i + 1))}>
              {last ? "Got it" : "Next"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
