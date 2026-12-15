"use client";

import { useEffect, useRef, useState } from "react";
import { createTask, getProviders, getAgents, subscribeAgentsChanged, ApiError } from "@/lib/api";
import type { ProviderChoice } from "@/lib/api";
import type { Project } from "@/lib/types";
import FadeIn from "./FadeIn";
import { Button, Field, SelectField, TextAreaField } from "@/components/ui";

const SAMPLE_PROMPTS = [
  "Review my pull request for security vulnerabilities",
  "Write a summary of the last 10 commits",
  "Generate a test plan for the new feature",
  "Explain the architecture of the new module",
  "What are the potential risks of this implementation?",
  "Identify performance bottlenecks in the code",
  "List the dependencies of the project and their versions",
  "Create a checklist for code review",
  "Suggest improvements for test coverage",
  "Plan the implementation for the new feature",
  "Draft a design document for the upcoming release",
  "Analyze the code for potential memory leaks",
  "Why did the DAG fan out here? Explain the handoff",
];



export function SessionComposer({
  projects,
  defaultProjectId,
  defaultProjectRequest = 0,
  onCreateSession,
}: {
  projects: Project[];
  /** A project the reader picked elsewhere (project sheet) starts preselected. */
  defaultProjectId?: string;
  /** increments on every project-sheet ask, so re-asking the same project resets the pick */
  defaultProjectRequest?: number;
  onCreateSession: (sessionId: string) => void;
}) {
  const [prompt, setPrompt] = useState("");
  // the inbox is every workspace's default landing spot, so the first ask needs
  // no project decision — the Options summary still shows where it will land
  const fallbackProjectId = projects.find((p) => p.name === "inbox")?.id ?? "";
  const [projectId, setProjectId] = useState<string>(defaultProjectId ?? fallbackProjectId);
  // a project picked elsewhere (project sheet) preselects during render, the
  // same adjust-state pattern the room uses, so no effect round-trip is needed
  const [appliedDefault, setAppliedDefault] = useState<string | undefined>(defaultProjectId);
  const [appliedRequest, setAppliedRequest] = useState(defaultProjectRequest);
  if (defaultProjectId && (defaultProjectId !== appliedDefault || defaultProjectRequest !== appliedRequest)) {
    setAppliedDefault(defaultProjectId);
    setAppliedRequest(defaultProjectRequest);
    setProjectId(defaultProjectId);
  }
  // projects arrive after the first render; adopt the fallback once they do
  const [adoptedFallback, setAdoptedFallback] = useState(Boolean(projectId));
  if (!adoptedFallback && fallbackProjectId) {
    setAdoptedFallback(true);
    if (!projectId) setProjectId(fallbackProjectId);
  }
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; kind: "success" | "error" } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [cycleIdx, setCycleIdx] = useState(0);
  // Agent pick (#C): canonical built-ins plus tenant customs from /v1/agents;
  // a failed catalog keeps the mediator default — the server validates names.
  const [agent, setAgent] = useState("the-mediator");
  const [agentOptions, setAgentOptions] = useState<Array<{ name: string; custom: boolean }>>([
    { name: "the-mediator", custom: false },
  ]);

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      void getAgents()
        .then((res) => {
          if (cancelled) return;
          const options = [
            ...res.builtIn.map((name) => ({ name, custom: false })),
            ...res.agents.map((a) => ({ name: a.name, custom: true })),
          ];
          if (options.length > 0) {
            setAgentOptions(options);
            if (!options.some((o) => o.name === "the-mediator")) setAgent(options[0].name);
          }
        })
        .catch(() => {
          // catalog down — mediator default still submits; server has final say
        });
    };
    load();
    // the agent manager mutates the same catalog — refresh the picker
    const unsubscribe = subscribeAgentsChanged(load);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
  // Provider pick (#145): options from the daemon's roster, model prefilled
  // from the selected provider's default and reset when the pick changes.
  // Bad provider input 400s server-side too — this is just a nicer snapshot.
  const [providers, setProviders] = useState<ProviderChoice[] | null>(null);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");

  useEffect(() => {
    let cancelled = false;
    const load = async (attempt: number): Promise<void> => {
      try {
        const res = await getProviders();
        if (cancelled) return;
        setProviders(res.providers);
        if (res.default) {
          setProvider(res.default);
          const def = res.providers.find((p) => p.name === res.default);
          if (def?.model) setModel(def.model);
        }
      } catch {
        // transient backend hiccups (restart, proxy blip) must not
        // permanently disable the picker — retry, then fall back silently:
        // the form works with the daemon default without a roster
        if (cancelled) return;
        if (attempt < 3) {
          setTimeout(() => {
            if (!cancelled) void load(attempt + 1);
          }, 2000 * attempt);
        }
      }
    };
    void load(0);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3500);
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, [toast]);

  useEffect(() => {
    const id = setInterval(() => setCycleIdx((i) => (i + 1) % SAMPLE_PROMPTS.length), 3200);
    return () => clearInterval(id);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed) return;
    if (trimmed.length > 10000) {
      setError("Prompt must be ≤10000 characters");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await createTask({
        member: agent,
        prompt: trimmed,
        ...(projectId ? { projectId } : {}),
        ...(provider ? { tweaks: { provider, member: model ? { model } : {} } } : {}),
      });
      setPrompt("");
      setToast({ message: "Task created", kind: "success" });
      onCreateSession(res.session.sessionId);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : "failed to create task";
      setError(msg);
      setToast({ message: msg, kind: "error" });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex flex-col items-center justify-center min-h-[70vh] px-4 py-10">
      {/* Hero watermark */}
      <FadeIn className="relative z-10 mb-8 max-w-7xl text-center">
        <div className="flex items-center justify-center pointer-events-none select-none overflow-hidden">
        <span
          className="text-[8rem] sm:text-[10rem] md:text-[12rem] font-black tracking-tighter text-foreground/[0.04] leading-none"
          aria-hidden
        >
          ATLAS
        </span>
      </div>
        <p className="mt-3 text-sm leading-6 text-muted">
          Ask Atlas. See how the AI and human members of the Society collaborate to solve your problem.
        </p>
      </FadeIn>

      <div className="relative z-10 w-full max-w-2xl">
        <form data-tour="composer" onSubmit={submit} className="rounded-panel border border-line bg-surface/80 p-5 shadow-card backdrop-blur-sm sm:p-6">
          <p className="text-[10px] font-medium uppercase tracking-widest text-muted">New session</p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-foreground" style={{ fontFamily: "var(--font-display)" }}>
            Ask Atlas
          </h1>

          <div className="mt-4 space-y-3">
            <TextAreaField
              label="What should the room work on?"
              hideLabel
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={SAMPLE_PROMPTS[cycleIdx]}
              rows={3}
              maxLength={10000}
              autoFocus
            />
            <div className="flex flex-wrap gap-1.5">
              {SAMPLE_PROMPTS.slice(0, 3).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPrompt(p)}
                  className="rounded-full border border-line bg-raised px-2.5 py-1 text-[11px] text-muted transition-colors hover:border-accent/40 hover:text-foreground"
                >
                  {p.length > 34 ? `${p.slice(0, 34)}…` : p}
                </button>
              ))}
            </div>

            <details className="rounded-md border border-line bg-raised/40 px-3 py-2">
              <summary className="cursor-pointer text-xs text-muted">
                Options · {agent} · {projects.find((p) => p.id === projectId)?.name ?? "no project"}
              </summary>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <SelectField label="agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
                  {agentOptions.map((o) => (
                    <option key={o.name} value={o.name}>
                      {o.name}
                      {o.custom ? " ✦" : ""}
                    </option>
                  ))}
                </SelectField>
                {providers && providers.length > 0 ? (
                  <>
                    <SelectField
                      label="provider"
                      value={provider}
                      onChange={(e) => {
                        const next = e.target.value;
                        setProvider(next);
                        const def = providers.find((p) => p.name === next);
                        setModel(def?.model ?? "");
                      }}
                    >
                      {providers.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.name}
                          {p.configured === false ? " (no key)" : ""}
                        </option>
                      ))}
                    </SelectField>
                    <Field
                      label="model"
                      value={model}
                      onChange={(e) => setModel(e.target.value.slice(0, 200))}
                      placeholder="default"
                    />
                  </>
                ) : null}
                <SelectField
                  label="project"
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                >
                  <option value="" disabled>
                    {projects.length > 0 ? "select project" : "no projects yet"}
                  </option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </SelectField>
              </div>
            </details>

            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-muted">
                {projectId ? "The room opens as soon as you ask." : "Pick a project to start."}
              </span>
              <Button type="submit" variant="primary" busy={submitting} disabled={!prompt.trim() || !projectId}>
                Ask Atlas
              </Button>
            </div>
            {error && <p role="alert" className="text-xs text-danger">{error}</p>}
          </div>
        </form>
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className={`fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg border px-4 py-2 text-sm shadow-lg backdrop-blur-sm ${
              toast.kind === "success"
                ? "border-ok/20 bg-ok/10 text-ok"
                : "border-danger/20 bg-danger/10 text-danger"
            }`}
          >
            {toast.message || 'An error occurred'}
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Dismiss notification"
              className="ml-3 text-xs opacity-70 hover:opacity-100"
            >
              ×
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
