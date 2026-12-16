"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { login, registerAccount, ApiError } from "@/lib/api";
import FadeIn from "@/components/FadeIn";
import { Button, Callout, Field } from "@/components/ui";

type Mode = "login" | "register";

const COPY: Record<Mode, { title: string; body: string; action: string; switchLead: string; switchAction: string }> = {
  login: {
    title: "Welcome back",
    body: "Sign in to pick up your sessions, projects and agents.",
    action: "Sign in",
    switchLead: "No account yet?",
    switchAction: "Create one",
  },
  register: {
    title: "Create your Atlas",
    body: "One account, your own workspace. Atlas and your agents join you there.",
    action: "Create account",
    switchLead: "Already registered?",
    switchAction: "Sign in",
  },
};

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState<{ email: boolean; password: boolean; confirm: boolean }>({
    email: false,
    password: false,
    confirm: false,
  });

  const copy = COPY[mode];
  const emailError = touched.email && email.trim().length > 0 && !email.includes("@") ? "Enter a valid email." : null;
  const passwordError =
    touched.password && mode === "register" && password.length > 0 && password.length < 8
      ? "Use at least 8 characters."
      : null;
  const confirmError =
    touched.confirm && mode === "register" && confirm.length === 0
      ? "Enter the password confirmation."
      : touched.confirm && mode === "register" && confirm.length > 0 && confirm !== password
        ? "Passwords do not match."
        : null;
  const invalid = Boolean(emailError || passwordError || confirmError);

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    if (mode === "register" && password !== confirm) {
      setTouched((t) => ({ ...t, confirm: true }));
      return;
    }
    setBusy(true);
    try {
      if (mode === "login") await login(email.trim(), password);
      else await registerAccount(email.trim(), password);
      // a fresh account lands in the composer with the tour already offered
      const next = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("next");
      const destination = next && next.startsWith("/") ? next : "/atlas";
      router.replace(mode === "register" ? `${destination}${destination.includes("?") ? "&" : "?"}tour=1` : destination);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (): void => {
    setMode(mode === "login" ? "register" : "login");
    setError(null);
    setTouched({ email: false, password: false, confirm: false });
  };

  return (
    <main className="flex min-h-[70vh] flex-col items-center justify-center px-4 py-10">
      <FadeIn className="w-full max-w-sm">
        <div className="rounded-panel border border-line bg-surface/80 p-6 shadow-card backdrop-blur-sm">
          <h1 className="text-xl font-semibold tracking-tight text-foreground" style={{ fontFamily: "var(--font-display)" }}>
            {copy.title}
          </h1>
          <p className="mt-1 text-sm leading-6 text-muted">{copy.body}</p>

          <form onSubmit={submit} className="mt-5 space-y-3" noValidate>
            <Field
              label="Email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, email: true }))}
              error={emailError}
            />
            <Field
              label="Password"
              type="password"
              required
              minLength={mode === "register" ? 8 : undefined}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onBlur={() => setTouched((t) => ({ ...t, password: true }))}
              hint={mode === "register" ? "At least 8 characters." : undefined}
              error={passwordError}
            />
            {mode === "register" ? (
              <Field
                label="Confirm password"
                type="password"
                required
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                onBlur={() => setTouched((t) => ({ ...t, confirm: true }))}
                error={confirmError}
              />
            ) : null}

            {error ? (
              <Callout tone="danger" title="Could not continue">
                {error}
              </Callout>
            ) : null}

            <Button
              type="submit"
              variant="primary"
              className="w-full"
              busy={busy}
              disabled={invalid || !email.trim() || password.length === 0}
            >
              {copy.action}
            </Button>
          </form>

          <p className="mt-4 text-xs text-muted">
            {copy.switchLead}{" "}
            <button type="button" onClick={switchMode} className="text-accent underline underline-offset-2">
              {copy.switchAction}
            </button>
          </p>
        </div>
      </FadeIn>
    </main>
  );
}
