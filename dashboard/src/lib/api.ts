import type { Session, TaskListResponse, Project, ProjectListResponse, MemberDirectoryEntry, NotificationListResponse, AgentListResponse, CustomAgent } from "./types";
import { loadAuth, clearAuth, saveAuth } from "./auth";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// The browser stays same-origin: /api/* is served by the BFF route handler
// (src/app/api/[...path]/route.ts) which forwards to the daemon.
const API_BASE = "/api";

/**
 * Minimal typed fetch wrapper for the daemon surface. The browser only ever
 * talks same-origin to /api/* — src/app/api/[...path]/route.ts forwards the
 * browser bearer to the daemon and rejects anonymous protected requests.
 * Errors are folded into ApiError so callers can branch on status.
 */
export async function fetchJSON<T>(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const { timeoutMs, ...rest } = (init ?? {}) as RequestInit & { timeoutMs?: number };
  const headers = new Headers(rest.headers);
  // a caller-provided content type wins over the JSON default
  if (rest.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  // A caller-provided authorization wins; a 401 invalidates the stored session
  // (expired/rotated) so the UI can return to the signed-out state.
  if (!headers.has("Authorization")) {
    const session = loadAuth();
    if (session) headers.set("Authorization", `Bearer ${session.jwt}`);
  }

  let signal = rest.signal ?? undefined;
  if (timeoutMs) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
    if (signal && anyFn) {
      signal = anyFn([signal, timeoutSignal]);
    } else {
      // without AbortSignal.any the two cannot be combined — keep the caller
      // signal and forgo the timeout rather than silently dropping the abort
      signal = signal ?? timeoutSignal;
    }
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...rest, headers, signal });
  } catch (err) {
    // only our own timeout means "backend unreachable" — a caller
    // abort or a network failure propagates unchanged for the caller to handle
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new ApiError(504, "daemon request timed out");
    }
    throw err;
  }
  if (!res.ok) {
    if (res.status === 401) clearAuth();
    let message = res.statusText;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // non-JSON error body (e.g. proxy 404) — keep the status text
    }
    // Qualify with the status so a daemon 404 ("not found") is never shown
    // bare — callers and users can tell it apart from domain errors like
    // "unknown session".
    const qualified = message.startsWith(String(res.status)) ? message : `${res.status} ${message}`;
    throw new ApiError(res.status, qualified.trim());
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError(res.status, `${res.status} invalid JSON response`);
  }
}

/**
 * Short-lived ticket for SSE streams (EventSource cannot send the auth
 * header). Shared by the event and notification hooks so ticket rules
 * change in one place.
 */
