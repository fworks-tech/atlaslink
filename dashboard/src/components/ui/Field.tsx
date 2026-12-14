"use client";

import type { InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { useId } from "react";
import { cn } from "./cn";

const CONTROL =
  "w-full min-h-[44px] rounded-md border bg-raised/60 px-3 py-2 text-sm text-foreground placeholder:text-muted/70 " +
  "transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background " +
  "disabled:cursor-not-allowed disabled:opacity-60";

interface BaseProps {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  /** Renders the label for screen readers only (dense rows, toolbars). */
  hideLabel?: boolean;
  className?: string;
}

function Shell({
  id,
  label,
  hint,
  error,
  hideLabel,
  className,
  children,
}: BaseProps & { id: string; children: ReactNode }) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <label htmlFor={id} className={hideLabel ? "sr-only" : "block text-xs font-medium text-muted"}>
        {label}
      </label>
      {children}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function describedBy(id: string, hint?: ReactNode, error?: string | null): string | undefined {
  if (error) return `${id}-error`;
  if (hint) return `${id}-hint`;
  return undefined;
}

export type FieldProps = BaseProps &
  Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "id"> & { invalid?: boolean };

export function Field({ label, hint, error, hideLabel, className, invalid, ...rest }: FieldProps) {
  const id = useId();
  return (
    <Shell id={id} label={label} hint={hint} error={error} hideLabel={hideLabel} className={className}>
      <input
        id={id}
        aria-invalid={invalid || Boolean(error) || undefined}
        aria-describedby={describedBy(id, hint, error)}
        className={cn(CONTROL, (invalid || error) ? "border-danger/60" : "border-line")}
        {...rest}
      />
    </Shell>
  );
}

export type TextAreaFieldProps = BaseProps &
  Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "className" | "id"> & { invalid?: boolean };

export function TextAreaField({ label, hint, error, hideLabel, className, invalid, ...rest }: TextAreaFieldProps) {
  const id = useId();
  return (
    <Shell id={id} label={label} hint={hint} error={error} hideLabel={hideLabel} className={className}>
      <textarea
        id={id}
        aria-invalid={invalid || Boolean(error) || undefined}
        aria-describedby={describedBy(id, hint, error)}
        className={cn(CONTROL, "min-h-[96px] resize-y", (invalid || error) ? "border-danger/60" : "border-line")}
        {...rest}
      />
    </Shell>
  );
}

export type SelectFieldProps = BaseProps &
  Omit<SelectHTMLAttributes<HTMLSelectElement>, "className" | "id"> & { invalid?: boolean };

export function SelectField({ label, hint, error, hideLabel, className, invalid, children, ...rest }: SelectFieldProps) {
  const id = useId();
  return (
    <Shell id={id} label={label} hint={hint} error={error} hideLabel={hideLabel} className={className}>
      <select
        id={id}
        aria-invalid={invalid || Boolean(error) || undefined}
        aria-describedby={describedBy(id, hint, error)}
        className={cn(CONTROL, (invalid || error) ? "border-danger/60" : "border-line")}
        {...rest}
      >
        {children}
      </select>
    </Shell>
  );
}
