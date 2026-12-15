"use client";

import { useMemo, useState } from "react";
import { useSessions } from "@/hooks/useSessions";
import { useEvents } from "@/hooks/useEvents";
import { StatusBadge } from "@/components/StatusBadge";
import { ApprovalInbox } from "@/components/ApprovalInbox";
import { Button, EmptyState, Field } from "@/components/ui";
import { withLiveUpdates } from "@/lib/sessionProjection";
import type { Project, Session } from "@/lib/types";

export function groupByDate(sessions: Session[]): Map<string, Session[]> {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfYesterday = new Date(startOfToday);
  startOfYesterday.setDate(startOfToday.getDate() - 1);

  const toDayStart = (iso?: string): number | null => {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };

  const todayTime = startOfToday.getTime();
  const yesterdayTime = startOfYesterday.getTime();

  const groups = new Map<string, Session[]>();
  const older: Session[] = [];

  for (const s of sessions) {
    const t = toDayStart(s.createdAt);
    if (t === todayTime) {
      const arr = groups.get("Today") ?? [];
      arr.push(s);
      groups.set("Today", arr);
    } else if (t === yesterdayTime) {
      const arr = groups.get("Yesterday") ?? [];
      arr.push(s);
      groups.set("Yesterday", arr);
    } else {
      older.push(s);
    }
  }

  if (older.length > 0) groups.set("Older", older);
  return groups;
}

