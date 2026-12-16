import type { BridgeEvent, Session } from "@/lib/types";
import type { RoomMember } from "@/lib/api";

/**
 * Derivation layer for the room view: every panel in the hand-it-to-the-room
 * layout is a pure projection of the session aggregate plus the live event
 * window. Keeping it here (and not in the components) is what makes the
 * "which node is waiting, which step is done" claims testable.
 */

export type RoomTone = "accent" | "gold" | "ok" | "danger" | "muted";

export interface RoomBadge {
  label: string;
  tone: RoomTone;
}

export interface RoomPerson {
  id: string;
  name: string;
  initial: string;
  kind: "human" | "agent";
  /** secondary line under the name, e.g. "root · bearer of sessions" */
  detail?: string;
  /** presence line, e.g. "live" or "steering the run" */
  presence?: string;
  badge?: RoomBadge;
  self?: boolean;
}

export type RunStepKey = "ask" | "delegate" | "steer" | "review" | "result";
export type RunStepState = "done" | "active" | "pending" | "failed";

export interface RunStep {
  n: number;
  key: RunStepKey;
  label: string;
  state: RunStepState;
}

export interface RoomChip {
  label: string;
  value: string;
}

export type ChainKind = "agent" | "tool" | "human" | "result";

export interface ChainNode {
  id: string;
  kind: ChainKind;
  title: string;
  subtitle?: string;
  badge?: RoomBadge;
}

export interface RoomChain {
  nodes: ChainNode[];
  /** one label per edge, `nodes.length - 1` entries */
  links: string[];
}

export interface RoomCounts {
  humans: number;
  agents: number;
  total: number;
  /** "$0.04" when the session reports a cost, otherwise undefined */
  cost?: string;
}

export interface RoomModel {
  status: RoomBadge;
  humans: RoomPerson[];
  agents: RoomPerson[];
  steps: RunStep[];
  chips: RoomChip[];
  chain: RoomChain;
  counts: RoomCounts;
  /** terminal label for the footer, e.g. "session.succeeded" */
  outcome: string;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function initialOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  return trimmed.replace(/^the-/, "").slice(0, 1).toUpperCase();
}