export async function fetchStreamTicket(jwt: string): Promise<string> {
  const res = await fetch("/api/auth/stream-ticket", {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`ticket ${res.status}`);
  const body = (await res.json()) as { ticket?: unknown };
  if (typeof body.ticket !== "string" || body.ticket.length === 0) throw new Error("no ticket");
  return body.ticket;
}

export function getTasks(limit = 50, offset = 0, projectId?: string, status?: Session["status"]): Promise<TaskListResponse> {  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (projectId) params.set("projectId", projectId);
  if (status) params.set("status", status);
  return fetchJSON<TaskListResponse>(`/tasks?${params.toString()}`);
}

export interface CreateTaskInput {
  member: string;
  prompt: string;
  projectId?: string;
  tweaks?: Record<string, unknown>;
}

export interface CreateTaskResponse {
  ok: boolean;
  session: Session;
}

export function createTask(input: CreateTaskInput): Promise<CreateTaskResponse> {
  return fetchJSON<CreateTaskResponse>("/tasks", { method: "POST", body: JSON.stringify(input) });
}

export interface CostAgentRow {
  agent: string;
  promptTokens: number;
  completionTokens: number;
  stepCost: number;
  models: string[];
}

export interface CostBucket {
  day: string;
  promptTokens: number;
  completionTokens: number;
  stepCost: number;
  agents: CostAgentRow[];
}

export interface CostRollupResponse {
  ok: boolean;
  breakdown: CostAgentRow[];
  total: { promptTokens: number; completionTokens: number; stepCost: number };
}

export interface CostHistoryResponse {
  ok: boolean;
  since: string;
  until: string;
  buckets: CostBucket[];
}

export function getCost(): Promise<CostRollupResponse> {
  return fetchJSON<CostRollupResponse>("/cost");
}

export function getCostHistory(since?: string, until?: string): Promise<CostHistoryResponse> {
  const params = new URLSearchParams();
  if (since) params.set("since", since);
  if (until) params.set("until", until);
  const qs = params.toString();
  return fetchJSON<CostHistoryResponse>(qs ? `/cost/history?${qs}` : "/cost/history");
}

export function listProjects(): Promise<ProjectListResponse> {
  return fetchJSON<ProjectListResponse>("/projects");
}

export interface CreateProjectInput {
  name: string;
}

export interface CreateProjectResponse {
  ok: boolean;
  project: Project;
}

export function createProject(input: CreateProjectInput): Promise<CreateProjectResponse> {
  return fetchJSON<CreateProjectResponse>("/projects", { method: "POST", body: JSON.stringify(input) });
}

export function deleteProject(projectId: string): Promise<{ ok: boolean }> {
  return fetchJSON<{ ok: boolean }>(`/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
}

export interface ReplyToSessionResponse {
  ok: boolean;
  session: Session;
  resumedSession: Session;
}

export function replyToSession(sessionId: string, content: string): Promise<ReplyToSessionResponse> {
  return fetchJSON<ReplyToSessionResponse>(`/tasks/${encodeURIComponent(sessionId)}/reply`, {
    method: "POST",
    body: JSON.stringify({ content }),
  });
}

export interface ProviderChoice {
  name: string;
  model: string;
  models?: string[];
  configured?: boolean;
}

export function getProviders(): Promise<{ ok: boolean; default: string | null; providers: ProviderChoice[] }> {
  return fetchJSON<{ ok: boolean; default: string | null; providers: ProviderChoice[] }>("/providers");
}

export function getSession(sessionId: string): Promise<{ ok: boolean; session: Session }> {
  return fetchJSON<{ ok: boolean; session: Session }>(`/tasks/${encodeURIComponent(sessionId)}`);
}

export interface ChatMessageResponse {
  ok: boolean;
  session: Session;
}

/** Anytime human↔human chat: appends to interaction[] without moving the lifecycle. */
export function sendChatMessage(
  sessionId: string,
  content: string,
  opts?: { parentId?: string; mentions?: string[]; anchor?: string }
): Promise<ChatMessageResponse> {
  return fetchJSON<ChatMessageResponse>(`/tasks/${encodeURIComponent(sessionId)}/message`, {
    method: "POST",
    body: JSON.stringify({
      content,
      ...(opts?.parentId !== undefined ? { parentId: opts.parentId } : {}),
      ...(opts?.mentions !== undefined ? { mentions: opts.mentions } : {}),
      ...(opts?.anchor !== undefined ? { anchor: opts.anchor } : {}),
    }),
  });
}

export interface FollowupSessionResponse {
  ok: boolean;
  session: Session;
  followupSession: Session;
}

/** Question about a terminal session: spawns a linked follow-up answered by the same member. */
export function askFollowup(sessionId: string, content: string): Promise<FollowupSessionResponse> {
  return fetchJSON<FollowupSessionResponse>(`/tasks/${encodeURIComponent(sessionId)}/followup`, {
    method: "POST",
    body: JSON.stringify({ content }),
  });
}

export interface SteerSessionResponse {
  ok: boolean;
  session: Session;
  interrupted?: true;
}

/** Human steer: rewrites a queued prompt, or aborts a running session first. */
export function steerSession(sessionId: string, content: string): Promise<SteerSessionResponse> {
  return fetchJSON<SteerSessionResponse>(`/tasks/${encodeURIComponent(sessionId)}/steer`, {
    method: "POST",
    body: JSON.stringify({ content }),
  });
}

export interface CancelSessionResponse {
  ok: boolean;
  status: string;
  session: Session;
}

/** Interrupt: best-effort abort of a running session (async-ack, 202). */
export function cancelSession(sessionId: string): Promise<CancelSessionResponse> {
  return fetchJSON<CancelSessionResponse>(`/tasks/${encodeURIComponent(sessionId)}/cancel`, {
    method: "POST",
  });
}

export interface RoomMember {
  id: string;
  name: string;
  joinedAt: string;
}

/**
 * Live roster of the WS room. Poll this — the browser cannot hold a socket
 * because the BFF cannot proxy WS upgrades, so presence reads through the
 * same authenticated BFF forwarding as every other call.
 */
export function getRoomMembers(sessionId: string): Promise<{ ok: boolean; members: RoomMember[] }> {
  return fetchJSON<{ ok: boolean; members: RoomMember[] }>(`/sessions/${encodeURIComponent(sessionId)}/room/members`);
}

/** Tenant-scoped member directory for @mention autocomplete — id/email only, never credential material. */
export function getMembers(): Promise<{ ok: boolean; members: MemberDirectoryEntry[] }> {
  return fetchJSON<{ ok: boolean; members: MemberDirectoryEntry[] }>("/members");
}

/** Agent catalog: canonical built-ins plus tenant-owned custom personas. */
export function getAgents(): Promise<AgentListResponse> {
  return fetchJSON<AgentListResponse>("/agents");
}

export interface AgentInput {
  name: string;
  displayName?: string;
  persona: string;
  baseMember: string;
  provider?: string;
  model?: string;
}

export interface AgentResponse {
  ok: boolean;
  agent: CustomAgent;
}

export function createAgent(input: AgentInput): Promise<AgentResponse> {
  return fetchJSON<AgentResponse>("/agents", { method: "POST", body: JSON.stringify(input) });
}

export function updateAgent(name: string, patch: Partial<Omit<AgentInput, "name">>): Promise<AgentResponse> {
  return fetchJSON<AgentResponse>(`/agents/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}

export function deleteAgent(name: string): Promise<{ ok: boolean }> {
  return fetchJSON<{ ok: boolean }>(`/agents/${encodeURIComponent(name)}`, { method: "DELETE" });
}

const AGENTS_CHANGED_EVENT = "atlaslink:agents-changed";

// The composer picker and the manager both read /agents; a mutation in one
// must refresh the other without a page reload.
export function notifyAgentsChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(AGENTS_CHANGED_EVENT));
}