export function Sidebar({
  projects,
  projectsLoading,
  projectsError,
  inboxError,
  onRetryInbox,
  onCreateProject,
  onOpenProject,
  selectedSessionId,
  onSelectSession,
}: {
  projects: Project[];
  projectsLoading: boolean;
  projectsError: string | null;
  // inbox provisioning failures surface beside the (still visible) list
  inboxError?: string | null;
  onRetryInbox?: () => void;
  onCreateProject: (name: string) => Promise<Project | null>;
  onOpenProject?: (projectId: string) => void;
  selectedSessionId?: string;
  onSelectSession: (id: string) => void;
}) {
  const { sessions } = useSessions();
  const { events } = useEvents();
  const live = useMemo(() => withLiveUpdates(sessions, events), [sessions, events]);

  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());

  const toggle = (id: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newProjectName.trim();
    if (!trimmed) return;
    if (trimmed.length > 200) {
      setCreateError("Project name must be ≤200 characters");
      return;
    }
    setCreateError(null);
    const project = await onCreateProject(trimmed);
    if (project) {
      setNewProjectName("");
      setShowNewProject(false);
      setExpandedProjects((prev) => new Set(prev).add(project.id));
    }
  };

  const { projectMap, unassigned } = useMemo(() => {
    const map = new Map<string, Session[]>();
    const unassignedList: Session[] = [];
    for (const s of live) {
      if (s.projectId) {
        const arr = map.get(s.projectId) ?? [];
        arr.push(s);
        map.set(s.projectId, arr);
      } else {
        unassignedList.push(s);
      }
    }
    return { projectMap: map, unassigned: unassignedList };
  }, [live]);

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <span className="text-[10px] font-medium uppercase tracking-widest text-muted">Projects</span>
        <Button
          variant="ghost"
          size="sm"
          aria-label={showNewProject ? "Cancel new project" : "Create project"}
          aria-expanded={showNewProject}
          onClick={() => {
            setShowNewProject(!showNewProject);
            setCreateError(null);
          }}
        >
          {showNewProject ? "Cancel" : "+ New"}
        </Button>
      </div>

      <div className="border-b border-line empty:hidden">
        <ApprovalInbox onSelect={onSelectSession} />
      </div>

      {showNewProject && (
        <form
          onSubmit={handleCreateProject}
          onKeyDown={(event) => {
            if (event.key === "Escape") setShowNewProject(false);
          }}
          className="space-y-2 border-b border-line px-4 py-3"
        >
          <Field
            label="Project name"
            hideLabel
            autoFocus
            value={newProjectName}
            onChange={(e) => setNewProjectName(e.target.value)}
            placeholder="Project name"
            maxLength={200}
            error={createError}
          />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" size="sm">
              Create
            </Button>
          </div>
        </form>
      )}

      <div className="flex-1 overflow-y-auto px-2 py-2">
        {projectsLoading ? (
          <div className="space-y-2 px-2 py-2" aria-busy="true" aria-label="Loading projects">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="space-y-2">
                <div className="h-7 animate-pulse rounded-md bg-line" />
                <div className="ml-3 h-4 animate-pulse rounded bg-line" />
                <div className="ml-3 h-4 w-3/4 animate-pulse rounded bg-line" />
              </div>
            ))}
          </div>
        ) : projectsError ? (
          <p role="alert" className="px-2 py-4 text-xs text-danger">{projectsError}</p>
        ) : (
          <>
            {inboxError ? (
              <div role="alert" className="px-2 py-2 text-xs text-danger">
                {`Couldn't prepare the inbox (${inboxError}).`}
                {onRetryInbox ? (
                  <button type="button" onClick={() => onRetryInbox()} className="ml-2 underline">
                    Retry
                  </button>
                ) : null}
              </div>
            ) : null}
            {projects.map((project) => {
              const projectSessions = projectMap.get(project.id) ?? [];
              const groups = groupByDate(projectSessions);
              const expanded = expandedProjects.has(project.id);

              return (
                <div key={project.id} className="group mb-1">
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => toggle(project.id)}
                      aria-expanded={expanded}
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                    >
                      <span className="text-xs text-muted">{expanded ? "▼" : "▶"}</span>
                      <span className="truncate">{project.name}</span>
                      <span className="ml-auto font-mono text-xs text-muted">{projectSessions.length}</span>
                    </button>
                    {onOpenProject ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Open ${project.name}`}
                        title="Open project"
                        className="shrink-0 px-2"
                        onClick={() => onOpenProject(project.id)}
                      >
                        ⤢
                      </Button>
                    ) : null}
                  </div>
                  {expanded && (
                    <div className="ml-3">
                      {Array.from(groups.entries()).map(([label, items]) => (
                        <SessionGroup
                          key={label}
                          label={label}
                          sessions={items}
                          selectedSessionId={selectedSessionId}
                          onSelectSession={onSelectSession}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}

            {unassigned.length > 0 && (
              <div className="mt-2 border-t border-line pt-2">
                {Array.from(groupByDate(unassigned).entries()).map(([label, items]) => (
                  <SessionGroup
                    key={label}
                    label={label}
                    sessions={items}
                    selectedSessionId={selectedSessionId}
                    onSelectSession={onSelectSession}
                  />
                ))}
              </div>
            )}

            {projects.length === 0 && unassigned.length === 0 && (
              <EmptyState
                className="mx-2 my-4 border-0 px-3 py-6"
                title="No sessions yet"
                body="Start a task and it lands here, grouped by project."
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function SessionGroup({
  label,
  sessions,
  selectedSessionId,
  onSelectSession,
}: {
  label: string;
  sessions: Session[];
  selectedSessionId?: string;
  onSelectSession: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);

  return (
    <div className="mb-1">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs font-medium text-muted hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface rounded-sm"
      >
        <span className="text-[10px]">{expanded ? "▼" : "▶"}</span>
        {label}
        <span className="ml-auto font-mono text-[10px]">{sessions.length}</span>
      </button>
      {expanded && (
        <div className="ml-1">
          {sessions.map((s) => (
            <button
              key={s.sessionId}
              onClick={() => onSelectSession(s.sessionId)}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface ${
                s.sessionId === selectedSessionId
                  ? "bg-accent/15 text-accent"
                  : "text-foreground hover:bg-raised"
              }`}
            >
              <StatusBadge status={s.status} />
              <span className="truncate">{s.task.prompt || s.sessionId}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