function short(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Events belonging to this session (by correlation id) — the live window is
 * shared across sessions, and every panel below must not leak a neighbour's
 * tools into this room. */
export function sessionEvents(session: Session | null, events: BridgeEvent[]): BridgeEvent[] {
  if (!session) return [];
  return events.filter((e) => e.correlationId === session.correlationId);
}

export function roomStatus(session: Session | null): RoomBadge {
  switch (session?.status) {
    case "queued":
      return { label: "queued", tone: "muted" };
    case "running":
      return { label: "running", tone: "accent" };
    case "awaiting_input":
      return { label: "waiting on you", tone: "gold" };
    case "succeeded":
      return { label: "succeeded", tone: "ok" };
    case "failed":
      return { label: "failed", tone: "danger" };
    case "cancelled":
      return { label: "cancelled", tone: "muted" };
    default:
      return { label: "no session", tone: "muted" };
  }
}

/** Members that actually ran or spoke in the session, in first-seen order. */
function agentNames(session: Session | null, events: BridgeEvent[]): string[] {
  if (!session) return [];
  const seen: string[] = [];
  const push = (name?: string) => {
    if (!name) return;
    if (name === "atlas" || name === "ATLAS") return;
    if (!seen.includes(name)) seen.push(name);
  };
  push(session.task.member);
  for (const t of session.interaction ?? []) push(t.member);
  for (const e of events) {
    push(str(e.member));
    if (e.type === "run.started" || e.type === "run.completed") push(str(e.member));
  }
  return seen;
}

function humanNames(session: Session | null, members: RoomMember[]): RoomMember[] {
  // presence is the roster of humans in the WS room; the self entry is added
  // by the caller because it carries the auth identity, not a member id
  if (!session) return [];
  return members.filter((m) => m.name.trim().length > 0);
}

export function roomParticipants(args: {
  session: Session | null;
  events: BridgeEvent[];
  members: RoomMember[];
  self?: { id: string; name: string } | null;
}): { humans: RoomPerson[]; agents: RoomPerson[] } {
  const { session, events, members, self } = args;
  const humans: RoomPerson[] = [];
  if (self?.name) {
    humans.push({
      id: self.id || "self",
      name: "you",
      initial: initialOf(self.name),
      kind: "human",
      presence: session && !TERMINAL.has(session.status) ? "live" : "here",
      detail: session?.task.prompt ? short(session.task.prompt, 64) : undefined,
      self: true,
    });
  }
  for (const m of humanNames(session, members)) {
    if (self && (m.id === self.id || m.name === self.name)) continue;
    if (humans.some((h) => h.id === m.id || h.name === m.name)) continue;
    humans.push({
      id: m.id,
      name: m.name,
      initial: initialOf(m.name),
      kind: "human",
      presence: "live",
      detail: session && !TERMINAL.has(session.status) ? "steering the run" : undefined,
    });
  }

  const agents: RoomPerson[] = [
    {
      id: "atlas",
      name: "ATLAS",
      initial: "A",
      kind: "agent",
      detail: "root · bearer of sessions",
      badge: atlasBadge(session),
    },
  ];
  for (const name of agentNames(session, events)) {
    const done = memberDone(session, events, name);
    agents.push({
      id: name,
      name,
      initial: initialOf(name),
      kind: "agent",
      detail: agentSubtitle(name),
      badge: done
        ? { label: "done", tone: "ok" }
        : session?.status === "failed"
          ? { label: "failed", tone: "danger" }
          : { label: session?.status === "running" || session?.status === "awaiting_input" ? "working" : "idle", tone: session?.status === "running" || session?.status === "awaiting_input" ? "accent" : "muted" },
    });
  }
  return { humans, agents };
}

function memberDone(session: Session | null, events: BridgeEvent[], name: string): boolean {
  // a successful run's interaction turn may carry no member attribution
  // (the succeeded producer omits it), so recorded run completion counts too
  return (
    (session?.interaction ?? []).some((t) => t.member === name && t.role === "member") ||
    events.some((e) => e.type === "run.completed" && str(e.member) === name)
  );
}

function agentSubtitle(name: string): string | undefined {
  if (name.includes("review")) return "five-axis review";
  if (name.includes("fix")) return "applying the fix";
  if (name.includes("plan")) return "drafting the plan";
  return undefined;
}

/** ATLAS keeps its orchestrator voice even while the room waits on a human —
 * "waiting on you" belongs to the human-review node, not the root agent. */
function atlasBadge(session: Session | null): RoomBadge {
  switch (session?.status) {
    case "running":
      return { label: "orchestrating", tone: "accent" };
    case "awaiting_input":
      return { label: "waiting", tone: "gold" };
    case "succeeded":
      return { label: "done", tone: "ok" };
    case "failed":
      return { label: "failed", tone: "danger" };
    case "cancelled":
      return { label: "cancelled", tone: "muted" };
    default:
      return { label: "idle", tone: "muted" };
  }
}

export function runSteps(session: Session | null, events: BridgeEvent[]): RunStep[] {
  const labels: Array<[RunStepKey, string]> = [
    ["ask", "Ask"],
    ["delegate", "Delegate"],
    ["steer", "Steer"],
    ["review", "Review"],
    ["result", "Result"],
  ];
  const asked = Boolean(session);
  const delegated =
    events.some((e) => e.type === "run.started" || e.type === "tool.called") ||
    (session?.interaction ?? []).some((t) => t.role === "member");
  const awaitingNow = session?.status === "awaiting_input";
  const replied = events.some((e) => e.type === "session.user_reply");
  const steered =
    events.some((e) => e.type === "session.steer") ||
    (session?.interaction ?? []).some((t, i) => t.role === "user" && i > 0);
  const finished = Boolean(session && TERMINAL.has(session.status));
  const failed = session?.status === "failed";
  const succeeded = session?.status === "succeeded";

  // steer is an optional step: once the run moved on to review (or finished
  // successfully) without one, the step is behind us, not the active one.
  // Review is only reached after the human answered — a parked ask keeps
  // it active. A failed or cancelled run reached only what the evidence
  // shows; finishing must not paint unreached steps green.
  const reached: Record<RunStepKey, boolean> = {
    ask: asked,
    delegate: delegated,
    steer: steered || awaitingNow || replied || succeeded,
    review: replied || succeeded,
    result: finished,
  };
  // the active step is the first unreached one; everything before it is done.
  // A terminal session has no active step: a run cancelled before its first
  // delegation never reached Delegate, and marking it active would resurrect work.
  let activeSeen = false;
  return labels.map(([key, label], i) => {
    let state: RunStepState;
    if (failed && key === "result") state = "failed";
    else if (reached[key]) state = "done";
    else if (!activeSeen && !finished) {
      state = "active";
      activeSeen = true;
    } else state = "pending";
    return { n: i + 1, key, label, state };
  });
}

export function roomChips(session: Session | null, events: BridgeEvent[]): RoomChip[] {
  if (!session) return [];
  const chips: RoomChip[] = [];
  chips.push({ label: "context", value: short(session.task.prompt, 42) });

  const tools = new Map<string, number>();
  for (const e of events) {
    if (e.type !== "tool.called") continue;
    const name = str(e.name) ?? "tool";
    tools.set(name, (tools.get(name) ?? 0) + 1);
  }
  const [toolName] = [...tools.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (toolName) {
    const matches = events.filter((e) => e.type === "tool.result" && str(e.name) === toolName).length;
    chips.push({ label: "tool", value: matches > 0 ? `${toolName} · ${matches} match${matches === 1 ? "" : "es"}` : toolName });
  }

  const steer = [...(session.interaction ?? [])]
    .reverse()
    .find((t) => t.role === "user" && t !== (session.interaction ?? [])[0]);
  if (steer) chips.push({ label: "steer", value: short(String(steer.content ?? ""), 44) });

  const output = str(session.output);
  if (output) chips.push({ label: "output", value: short(output, 30) });
  return chips;
}

export function roomChain(session: Session | null, events: BridgeEvent[]): RoomChain {
  const nodes: ChainNode[] = [];
  const links: string[] = [];
  if (!session) return { nodes, links };

  const names = agentNames(session, events);
  const live = session.status === "running" || session.status === "awaiting_input";
  for (const name of names) {
    const hasTurn = memberDone(session, events, name);
    nodes.push({
      id: `agent-${name}`,
      kind: "agent",
      title: name,
      subtitle: agentSubtitle(name),
      badge: hasTurn
        ? { label: "done", tone: "ok" }
        : session.status === "failed"
          ? { label: "failed", tone: "danger" }
          : live
            ? { label: "working", tone: "accent" }
            : { label: "idle", tone: "muted" },
    });
    links.push(nodes.length === 1 ? "delegates" : "resumes");
  }

  const tool = events.find((e) => e.type === "tool.called");
  if (tool) {
    const toolName = str(tool.name) ?? "tool";
    const results = events.filter((e) => e.type === "tool.result" && str(e.name) === toolName).length;
    nodes.push({
      id: "tool",
      kind: "tool",
      title: `tool · ${toolName}`,
      subtitle: results > 0 ? `${results} match${results === 1 ? "" : "es"}` : TERMINAL.has(session.status) ? session.status : "running",
      badge: results > 0
        ? { label: "done", tone: "ok" }
        : session.status === "failed"
          ? { label: "failed", tone: "danger" }
          : session.status === "cancelled"
            ? { label: "cancelled", tone: "muted" }
            : { label: "running", tone: "accent" },
    });
    links.push("calls");
  }

  const awaiting = session.status === "awaiting_input";
  const replied = events.some((e) => e.type === "session.user_reply");
  if (awaiting || replied) {
    nodes.push({
      id: "human-review",
      kind: "human",
      title: "human review",
      subtitle: awaiting ? "waiting on you" : "approved by you",
      badge: awaiting ? { label: "waiting", tone: "gold" } : { label: "approved", tone: "ok" },
    });
    links.push("needs review");
  }

  if (TERMINAL.has(session.status)) {
    nodes.push({
      id: "result",
      kind: "result",
      title: "result",
      subtitle: session.status,
      badge: { label: session.status, tone: session.status === "succeeded" ? "ok" : session.status === "failed" ? "danger" : "muted" },
    });
    links.push("completes");
  }
  return { nodes, links };
}

export function roomCounts(args: {
  humans: RoomPerson[];
  agents: RoomPerson[];
  session: Session | null;
}): RoomCounts {
  const { humans, agents, session } = args;
  const total = humans.length + agents.length;
  const raw = session?.tweaks?.costUsd ?? session?.tweaks?.cost;
  const cost = typeof raw === "number" ? `$${raw.toFixed(2)}` : typeof raw === "string" ? raw : undefined;
  return { humans: humans.length, agents: agents.length, total, cost };
}

export function roomModel(args: {
  session: Session | null;
  events: BridgeEvent[];
  members: RoomMember[];
  self?: { id: string; name: string } | null;
}): RoomModel {
  const events = sessionEvents(args.session, args.events);
  const { humans, agents } = roomParticipants({ ...args, events });
  const counts = roomCounts({ humans, agents, session: args.session });
  return {
    status: roomStatus(args.session),
    humans,
    agents,
    steps: runSteps(args.session, events),
    chips: roomChips(args.session, events),
    chain: roomChain(args.session, events),
    counts,
    outcome: args.session ? `session.${args.session.status}` : "session.none",
  };
}
