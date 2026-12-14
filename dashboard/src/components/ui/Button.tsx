"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "./cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "border-transparent bg-accent text-background hover:bg-accent/90",
  secondary: "border-line bg-raised text-foreground hover:border-accent/40 hover:bg-raised/80",
  ghost: "border-transparent bg-transparent text-muted hover:bg-raised/60 hover:text-foreground",
  danger: "border-danger/40 bg-danger/10 text-danger hover:bg-danger/20",
};

const SIZES: Record<ButtonSize, string> = {
  // min-h keeps the phone touch target at 44px without stretching desktop rows
  sm: "min-h-[44px] px-3 py-1.5 text-xs sm:min-h-0",
  md: "min-h-[44px] px-4 py-2 text-sm",
};

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Keeps the label and disables the control while an action is in flight. */
  busy?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  className?: string;
}

/**
 * The single button in the dashboard. Every view has at most one `primary`;
 * destructive actions are `danger` and never take the default focus.
 */
export function Button({
  variant = "secondary",
  size = "md",
  busy = false,
  leading,
  trailing,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-md border font-medium transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        "disabled:cursor-not-allowed disabled:opacity-50",
        VARIANTS[variant],
        SIZES[size],
        className,
      )}
      {...rest}
    >
      {busy ? <Spinner /> : leading}
      {children}
      {trailing}
    </button>
  );
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      data-testid="button-spinner"
      className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
    />
  );
}
