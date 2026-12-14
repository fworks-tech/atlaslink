"use client";

import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "./cn";

export interface CardProps extends Omit<HTMLAttributes<HTMLDivElement>, "className"> {
  /** `raised` for controls and rows, `surface` for panels (the default). */
  tone?: "surface" | "raised";
  /** Adds hover lift + pointer affordance for cards that navigate. */
  interactive?: boolean;
  padded?: boolean;
  className?: string;
  children?: ReactNode;
}

export function Card({ tone = "surface", interactive = false, padded = true, className, children, ...rest }: CardProps) {
  return (
    <div
      className={cn(
        "rounded-card border border-line",
        tone === "surface" ? "bg-surface/70" : "bg-raised/60",
        padded && "p-4",
        interactive && "transition-colors hover:border-accent/40 hover:bg-raised/40",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}
