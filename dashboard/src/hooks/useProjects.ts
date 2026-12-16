"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { listProjects, createProject, ApiError } from "@/lib/api";
import { loadAuth, subscribeAuth } from "@/lib/auth";
import type { Project } from "@/lib/types";

export function useProjects() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // provisioning failures stay apart from listing errors so a failed inbox
  // creation never blanks a project list that already loaded fine
  const [inboxError, setInboxError] = useState<string | null>(null);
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
  // inbox is missing, create it once so the composer can submit into it
  const ensuredInbox = useRef(false);
  // projects added locally through addProject: a provisioning listing that
  // started before the add must retain these, and only these — retaining
  // every previous entry would resurrect projects deleted in the meantime
  const localAdditions = useRef<Set<string>>(new Set());

  // a different account means different projects: drop the old tenant's list
  // and let the next ensureInbox() provision for the new one
  useEffect(() => {
    const sync = () => {
      const next = loadAuth()?.jwt ?? null;
      if (next === identityRef.current) return;
      identityRef.current = next;
      identityGeneration.current += 1;
      ensuredInbox.current = false;
      localAdditions.current.clear();
      setProjects([]);
      setError(null);
      setInboxError(null);
    };
    const unsubscribe = subscribeAuth(sync);
    sync();
    return unsubscribe;
  }, []);

  const ensureInbox = useCallback(async (): Promise<void> => {
    if (ensuredInbox.current) return;
    // claim before awaiting so a second caller in this tab cannot start the
    // same provisioning; a failure below releases it for a retry
    ensuredInbox.current = true;
    const generation = identityGeneration.current;
    try {
      const provision = async (): Promise<void> => {
        if (generation !== identityGeneration.current) return;
        const res = await listProjects();
        if (generation !== identityGeneration.current) return;
        // merge instead of replace, but retain only locally added projects:
        // one created after this listing (addProject) must survive the inbox
        // landing, while a project deleted before the listing completed must not
        const merge = (extra?: Project) => {
          // snapshot now: the updater runs at render time, possibly after
          // the synchronous clear() below has emptied the live set
          const retained = new Set(localAdditions.current);
          setProjects((prev) => {
            const merged = [...res.projects];
            for (const p of prev) {
              if (retained.has(p.id) && !merged.some((m) => m.id === p.id)) merged.push(p);
            }
            if (extra && !merged.some((m) => m.id === extra.id)) merged.push(extra);
            return merged;
          });
        };
        merge();
        if (res.projects.some((p) => p.name === "inbox")) {
          setInboxError(null);
          localAdditions.current.clear();
          return;
        }
        const created = await createProject({ name: "inbox" });
        if (generation !== identityGeneration.current) return;
        merge(created.project);
        setInboxError(null);
        localAdditions.current.clear();
      };
      const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
      if (locks?.request) {
        // cross-tab: the next tab re-lists inside the lock and finds this inbox
        await locks.request(`atlaslink:inbox:${identityRef.current ?? "anon"}`, provision);
      } else {
        await provision();
      }
    } catch (err) {
      // a stale failure must not release the successor identity's claim
      if (generation !== identityGeneration.current) return;
      ensuredInbox.current = false;
      setInboxError(err instanceof Error ? err.message : "failed to prepare inbox");
    }
  }, []);

  const addProject = useCallback(
    async (name: string): Promise<Project | null> => {
      try {
        const res = await createProject({ name });
        localAdditions.current.add(res.project.id);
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

  return { projects, loading, error, inboxError, refresh, addProject, ensureInbox };
}