export function subscribeAgentsChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(AGENTS_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener(AGENTS_CHANGED_EVENT, listener);
  };
}

export interface WorkspaceCommit {
  sha: string;
  at: string;
  message: string;
}

/** Project git workspace: the shared human+agent canvas behind every session. */
export function listWorkspaceFiles(projectId: string): Promise<{ ok: boolean; files: string[] }> {
  return fetchJSON<{ ok: boolean; files: string[] }>(`/projects/${encodeURIComponent(projectId)}/workspace/files`);
}

export function readWorkspaceFile(projectId: string, path: string): Promise<{ ok: boolean; content: string; sha?: string }> {
  const params = new URLSearchParams({ path });
  return fetchJSON<{ ok: boolean; content: string; sha?: string }>(`/projects/${encodeURIComponent(projectId)}/workspace/file?${params.toString()}`);
}

export function logWorkspaceCommits(projectId: string): Promise<{ ok: boolean; commits: WorkspaceCommit[] }> {
  return fetchJSON<{ ok: boolean; commits: WorkspaceCommit[] }>(
    `/projects/${encodeURIComponent(projectId)}/workspace/log?limit=20`
  );
}

export function diffWorkspace(projectId: string, from: string, to: string): Promise<{ ok: boolean; diff: string }> {
  const params = new URLSearchParams({ from, to });
  return fetchJSON<{ ok: boolean; diff: string }>(`/projects/${encodeURIComponent(projectId)}/workspace/diff?${params.toString()}`);
}

export function writeWorkspaceFile(projectId: string, path: string, content: string, message: string, sessionId?: string, baseSha?: string): Promise<{ ok: boolean; sha: string; blobSha?: string | null }> {
  return fetchJSON<{ ok: boolean; sha: string; blobSha?: string | null }>(`/projects/${encodeURIComponent(projectId)}/workspace/file`, { method: "PUT", body: JSON.stringify({ path, content, message, ...(sessionId ? { sessionId } : {}), ...(baseSha !== undefined ? { baseSha } : {}) }) });
}

export function deleteWorkspaceFile(projectId: string, path: string, message: string, sessionId?: string, baseSha?: string): Promise<{ ok: boolean; sha: string }> {
  return fetchJSON<{ ok: boolean; sha: string }>(`/projects/${encodeURIComponent(projectId)}/workspace/file`, { method: "DELETE", body: JSON.stringify({ path, message, ...(sessionId ? { sessionId } : {}), ...(baseSha !== undefined ? { baseSha } : {}) }) });
}

export function commitWorkspace(projectId: string, message: string, sessionId?: string): Promise<{ ok: boolean; sha: string }> {
  return fetchJSON<{ ok: boolean; sha: string }>(`/projects/${encodeURIComponent(projectId)}/workspace/commit`, {
    method: "POST",
    body: JSON.stringify({ message, ...(sessionId ? { sessionId } : {}) }),
  });
}

