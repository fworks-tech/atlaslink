"use client";

import type { ReactNode } from "react";
import { toneClasses, type Tone } from "@/design/tokens";
import { cn } from "./cn";

export interface BadgeProps {
  tone?: Tone;
  /** Uppercase micro label — the default for statuses. */
  uppercase?: boolean;
  /** Leading status dot; use when the badge reflects a live state. */
  dot?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}

/**
 * A pill. Same shape for every status in the product: sessions, agents,
 * approvals. Colour comes from the tone recipe, never from a literal.
 */
export function Badge({ tone = "neutral", uppercase = true, dot = false, title, className, children }: BadgeProps) {
  const recipe = toneClasses[tone];
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium",
        uppercase && "uppercase tracking-widest",
        recipe.fill,
        recipe.border,
        recipe.text,
        className,
      )}
    >
      {dot ? <span aria-hidden="true" className={cn("h-1.5 w-1.5 rounded-full", recipe.dot)} /> : null}
      {children}
    </span>
  );
}
