"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { listProjects, createProject, ApiError } from "@/lib/api";
import { loadAuth, subscribeAuth } from "@/lib/auth";
import type { Project } from "@/lib/types";

export function useProjects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // bumped on sign-in/out so a listing started for the previous tenant cannot
  // land in the new tenant's sidebar
  const identityGeneration = useRef(0);
  const identityRef = useRef(loadAuth()?.jwt ?? null);

  useEffect(() => {
    let cancelled = false;
    const generation = identityGeneration.current;
    void (async () => {
      try {
        const res = await listProjects();
        if (cancelled || generation !== identityGeneration.current) return;
        setProjects(res.projects);
        setError(null);
      } catch (err) {
        if (cancelled || generation !== identityGeneration.current) return;
        setError(err instanceof Error ? err.message : "failed to load projects");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refresh = useCallback(async () => {
    const res = await listProjects();
    setProjects(res.projects);
    setError(null);
  }, []);

  // sessions always live in a project (spec: auth-app-flow §3) — when the
  // tenant has none, create the default one once so the composer can submit
  const ensuredInbox = useRef(false);

  // a different account means different projects: drop the old tenant's list
  // and let the next ensureInbox() provision for the new one
  useEffect(() => {
    const sync = () => {
      const next = loadAuth()?.jwt ?? null;
      if (next === identityRef.current) return;
      identityRef.current = next;
      identityGeneration.current += 1;
      ensuredInbox.current = false;
      setProjects([]);
      setError(null);
    };
    const unsubscribe = subscribeAuth(sync);
    sync();
    return unsubscribe;
  }, []);

  const ensureInbox = useCallback(async (): Promise<void> => {
    if (ensuredInbox.current) return;
    const generation = identityGeneration.current;
    try {
      const res = await listProjects();
      if (generation !== identityGeneration.current) return;
      setProjects(res.projects);
      if (res.projects.length === 0) {
        const created = await createProject({ name: "inbox" });
        if (generation !== identityGeneration.current) return;
        setProjects([created.project]);
      }
      ensuredInbox.current = true;
    } catch (err) {
      if (generation !== identityGeneration.current) return;
      setError(err instanceof Error ? err.message : "failed to prepare inbox");
    }
  }, []);

  const addProject = useCallback(
    async (name: string): Promise<Project | null> => {
      try {
        const res = await createProject({ name });
        setProjects((prev) => [res.project, ...prev]);
        return res.project;
      } catch (err) {
        const msg =
          err instanceof ApiError && err.status === 404
            ? "Project API not available — backend needs redeploy"
            : err instanceof Error
              ? err.message
              : "failed to create project";
        setError(msg);
        return null;
      }
    },
    [],
  );

  return { projects, loading, error, refresh, addProject, ensureInbox };
}