/** In-app bells for the signed-in user: mentions, thread replies, approval asks. */
export function getNotifications(unreadOnly = false): Promise<NotificationListResponse> {
  const params = new URLSearchParams({ limit: "50", offset: "0" });
  if (unreadOnly) params.set("unreadOnly", "true");
  return fetchJSON<NotificationListResponse>(`/notifications?${params.toString()}`);
}

/** Dismiss one bell — 404 when the id belongs to another user (no oracle). */
export function markNotificationRead(id: string): Promise<{ ok: boolean }> {
  return fetchJSON<{ ok: boolean }>(`/notifications/${encodeURIComponent(id)}/read`, { method: "PUT" });
}
export interface AuthResponse {
  ok: boolean;
  token: string;
  user: { id: string; email: string; display_name?: string };
}

function persistAuth(res: AuthResponse): AuthResponse {
  saveAuth(res.token, res.user.email, res.user.id, res.user.display_name);
  return res;
}

export function registerAccount(email: string, password: string): Promise<AuthResponse> {
  return fetchJSON<AuthResponse>("/auth/register", { method: "POST", body: JSON.stringify({ email, password }) }).then(persistAuth);
}

export function login(email: string, password: string): Promise<AuthResponse> {
  return fetchJSON<AuthResponse>("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }).then(persistAuth);
}

export interface ProfileResponse {
  ok: boolean;
  user: { id: string; email: string; display_name?: string; tenant_id?: string };
}

export function getProfile(): Promise<ProfileResponse> {
  return fetchJSON<ProfileResponse>("/auth/me");
}

export function updateProfile(displayName: string): Promise<ProfileResponse> {
  return fetchJSON<ProfileResponse>("/auth/me", { method: "PATCH", body: JSON.stringify({ displayName }) }).then((response) => {
    const current = loadAuth();
    if (current && current.userId === response.user.id) saveAuth(current.jwt, current.email, current.userId, response.user.display_name);
    return response;
  });
}

export type MemoryKind = "human" | "agent" | "decision" | "session";
export interface ProjectMemory { id: string; content: string; source: string; agent: string; kind: MemoryKind; access: string[]; useCount: number; lastUsedAt?: string; lastSessionId?: string; createdAt: string; updatedAt: string }
export interface McpTool { name: string; enabled: boolean; description?: string; agents?: string[] }
export interface McpServer { id: string; name: string; endpoint: string; secretEnv?: string; agents?: string[]; enabled: boolean; tools: McpTool[]; createdAt: string; updatedAt: string }
export interface McpInvocation { id: string; serverId: string; tool: string; agent: string; sessionId?: string; userId?: string; status: string; durationMs?: number; error?: string; at: string }
export interface ProjectContext { servers: McpServer[]; memories: ProjectMemory[]; invocations: McpInvocation[] }
export const getProjectContext = (projectId: string) => fetchJSON<{ ok: boolean; context: ProjectContext }>(`/projects/${encodeURIComponent(projectId)}/context`);
export const createProjectMemory = (projectId: string, body: Omit<ProjectMemory, "id" | "createdAt" | "updatedAt" | "useCount" | "lastUsedAt" | "lastSessionId">) => fetchJSON<{ ok: boolean; memory: ProjectMemory }>(`/projects/${encodeURIComponent(projectId)}/memories`, { method: "POST", body: JSON.stringify(body) });
export const updateProjectMemory = (projectId: string, memoryId: string, body: Partial<Pick<ProjectMemory, "content" | "source" | "agent" | "kind" | "access">>) => fetchJSON<{ ok: boolean; memory: ProjectMemory }>(`/projects/${encodeURIComponent(projectId)}/memories/${memoryId}`, { method: "PATCH", body: JSON.stringify(body) });
export const deleteProjectMemory = (projectId: string, memoryId: string) => fetchJSON<{ ok: boolean }>(`/projects/${encodeURIComponent(projectId)}/memories/${memoryId}`, { method: "DELETE" });
export const createMcpServer = (projectId: string, body: { name: string; endpoint: string; secretEnv?: string; agents?: string[]; tools?: McpTool[] }) => fetchJSON<{ ok: boolean; server: McpServer }>(`/projects/${encodeURIComponent(projectId)}/mcp-servers`, { method: "POST", body: JSON.stringify(body) });
export const updateMcpServer = (projectId: string, serverId: string, body: { enabled?: boolean; tools?: McpTool[]; agents?: string[]; secretEnv?: string }) => fetchJSON<{ ok: boolean; server: McpServer }>(`/projects/${encodeURIComponent(projectId)}/mcp-servers/${serverId}`, { method: "PATCH", body: JSON.stringify(body) });
