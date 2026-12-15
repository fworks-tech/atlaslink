"use client";

import { useEffect, useRef, useState } from "react";
import { loadAuth } from "@/lib/auth";
import { useRouter } from "next/navigation";
import { Button, Callout, Field } from "@/components/ui";
import ThemeToggle from "@/components/ThemeToggle";
import { useAuth } from "@/hooks/useAuth";
import { getAgents, getProfile, updateProfile } from "@/lib/api";
import type { AgentListResponse } from "@/lib/types";

export default function SettingsPage() {
  const router = useRouter();
  const { session, signOut } = useAuth();
  const [name, setName] = useState(session?.displayName ?? "");
  const [email, setEmail] = useState(session?.email ?? "");
  const [agents, setAgents] = useState<AgentListResponse | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // a late profile load must not overwrite what the reader already typed
  const nameEdited = useRef(false);
  // the edited guard is scoped to one account: another account signing in
  // must not inherit this account's draft (saving it would write to them)
  const draftUserId = useRef<string | null>(null);
  // advanced on every keystroke so a save only clears the edited flag when
  // no newer draft appeared while the request was in flight
  const nameRevision = useRef(0);
  const [profileUserId, setProfileUserId] = useState<string | null>(null);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    const forUserId = session.userId;
    if (draftUserId.current !== forUserId) {
      draftUserId.current = forUserId;
      nameEdited.current = false;
      nameRevision.current += 1;
      setName("");
      setEmail("");
      setAgents(null);
      setStatus(null);
      setError(null);
      setProfileUserId(null);
    }
    void Promise.all([getProfile(), getAgents()]).then(([profile, catalog]) => {
      if (cancelled || loadAuth()?.userId !== forUserId) return;
      setProfileUserId(forUserId);
      setEmail(profile.user.email);
      if (!nameEdited.current) setName(profile.user.display_name || profile.user.email.split("@")[0] || "");
      setAgents(catalog);
    }).catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : "Could not load settings."); });
    return () => {
      cancelled = true;
    };
  }, [router, session]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) { setError("Enter a display name."); return; }
    setBusy(true); setError(null); setStatus(null);
    const submittedRevision = nameRevision.current;
    try {
      await updateProfile(name.trim());
      if (nameRevision.current === submittedRevision) nameEdited.current = false;
      setStatus("Profile saved. Your name will appear in rooms and mentions.");
    }
    catch (err) { setError(err instanceof Error ? err.message : "Could not save profile."); }
    finally { setBusy(false); }
  }

  if (!session) return <main className="mx-auto max-w-md px-4 py-20 text-center"><h1 className="text-xl font-semibold text-foreground">Sign in to open settings</h1><p className="mt-2 text-sm text-muted">Your profile and workspace preferences belong to your Atlas account.</p><Button className="mt-5" onClick={() => router.push("/login")}>Go to sign in</Button></main>;
  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">
      <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div><p className="text-xs uppercase tracking-[0.22em] text-gold">Workspace settings</p><h1 className="mt-2 text-3xl font-semibold tracking-tight text-foreground" style={{ fontFamily: "var(--font-display)" }}>Make Atlas feel like yours.</h1><p className="mt-2 max-w-xl text-sm leading-6 text-muted">Your profile is shared with the people and agents you work with. Keep the account surface quiet, useful and easy to leave.</p></div>
        <Button variant="secondary" onClick={() => router.push("/atlas")}>Back to Atlas</Button>
      </div>
      {error ? <Callout tone="danger" className="mb-4">{error}</Callout> : null}
      {status ? <Callout tone="ok" className="mb-4">{status}</Callout> : null}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
        <section className="rounded-panel border border-line bg-surface/80 p-5 shadow-card">
          <div className="mb-5"><h2 className="text-base font-semibold text-foreground">Profile</h2><p className="mt-1 text-sm text-muted">This is how humans see you in the room and in @mentions.</p></div>
          <form onSubmit={save} className="space-y-4">
            <Field label="Display name" value={name} maxLength={80} onChange={(e) => { nameEdited.current = true; nameRevision.current += 1; setName(e.target.value); }} autoComplete="nickname" />
            <Field label="Email" value={email} readOnly hint="Email changes are intentionally not part of this surface." />
            <Button type="submit" disabled={busy || profileUserId !== session.userId}>{busy ? "Saving…" : "Save profile"}</Button>
          </form>
        </section>
        <aside className="space-y-4">
          <section className="rounded-panel border border-line bg-surface/80 p-5"><h2 className="text-base font-semibold text-foreground">Appearance</h2><p className="mt-1 text-sm text-muted">Choose the reading mode that keeps the room calm.</p><div className="mt-4 flex items-center justify-between rounded-md border border-line bg-raised/50 px-3 py-2 text-sm"><span>Theme</span><ThemeToggle /></div></section>
          <section className="rounded-panel border border-line bg-surface/80 p-5"><h2 className="text-base font-semibold text-foreground">Your workspace</h2><div className="mt-3 space-y-2 text-sm text-muted"><div className="flex justify-between"><span>Custom agents</span><span className="text-foreground">{agents?.agents.length ?? "—"}</span></div><div className="flex justify-between"><span>Built-in agents</span><span className="text-foreground">{agents?.builtIn.length ?? "—"}</span></div><p className="pt-2 leading-5">Files, memory and MCP tools stay attached to projects and sessions, not hidden in account settings.</p></div></section>
          <section className="rounded-panel border border-line bg-surface/80 p-5"><h2 className="text-base font-semibold text-foreground">Session</h2><p className="mt-1 break-all text-xs text-muted">{session.email}</p><Button variant="danger" className="mt-4 w-full" onClick={() => { signOut(); router.replace("/login"); }}>Sign out</Button></section>
        </aside>
      </div>
    </main>
  );
}
