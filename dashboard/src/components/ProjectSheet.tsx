"use client";

import { useState } from "react";
import { Button, EmptyState, Sheet } from "@/components/ui";
import { StatusBadge } from "@/components/StatusBadge";
import { WorkspacePanel } from "@/components/WorkspacePanel";
import { ContextPanel } from "@/components/ContextPanel";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import type { Project, Session } from "@/lib/types";

/**
 * A project is the unit people organise work around, so it gets one surface:
 * its sessions on one tab, the shared workspace on the other, and a single
 * way in — asking Atlas from inside it.
 */
export function ProjectSheet({
  project,
  sessions,
  sessionsLoading = false,
  sessionsError = null,
  onClose,
  onAskAtlas,
  onSelectSession,
}: {
  project: Project | null;
  sessions: Session[];
  sessionsLoading?: boolean;
  sessionsError?: string | null;
  onClose: () => void;
  onAskAtlas: (projectId: string) => void;
  onSelectSession: (sessionId: string) => void;
}) {
  const [tab, setTab] = useState<"sessions" | "workspace" | "context">("sessions");
  // visited panels stay mounted (hidden) so tab switches preserve drafts
  const [visited, setVisited] = useState<ReadonlySet<string>>(new Set(["sessions"]));

  if (!project) return null;

  return (
    <Sheet
      open
      onClose={onClose}
      title={project.name}
      description={`${sessions.length} session${sessions.length === 1 ? "" : "s"} · shared workspace`}
      width="xl"
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-muted">Ask once. The room keeps the record.</span>
          <Button variant="primary" onClick={() => onAskAtlas(project.id)}>
            Ask Atlas here
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-1" role="tablist" aria-label="Project views">
          {(["sessions", "workspace", "context"] as const).map((option) => (
            <Button
              key={option}
              size="sm"
              role="tab"
              id={`project-tab-${option}`}
              aria-controls={`project-panel-${option}`}
              aria-selected={tab === option}
              variant={tab === option ? "secondary" : "ghost"}
              onClick={() => { setTab(option); setVisited((prev) => (prev.has(option) ? prev : new Set(prev).add(option))); }}
            >
              {option}
            </Button>
          ))}
        </div>

        {tab === "sessions" ? (
          <div role="tabpanel" id="project-panel-sessions" aria-labelledby="project-tab-sessions">
          {sessionsLoading ? (
            <p className="text-sm text-muted" role="status">Loading sessions…</p>
          ) : sessionsError ? (
            <EmptyState title="Could not load sessions" body={sessionsError} />
          ) : sessions.length === 0 ? (
            <EmptyState
              title="No sessions in this project yet"
              body="Ask Atlas here and the first room opens in this project."
            />
          ) : (
            <ul className="divide-y divide-line rounded-card border border-line">
              {sessions.map((session) => (
                <li key={session.sessionId}>
                  <button
                    type="button"
                    onClick={() => onSelectSession(session.sessionId)}
                    className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-raised/60"
                  >
                    <StatusBadge status={session.status} compact />
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={session.task.prompt}>
                      {session.task.prompt}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-muted">{session.task.member}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          </div>
        ) : null}
        {visited.has("workspace") ? (
          <div role="tabpanel" id="project-panel-workspace" aria-labelledby="project-tab-workspace" hidden={tab !== "workspace"}>
            <ErrorBoundary><WorkspacePanel key={project.id} projectId={project.id} /></ErrorBoundary>
          </div>
        ) : null}
        {visited.has("context") ? (
          <div role="tabpanel" id="project-panel-context" aria-labelledby="project-tab-context" hidden={tab !== "context"}>
            <ErrorBoundary><ContextPanel key={project.id} projectId={project.id} /></ErrorBoundary>
          </div>
        ) : null}
      </div>
    </Sheet>
  );
}
