"use client";

import type { ReactNode } from "react";
import { toneClasses, type Tone } from "@/design/tokens";
import { cn } from "./cn";

/** Micro eyebrow + title + description, with a slot for the section's actions. */
export function SectionHeader({
  eyebrow,
  title,
  description,
  actions,
  className,
}: {
  eyebrow?: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-start justify-between gap-3", className)}>
      <div className="min-w-0">
        {eyebrow ? (
          <p className="text-[10px] font-medium uppercase tracking-widest text-muted">{eyebrow}</p>
        ) : null}
        <h2 className="mt-1 text-base font-semibold text-foreground" style={{ fontFamily: "var(--font-display)" }}>
          {title}
        </h2>
        {description ? <p className="mt-1 text-sm leading-6 text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** Names the next action instead of describing the absence. */
export function EmptyState({
  icon,
  title,
  body,
  action,
  tone = "neutral",
  className,
}: {
  icon?: ReactNode;
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  tone?: Tone;
  className?: string;
}) {
  const recipe = toneClasses[tone];
  return (
    <div className={cn("flex flex-col items-center gap-3 rounded-card border border-dashed border-line px-6 py-10 text-center", className)}>
      {icon ? (
        <span aria-hidden="true" className={cn("grid h-10 w-10 place-items-center rounded-full", recipe.fill, recipe.text)}>
          {icon}
        </span>
      ) : null}
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {body ? <p className="mx-auto max-w-sm text-sm leading-6 text-muted">{body}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** Inline message: the product's voice for a state the reader must notice. */
export function Callout({
  tone = "accent",
  icon,
  title,
  children,
  action,
  className,
}: {
  tone?: Tone;
  icon?: ReactNode;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const recipe = toneClasses[tone];
  return (
    <div
      role="status"
      className={cn("flex flex-wrap items-start gap-3 rounded-md border px-3 py-2.5 text-sm", recipe.fill, recipe.border, recipe.text, className)}
    >
      {icon ? <span aria-hidden="true" className="mt-0.5 shrink-0">{icon}</span> : null}
      <div className="min-w-0 flex-1 space-y-0.5">
        {title ? <p className="font-medium">{title}</p> : null}
        {children ? <div className="text-muted">{children}</div> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
