"use client";

import { Suspense, useEffect, useRef, useState, useMemo, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Sidebar } from "@/components/Sidebar";
import { SessionComposer } from "@/components/SessionComposer";
import { NodePalette } from "@/components/NodePalette";
import { SocietyDiagram } from "@/components/SocietyDiagram";
import { SessionInspector } from "@/components/SessionInspector";
import { RoomView } from "@/components/room/RoomView";
import { StatusBadge } from "@/components/StatusBadge";
import { Button, Sheet } from "@/components/ui";
import { OnboardingTour } from "@/components/OnboardingTour";
import { ProjectSheet } from "@/components/ProjectSheet";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useProjects } from "@/hooks/useProjects";
import { useAuth } from "@/hooks/useAuth";
import { useSessions } from "@/hooks/useSessions";
import { useDraftFlow } from "@/hooks/useDraftFlow";
import type { AgentConfig } from "@/lib/config";
import { useEvents } from "@/hooks/useEvents";
import { decodeShareLink, encodeShareLink, canonicalUrl } from "@/lib/shareLink";
import { hasStoredSidebarOpen, loadSidebarOpen, saveSidebarOpen } from "@/lib/sidebarState";
import { clearLastSession, isDiagramMode, loadDiagramMode, loadLastSession, saveDiagramMode, saveLastSession } from "@/lib/uiPrefs";
import { replyToSession, steerSession, cancelSession, createTask, askFollowup, getMembers, getTasks, ApiError } from "@/lib/api";
import { ChatComposer, type ReplyTarget } from "@/components/ChatComposer";
import { WorkspacePanel } from "@/components/WorkspacePanel";
import { AgentManager } from "@/components/AgentManager";
import type { MemberDirectoryEntry } from "@/lib/types";
import { useRoomPresence } from "@/hooks/useRoomPresence";
import { useDeliveryReceipts } from "@/hooks/useDeliveryReceipts";
import type { GraphMode } from "@/lib/graph";
import type { BridgeEvent, Session } from "@/lib/types";

/** One line that tells the reader what the session needs from them. */
function sessionSentence(session: Session | null): string {
  if (!session) return "Nothing selected yet.";
  switch (session.status) {
    case "awaiting_input":
      return "Atlas is waiting on your answer below. Approve, reject, or reply in your own words.";
    case "running":
      return "The room is live. Follow the run as it happens, or steer it from the composer.";
    case "queued":
      return "Queued. The room starts as soon as an agent picks it up.";
    case "succeeded":
      return "This run finished. Ask a follow-up to keep the same thread going.";
    case "failed":
      return "The run failed. Check the record, then resume or start a new session.";
    case "cancelled":
      return "This run was cancelled. Resume it or start a new session.";
    default:
      return "The session as a live room.";
  }
}

// Typing heartbeats older than this drop out of the indicator.
const TYPING_FRESH_MS = 6000;

// Phones (<md) get the sidebar as an overlay drawer; matchMedia keeps the
// check mockable in jsdom, which has no viewport of its own.
function isPhoneViewport(): boolean {  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 767px)").matches
    );
  } catch {
    return false;
  }
}

function HomeInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { session } = useAuth();
  const rawSession = searchParams.get("session");
  const rawProject = searchParams.get("project");
  const rawQ = searchParams.get("q");
  const decoded = rawQ ? decodeShareLink(rawQ) : null;
  const selectedSessionId = rawSession ?? decoded?.s ?? undefined;
  const selectedProjectId = rawProject ?? decoded?.p ?? undefined;
  const selectedNodeId = searchParams.get("node") ?? decoded?.n ?? undefined;
  const rawMode = (searchParams.get("mode") ?? (decoded?.m as string) ?? loadDiagramMode("full")) as GraphMode;
  const mode: GraphMode = (["chain", "fanout", "full"].includes(rawMode) ? rawMode : "full") as GraphMode;
  const { projects, loading: projectsLoading, error: projectsError, inboxError, addProject, ensureInbox } = useProjects();
  const { sessions, loading: sessionsLoading, error: sessionsError, refresh: refreshSessions, hydrateSession, patchSessionStatus } = useSessions();
  const { events, sessionTyping = [] } = useEvents();
  const { members } = useRoomPresence(selectedSessionId);
  // Composer drafts are per-session overlay state — empty until the user
  // drops the first palette agent, so the live diagram renders untouched.
  const drafts = useDraftFlow(selectedSessionId ?? "");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  // Secondary surfaces (diagram, agents, workspace) open on demand: the room
  // stays the only thing stacked under the header.
  const [sheet, setSheet] = useState<null | "diagram" | "agents" | "workspace">(null);
  const [openProjectId, setOpenProjectId] = useState<string | null>(null);
  // the global sessions page may not contain this project's rows — fetch them
  // per project so the sheet's empty state only follows a confirmed empty result
  const [projectSessions, setProjectSessions] = useState<{ id: string; sessions: Session[]; loading: boolean; error: string | null }>({ id: "", sessions: [], loading: false, error: null });
  useEffect(() => {
    if (!openProjectId) return;
    let cancelled = false;
    const forId = openProjectId;
    void getTasks(50, 0, forId)
      .then((res) => {
        if (!cancelled) setProjectSessions({ id: forId, sessions: res.sessions, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (!cancelled) setProjectSessions({ id: forId, sessions: [], loading: false, error: err instanceof Error ? err.message : "failed to load project sessions" });
      });
    return () => {
      cancelled = true;
    };
  }, [openProjectId]);
  const [composerProjectId, setComposerProjectId] = useState<string | undefined>(undefined);
  const [composerProjectRequest, setComposerProjectRequest] = useState(0);
  const [tourOpen, setTourOpen] = useState(false);
  const copyTimer = useRef<number | null>(null);
  // Sidebar drawer: open on desktop, closed on phones unless the user chose
  // otherwise. The phone default adjusts during render (React's "adjust
  // state during render" pattern, same as the thread's session reset) so the
  // committed output never flashes the desktop default on small screens.
  const [sidebarOpen, setSidebarOpen] = useState(() => loadSidebarOpen(true));
  const [phoneDefaultApplied, setPhoneDefaultApplied] = useState(false);
  if (!phoneDefaultApplied && !hasStoredSidebarOpen() && isPhoneViewport()) {
    setPhoneDefaultApplied(true);
    setSidebarOpen(false);
  }
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // the composer requires a project — a tenant with none gets its inbox on load
  useEffect(() => {
    if (session && !projectsLoading) void ensureInbox();
  }, [session, projectsLoading, ensureInbox]);
  useEffect(() => {
    saveSidebarOpen(sidebarOpen);
  }, [sidebarOpen]);
  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // an open sheet (or the tour) owns Escape — stopPropagation cannot recall this listener
      if (sheet || openProjectId || tourOpen) return;
      setSidebarOpen(false);
      toggleRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sidebarOpen, sheet, openProjectId, tourOpen]);
  const closeSidebar = useCallback(() => {
    setSidebarOpen(false);
    toggleRef.current?.focus();
  }, []);
  const renderSidebarToggle = () => (
    <button
      ref={toggleRef}
      type="button"
      aria-label="Toggle sidebar"
      aria-expanded={sidebarOpen}
      aria-controls="sidebar"
      onClick={() => {
        const next = !sidebarOpen;
        setSidebarOpen(next);
        if (next) closeRef.current?.focus();
      }}
      className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-raised px-3 py-1.5 text-sm text-foreground hover:bg-raised/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors md:hidden"
    >
      ☰
    </button>
  );

  const [inspectorNode, setInspectorNode] = useState<{ id: string; type: string; data: unknown } | null>(null);
  const [replyContent, setReplyContent] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [steerContent, setSteerContent] = useState("");
  const [steerBusy, setSteerBusy] = useState(false);
  const [steerError, setSteerError] = useState<string | null>(null);
  // room chat reply target + tenant directory for @mentions (Phase B); the
  // target carries its session so a stale pick from a previous room is
  // ignored, never cleared in an effect
  const [reply, setReply] = useState<{ sid: string | undefined; target: ReplyTarget | null }>({ sid: undefined, target: null });
  const replyTo = reply.sid === selectedSessionId ? reply.target : null;
  const [directory, setDirectory] = useState<MemberDirectoryEntry[]>([]);
  useEffect(() => {
    // directory only matters with a session open; failures leave it empty
    // (mentions degrade to plain text, never block the send)
    if (!selectedSessionId) return;
    let cancelled = false;
    void getMembers()
      .then((res) => {
        if (!cancelled) setDirectory(res.members);
      })
      .catch(() => {
        if (!cancelled) setDirectory([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId]);

  const selectedSession = useMemo(() => sessions.find((s) => s.sessionId === selectedSessionId) ?? null, [sessions, selectedSessionId]);
  // Live status sync: the list loads once, so lifecycle transitions arriving
  // over SSE patch the row in place — without this a session that fails
  // seconds after load still offers Steer until a manual refresh. The
  // eventId cursor applies each frame once; patchSessionStatus rank-guards
  // against stale or replayed frames.
  const processedEventRef = useRef<number>(-1);
  useEffect(() => {
    if (!patchSessionStatus) return;
    for (const e of events) {
      if (typeof e.eventId !== "number" || e.eventId <= processedEventRef.current) continue;
      processedEventRef.current = e.eventId;
      const status =
        e.type === "session.queued" ? "queued"
        : e.type === "session.started" ? "running"
        : e.type === "session.awaiting_input" || e.type === "session.parked" ? "awaiting_input"
        : e.type === "session.succeeded" ? "succeeded"
        : e.type === "session.failed" ? "failed"
        : e.type === "session.cancelled" ? "cancelled"
        : null;
      if (status && typeof e.sessionId === "string") patchSessionStatus(e.sessionId, status);
    }
  }, [events, patchSessionStatus]);
  // Terminal sessions replay the durable memberEvents instead of the live
  // stream — past/failed runs must fill the inspector without an SSE replay;
  // non-terminal sessions keep the live feed exactly as before.
  const mergedEvents = useMemo<BridgeEvent[]>(() => {
    const s = selectedSession;
    const terminal = s !== null && (s.status === "succeeded" || s.status === "failed" || s.status === "cancelled");
    if (!terminal || !s.memberEvents || s.memberEvents.length === 0) return events;
    return s.memberEvents.map(
      (payload) =>
        ({
          ...payload,
          eventId: -1,
          type: typeof payload.type === "string" ? payload.type : "unknown",
          correlationId: s.correlationId,
          sessionId: s.sessionId,
        }) as BridgeEvent,
    );
  }, [selectedSession, events]);
  // Per-turn delivery ticks: tracks this tab's sends and correlates them
  // against the live SSE echoes (see useDeliveryReceipts).
  const { trackSend, settleSend, assign } = useDeliveryReceipts(mergedEvents);
  // Typing indicators (display-only — this client never publishes): fresh
  // heartbeats for the selected session, latest state per name wins. Render
  // stays pure: "now" is derived from the newest heartbeat until a timer
  // advances the clock state, and timers re-arm through clockNow so entries
  // drop out without any synchronous setState-in-effect.
  const [clockNow, setClockNow] = useState<number | null>(null);
  const typingNames = useMemo(() => {
    if (!selectedSessionId) return [];
    const latest = new Map<string, { typing: boolean; at: number }>();
    for (const t of sessionTyping) {
      if (t.sessionId !== selectedSessionId) continue;
      latest.set(t.name, { typing: t.typing, at: t.at });
    }
    const newest = [...latest.values()].reduce((m, s) => Math.max(m, s.at), 0);
    const now = clockNow ?? newest;
    return [...latest]
      .filter(([, s]) => s.typing && now - s.at < TYPING_FRESH_MS)
      .map(([name]) => name)
      .sort();
  }, [sessionTyping, selectedSessionId, clockNow]);
  useEffect(() => {
    if (!selectedSessionId) return;
    if (clockNow === null) {
      // seed the wall clock without a synchronous setState-in-effect — the
      // pre-seed paint derives "now" from the newest heartbeat instead
      const seed = window.setTimeout(() => setClockNow(Date.now()), 0);
      return () => window.clearTimeout(seed);
    }
    const remaining = sessionTyping
      .filter((t) => t.sessionId === selectedSessionId && t.typing)
      .map((t) => TYPING_FRESH_MS - (clockNow - t.at))
      .filter((ms) => ms > 0);
    if (remaining.length === 0) return;
    const timer = window.setTimeout(() => setClockNow(Date.now()), Math.min(...remaining));
    return () => window.clearTimeout(timer);
  }, [sessionTyping, selectedSessionId, clockNow]);
  // The inspector fallback must be transient-only: still resolving means the
  // list is loading or an unresolved deep link has no error yet — a reported
  // error means resolution failed and the fallback applies.
  const inspectorContextLoading = sessionsLoading || (!!selectedSessionId && !selectedSession && !sessionsError);
  const isSteerable = selectedSession?.status === "queued" || selectedSession?.status === "running";
  // One contextual composer, reply > steer > chat: the awaiting question
  // accepts the reply, a live run accepts a steer, anything else chats.
  const awaitingQuestion = selectedSession?.nextStep?.awaiting_input || selectedSession?.status === "awaiting_input"
    ? { prompt: selectedSession.question?.question ?? selectedSession.nextStep?.prompt ?? "Awaiting input", context: selectedSession.question?.context }
    : null;
  const composerMode = awaitingQuestion ? "reply" : isSteerable ? "steer" : "chat";

  // Deep-link hydration: a shared ?session= id may sit beyond the one-shot
  // list page, so fetch the single row instead of leaving context empty.
  // hydrateSession records failures in the sessions error state, which the
  // banner below renders while no session is selected.
  // A 404 means the shared id no longer exists — the page must say so once
  // instead of letting hydrate failures bounce generic reload hints forever.
  const [dismissedSessionsError, setDismissedSessionsError] = useState(false);
  const [sharedSessionGoneId, setSharedSessionGoneId] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedSessionId || selectedSession || sessionsLoading) return;
    hydrateSession(selectedSessionId).catch((err) => {
      // hydrateSession records non-404 failures in the sessions error state;
      // a 404 here means the shared id no longer exists
      if (err instanceof ApiError && err.status === 404) setSharedSessionGoneId(selectedSessionId);
    });
  }, [selectedSessionId, selectedSession, sessionsLoading, hydrateSession]);
  const sharedSessionGone = sharedSessionGoneId !== null && sharedSessionGoneId === selectedSessionId;

  // Fresh visits to bare `/` reopen the last session instead of stranding a
  // returning user at the composer — explicit back-to-composer clears the
  // stored id first (so no restore loop), and share links win over the
  // stored default. replace keeps the restore out of back-button history.
  useEffect(() => {
    if (selectedSessionId || rawQ || searchParams.get("node")) return;
    const last = loadLastSession();
    if (!last) return;
    router.replace(last.project ? `?session=${last.session}&project=${last.project}` : `?session=${last.session}`);
  }, [selectedSessionId, rawQ, searchParams, router]);

  const handleSelectSession = useCallback(
    (id: string, projectId?: string) => {
      // the project sheet knows its project even when the session is absent
      // from the global page; the lookup stays as the fallback for other callers
      const projectOfSession = projectId ?? sessions.find((s) => s.sessionId === id)?.projectId;
      const params = new URLSearchParams(searchParams.toString());
      params.set("session", id);
      if (projectOfSession) params.set("project", projectOfSession);
      params.delete("q");
      // The inspector shows another session's node payload otherwise.
      params.delete("node");
      router.push(`?${params.toString()}`);
      setInspectorNode(null);
      saveLastSession(id, projectOfSession);
      // On phones the drawer hands over the room on selection.
      if (isPhoneViewport()) setSidebarOpen(false);
    },
    [router, searchParams, sessions]
  );

  const handleOpenProject = useCallback((id: string) => {
    // reopening the same project refetches its sessions: show loading (and
    // drop the previous error) instead of the stale empty/error state
    setProjectSessions((prev) => (prev.id === id ? { ...prev, loading: true, error: null } : prev));
    setOpenProjectId(id);
  }, []);

  const handleCloseSession = useCallback(() => {
    clearLastSession();
    const params = new URLSearchParams(searchParams.toString());
    params.delete("session");
    params.delete("project");
    params.delete("node");
    params.delete("q");
    const qs = params.toString();
    router.push(qs ? `/atlas?${qs}` : "/atlas");
    setInspectorNode(null);
  }, [router, searchParams]);

  const handleNodeConfigChange = useCallback((nodeId: string, config: AgentConfig) => {
    drafts.updateNodeConfig(nodeId, config);
  }, [drafts]);

  // Touch fallback for the palette: phones have no drag-and-drop, so a tap
  // drops the agent at a cascade offset through the same draft path as a
  // drop — the user drags it into place on the canvas afterwards.
  const handleAddAgent = useCallback((agentType: string) => {
    const slot = drafts.draftNodes.length % 8;
    drafts.addDraftNode(agentType, { x: 48 * slot, y: 48 * slot });
  }, [drafts]);

  const handleNodeClick = useCallback(
    (id: string, type: string, data: unknown) => {
      // the diagram sheet would cover the inspector (z-50 over z-40) and its
      // focus trap would reclaim Tab — close it so the inspector is usable
      setSheet(null);
      setInspectorNode({ id, type, data });
      const params = new URLSearchParams(searchParams.toString());
      params.set("node", id);
      router.replace(`?${params.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const handleCloseInspector = useCallback(() => {
    setInspectorNode(null);
    const params = new URLSearchParams(searchParams.toString());
    params.delete("node");
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [router, searchParams]);

  // Copy feedback: clipboard denial (permissions, insecure context) surfaces
  // as Copy failed instead of a silent no-op.
  const handleCopyLink = useCallback(async () => {
    if (!selectedSessionId) return;
    const share = selectedProjectId ? canonicalUrl(selectedProjectId, selectedSessionId) : `?session=${selectedSessionId}`;
    const q = encodeShareLink({ p: selectedProjectId, s: selectedSessionId, n: selectedNodeId ?? undefined, m: mode });
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${share} or ${window.location.origin}/?q=${q}`);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 2000);
  }, [selectedProjectId, selectedSessionId, selectedNodeId, mode]);

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  const sendReply = useCallback(async (content: string) => {
    if (!selectedSessionId || !content.trim()) return;
    const trimmed = content.trim();
    const receiptKey = trackSend(selectedSessionId, trimmed);
    setReplyBusy(true);
    setReplyError(null);
    try {
      const res = await replyToSession(selectedSessionId, trimmed);
      settleSend(receiptKey, true);
      setReplyContent("");
      // the parked original keeps its state server-side, but the list holds a
      // stale copy until refetch — refresh before following the follow-up
      await refreshSessions();
      // linked-session resume: follow the follow-up, the parked original stays behind
      if (res?.resumedSession?.sessionId) handleSelectSession(res.resumedSession.sessionId);
    } catch (e) {
      settleSend(receiptKey, false);
      setReplyError(e instanceof Error ? e.message : "Reply failed. Check the session and retry.");
    } finally {
      setReplyBusy(false);
    }
  }, [selectedSessionId, handleSelectSession, refreshSessions, trackSend, settleSend]);

  const handleReply = useCallback(() => {
    void sendReply(replyContent);
  }, [sendReply, replyContent]);

  const handleSteer = useCallback(async () => {
    if (!selectedSessionId || !steerContent.trim()) return;
    const trimmed = steerContent.trim();
    const receiptKey = trackSend(selectedSessionId, trimmed);
    setSteerBusy(true);
    setSteerError(null);
    try {
      await steerSession(selectedSessionId, trimmed);
      settleSend(receiptKey, true);
      setSteerContent("");
      await refreshSessions();
    } catch (e) {
      settleSend(receiptKey, false);
      setSteerError(e instanceof Error ? e.message : "Steer failed. Check the session and retry.");
    } finally {
      setSteerBusy(false);
    }
  }, [selectedSessionId, steerContent, refreshSessions, trackSend, settleSend]);

  const handleInterrupt = useCallback(async () => {
    if (!selectedSessionId) return;
    setSteerBusy(true);
    setSteerError(null);
    try {
      await cancelSession(selectedSessionId);
      await refreshSessions();
    } catch (e) {
      setSteerError(e instanceof Error ? e.message : "Interrupt failed. Check the session and retry.");
    } finally {
      setSteerBusy(false);
    }
  }, [selectedSessionId, refreshSessions]);

  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [followupContent, setFollowupContent] = useState("");
  const [followupBusy, setFollowupBusy] = useState(false);
  const [followupError, setFollowupError] = useState<string | null>(null);
  // Spin up a follow-up carrying the same member/prompt/project/provider
  // instead of making pasted-prompt surgery on a terminal corpse.
  const handleResume = useCallback(async () => {
    if (!selectedSession) return;
    setResumeBusy(true);
    setResumeError(null);
    try {
      const res = await createTask({
        member: selectedSession.task.member,
        prompt: selectedSession.task.prompt,
        ...(selectedSession.projectId !== undefined ? { projectId: selectedSession.projectId } : {}),
        ...(selectedSession.tweaks !== undefined ? { tweaks: selectedSession.tweaks } : {}),
      });
      router.push(res.session.projectId ? canonicalUrl(res.session.projectId, res.session.sessionId) : `/`);
      await refreshSessions();
    } catch (e) {
      setResumeError(e instanceof Error ? e.message : "Could not resume. Start a new session instead.");
    } finally {
      setResumeBusy(false);
    }
  }, [selectedSession, router, refreshSessions]);

  // Question about a terminal session: steer/reply/message all 409 there,
  // so the question becomes a linked follow-up answered by the same member
  // (the mediator delegates to exactly one) — then the room follows it.
  const handleFollowup = useCallback(async () => {
    if (!selectedSession || !followupContent.trim()) return;
    const trimmed = followupContent.trim();
    setFollowupBusy(true);
    setFollowupError(null);
    try {
      const res = await askFollowup(selectedSession.sessionId, trimmed);
      setFollowupContent("");
      await refreshSessions();
      handleSelectSession(res.followupSession.sessionId);
    } catch (e) {
      setFollowupError(e instanceof Error ? e.message : "Follow-up failed. Resume or start a new session.");
    } finally {
      setFollowupBusy(false);
    }
  }, [selectedSession, followupContent, refreshSessions, handleSelectSession]);

  return (
    <div className="flex min-h-[60vh] flex-1 overflow-hidden" data-testid="home-content">
      <aside
        id="sidebar"
        data-state={sidebarOpen ? "open" : "closed"}
        className={`fixed md:static inset-y-0 left-0 z-40 flex w-64 max-w-[85vw] shrink-0 flex-col border-r border-line bg-surface overflow-hidden transition-[transform,width] ${
          sidebarOpen ? "translate-x-0 md:w-64" : "-translate-x-full md:translate-x-0 md:w-0 md:border-0"
        }`}
        aria-label="Sidebar"
      >
        <button
          ref={closeRef}
          type="button"
          onClick={closeSidebar}
          aria-label="Close sidebar"
          className="inline-flex min-h-[44px] items-center justify-end px-4 py-1.5 text-sm text-muted hover:text-foreground md:hidden"
        >
          ✕
        </button>
        <ErrorBoundary>
          <Sidebar
            projects={projects}
            projectsLoading={projectsLoading}
            projectsError={projectsError}
            inboxError={inboxError}
            onRetryInbox={() => void ensureInbox()}
            onCreateProject={addProject}
            onOpenProject={handleOpenProject}
            selectedSessionId={selectedSessionId}
            onSelectSession={handleSelectSession}
          />
        </ErrorBoundary>
      </aside>
      {sidebarOpen && (
        <button
          type="button"
          onClick={closeSidebar}
          aria-label="Dismiss sidebar"
          data-testid="sidebar-backdrop"
          className="fixed inset-0 z-30 bg-black/50 md:hidden"
        />
      )}
      <main className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden" data-testid="home-main">
        {selectedSessionId ? (
          <div className="mx-auto max-w-6xl px-4 sm:px-8 py-4 sm:py-12">
            <div className="mb-3 flex flex-wrap items-center gap-1.5">
              {renderSidebarToggle()}
              <Button variant="ghost" size="sm" onClick={handleCloseSession} className="md:hidden">
                ← New session
              </Button>
              <span className="min-w-0 flex-1" />
              <Button variant="ghost" size="sm" data-tour="diagram" onClick={() => setSheet("diagram")}>
                Diagram
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setSheet("agents")}>
                Agents
              </Button>
              {selectedProjectId ? (
                <Button variant="ghost" size="sm" onClick={() => setSheet("workspace")}>
                  Workspace
                </Button>
              ) : null}
              <Button variant="secondary" size="sm" onClick={() => void handleCopyLink()}>
                {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy link"}
              </Button>
              <span role="status" aria-live="polite" className="sr-only">
                {copyState === "copied" ? "Link copied" : copyState === "failed" ? "Copy failed" : ""}
              </span>
            </div>
            <header className="mb-5">
              <div className="flex flex-wrap items-center gap-2">
                <h1
                  className="min-w-0 truncate text-xl font-semibold tracking-tight text-foreground sm:text-2xl"
                  style={{ fontFamily: "var(--font-display)" }}
                >
                  {selectedSession?.task.prompt ?? "This room"}
                </h1>
                {selectedSession ? <StatusBadge status={selectedSession.status} /> : null}
              </div>
              <p className="mt-1.5 text-sm leading-6 text-muted">{sessionSentence(selectedSession)}</p>
            </header>
            {sharedSessionGone ? (
              <div role="alert" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-gold/40 bg-gold/10 p-4 text-sm text-gold">
                <span>That room is no longer available. Start a new session.</span>
                <button type="button" onClick={handleCloseSession} className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-background transition-opacity hover:opacity-90">Start a new session</button>
              </div>
            ) : sessionsError && !selectedSession && !dismissedSessionsError ? (
              <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-danger/30 bg-danger/10 p-3 text-sm text-danger">
                <span className="flex flex-wrap items-center gap-2">
                  {`Couldn't load sessions (${sessionsError}).`}
                </span>
                <button type="button" onClick={() => void refreshSessions()} className="underline hover:text-danger">Retry</button>
                <button type="button" onClick={() => setDismissedSessionsError(true)} className="ml-2 underline hover:text-green-400">Dismiss</button>
              </div>
            ) : null}
            <div className="space-y-6">
              {/* the room: the hand-it-to-the-room surface — presence, the
                  shared thread, the live run chain and the approval gate */}
              <ErrorBoundary>
                <RoomView
                  session={selectedSession ?? null}
                  events={mergedEvents}
                  members={members}
                  typing={typingNames}
                  assignReceipts={selectedSession ? (turns) => assign(selectedSession.sessionId, selectedSession.correlationId, turns) : undefined}
                  self={session ? { id: session.userId, name: session.email } : null}
                  onApprove={() => void sendReply("approve")}
                  onReject={() => void sendReply("reject")}
                  onReply={selectedSession && (selectedSession.status === "queued" || selectedSession.status === "running") ? (target) => setReply({ sid: selectedSessionId, target }) : undefined}
                  composerNode={
                    selectedSession && (selectedSession.status === "queued" || selectedSession.status === "running") ? (
                      <ChatComposer sessionId={selectedSession.sessionId} directory={directory} replyTo={replyTo} onClearReply={() => setReply({ sid: selectedSessionId, target: null })} onSent={() => void refreshSessions()} />
                    ) : undefined
                  }
                  composer={
                    composerMode === "reply"
                      ? { mode: "reply", value: replyContent, onChange: setReplyContent, onSubmit: handleReply, busy: replyBusy, error: replyError }
                      : composerMode === "steer"
                        ? { mode: "steer", value: steerContent, onChange: setSteerContent, onSubmit: () => void handleSteer(), busy: steerBusy, error: steerError, onInterrupt: () => void handleInterrupt() }
                        : { mode: "followup", value: followupContent, onChange: setFollowupContent, onSubmit: () => void handleFollowup(), busy: followupBusy, error: followupError, onResume: () => void handleResume(), resumeBusy, resumeError }
                  }
                />
              </ErrorBoundary>
            </div>
            <SessionInspector open={Boolean(inspectorNode)} onClose={handleCloseInspector} session={selectedSession} events={mergedEvents} selectedNode={inspectorNode} contextLoading={inspectorContextLoading} onConfigChange={handleNodeConfigChange} />
            <Sheet
              open={sheet === "diagram"}
              onClose={() => setSheet(null)}
              title="Session diagram"
              description={selectedSession ? `${selectedSession.task.member} · ${selectedSession.status}` : undefined}
              width="xl"
            >
              <div className="space-y-4">
                <NodePalette onSelect={handleAddAgent} />
                <ErrorBoundary>
                  <SocietyDiagram
                    selectedSessionId={selectedSessionId}
                    mode={mode}
                    onNodeClick={handleNodeClick}
                    selectedNodeId={selectedNodeId}
                    draftNodes={drafts.draftNodes}
                    draftEdges={drafts.draftEdges}
                    onDraftDrop={drafts.addDraftNode}
                    onDraftConnect={drafts.connectDraft}
                    onDraftNodesChange={drafts.applyDraftChanges}
                  />
                </ErrorBoundary>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted">Layout</span>
                  {(["chain", "fanout", "full"] as const).map((option) => (
                    <Button
                      key={option}
                      size="sm"
                      variant={mode === option ? "secondary" : "ghost"}
                      onClick={() => {
                        if (isDiagramMode(option)) saveDiagramMode(option);
                        const params = new URLSearchParams(searchParams.toString());
                        params.set("mode", option);
                        router.push(`?${params.toString()}`);
                      }}
                    >
                      {option === "full" ? "full DAG" : option}
                    </Button>
                  ))}
                </div>
              </div>
            </Sheet>
            <Sheet open={sheet === "agents"} onClose={() => setSheet(null)} title="Agents" description="The members this workspace can hand work to." width="xl">
              <ErrorBoundary>
                <AgentManager />
              </ErrorBoundary>
            </Sheet>
            {selectedProjectId ? (
              <Sheet open={sheet === "workspace"} onClose={() => setSheet(null)} title="Project workspace" description={selectedProjectId} width="lg">
                <ErrorBoundary>
                  <WorkspacePanel key={selectedProjectId} projectId={selectedProjectId} sessionId={selectedSessionId} />
                </ErrorBoundary>
              </Sheet>
            ) : null}
          </div>
        ) : (
          <div className="px-4 pt-4 sm:px-8 sm:pt-8">
            <div className="mx-auto flex max-w-2xl items-center justify-between gap-2">
              {renderSidebarToggle()}
              <Button variant="ghost" size="sm" onClick={() => setSheet("agents")}>
                Agents
              </Button>
            </div>
            <ErrorBoundary>
              <SessionComposer
                projects={projects}
                defaultProjectId={composerProjectId}
                defaultProjectRequest={composerProjectRequest}
                onCreateSession={handleSelectSession}
              />
            </ErrorBoundary>
            <Sheet open={sheet === "agents"} onClose={() => setSheet(null)} title="Agents" description="The members this workspace can hand work to." width="xl">
              <ErrorBoundary>
                <AgentManager />
              </ErrorBoundary>
            </Sheet>
          </div>
        )}
      </main>
      <ProjectSheet
        project={projects.find((p) => p.id === openProjectId) ?? null}
        sessions={projectSessions.id === openProjectId ? projectSessions.sessions : []}
        sessionsLoading={projectSessions.id === openProjectId ? projectSessions.loading : true}
        sessionsError={projectSessions.id === openProjectId ? projectSessions.error : null}
        onClose={() => setOpenProjectId(null)}
        onAskAtlas={(projectId) => {
          setComposerProjectId(projectId);
          setComposerProjectRequest((r) => r + 1);
          setOpenProjectId(null);
          handleCloseSession();
        }}
        onSelectSession={(sessionId) => {
          const projectId = openProjectId ?? undefined;
          setOpenProjectId(null);
          handleSelectSession(sessionId, projectId);
        }}
      />
      <OnboardingTour onOpenChange={setTourOpen} screenKey={selectedSessionId ?? "composer"} />
      </div>
  );
}

export default function HomeClient() {
  const router = useRouter();
  const { session } = useAuth();
  useEffect(() => {
    if (!session) router.replace("/login?next=/atlas");
  }, [router, session]);
  if (!session) return <div className="mx-auto flex min-h-[60vh] max-w-md items-center justify-center px-6 text-center"><div><p className="text-xs font-medium uppercase tracking-[0.2em] text-accent">Private workspace</p><h1 className="mt-3 text-2xl font-semibold text-foreground">Sign in before entering the room.</h1><p className="mt-3 text-sm leading-6 text-muted">Your projects, sessions and shared context are available after authentication.</p></div></div>;
  return (
    <Suspense fallback={<div className="p-8 text-sm text-muted">Loading…</div>}>
      <HomeInner />
    </Suspense>
  );
}
