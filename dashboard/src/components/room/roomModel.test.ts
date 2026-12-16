import { describe, expect, it } from "vitest";
import type { BridgeEvent, Session } from "@/lib/types";
import type { RoomMember } from "@/lib/api";
import { roomChain, roomChips, roomModel, roomParticipants, roomStatus, runSteps, sessionEvents } from "./roomModel";

function session(over: Partial<Session> = {}): Session {
  return {
    sessionId: "ses-1",
    correlationId: "cor-1",
    status: "running",
    version: 1,
    task: { member: "atlas", prompt: "Review my PR for security holes" },
    interaction: [],
    ...over,
  };
}

const members: RoomMember[] = [{ id: "u2", name: "sam", joinedAt: "2026-12-13T07:00:00Z" }];

function ev(type: string, over: Partial<BridgeEvent> = {}): BridgeEvent {
  return { eventId: 1, type, correlationId: "cor-1", ...over };
}

describe("roomStatus", () => {
  it("maps every lifecycle status to a badge", () => {
    expect(roomStatus(session({ status: "running" }))).toEqual({ label: "running", tone: "accent" });
    expect(roomStatus(session({ status: "awaiting_input" }))).toEqual({ label: "waiting on you", tone: "gold" });
    expect(roomStatus(session({ status: "succeeded" }))).toEqual({ label: "succeeded", tone: "ok" });
    expect(roomStatus(session({ status: "failed" }))).toEqual({ label: "failed", tone: "danger" });
    expect(roomStatus(null)).toEqual({ label: "no session", tone: "muted" });
  });
});

describe("sessionEvents", () => {
  it("drops events from other sessions", () => {
    const events = [ev("tool.called"), ev("tool.called", { correlationId: "other" })];
    expect(sessionEvents(session(), events)).toHaveLength(1);
  });
});

describe("participants", () => {
  it("puts you first, then presence humans, then ATLAS and the members that ran", () => {
    const m = roomModel({
      session: session({ interaction: [{ role: "member", member: "the-reviewer", at: "2026-12-13T07:00:01Z", content: "ok" }] }),
      events: [ev("run.started", { member: "the-reviewer" })],
      members,
      self: { id: "u1", name: "fabio@example.com" },
    });
    expect(m.humans.map((h) => h.name)).toEqual(["you", "sam"]);
    expect(m.agents.map((a) => a.name)).toEqual(["ATLAS", "the-reviewer"]);
    expect(m.counts).toMatchObject({ humans: 2, agents: 2, total: 4 });
  });

  it("never lists ATLAS twice when the task member is atlas", () => {
    const m = roomModel({ session: session(), events: [], members: [] });
    expect(m.agents.map((a) => a.name)).toEqual(["ATLAS"]);
  });
});

describe("runSteps", () => {
  it("walks ask -> delegate -> steer -> review -> result", () => {
    const steps = runSteps(session(), [ev("run.started", { member: "the-reviewer" })]);
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "active", "pending", "pending"]);
    expect(steps.map((s) => s.n)).toEqual([1, 2, 3, 4, 5]);
  });

  it("marks review active while the room waits on a human", () => {
    const steps = runSteps(
      session({
        status: "awaiting_input",
        interaction: [
          { role: "user", at: "2026-12-13T07:00:00Z", content: "Review my PR" },
          { role: "member", member: "the-reviewer", at: "2026-12-13T07:00:01Z", content: "found 3" },
        ],
      }),
      [ev("run.started", { member: "the-reviewer" }), ev("session.awaiting_input", { question: "Apply the fix?" })],
    );
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "done", "active", "pending"]);
  });

  it("does not mark Delegate active on a session cancelled before its first run", () => {
    const steps = runSteps(session({ status: "cancelled" }), []);
    expect(steps.map((s) => s.state)).toEqual(["done", "pending", "pending", "pending", "done"]);
  });

  it("closes result on a terminal session", () => {
    const steps = runSteps(session({ status: "succeeded" }), [ev("run.started", { member: "the-reviewer" })]);
    expect(steps.at(-1)?.state).toBe("done");
  });
});

describe("roomChips", () => {
  it("summarises the ask, the tool and its matches", () => {
    const chips = roomChips(session(), [
      ev("tool.called", { name: "grep" }),
      ev("tool.result", { name: "grep" }),
      ev("tool.result", { name: "grep" }),
    ]);
    expect(chips[0]).toEqual({ label: "context", value: "Review my PR for security holes" });
    expect(chips[1]).toEqual({ label: "tool", value: "grep · 2 matches" });
  });

  it("surfaces the last human steer", () => {
    const chips = roomChips(
      session({
        interaction: [
          { role: "user", at: "2026-12-13T07:00:00Z", content: "Review my PR for security holes" },
          { role: "user", at: "2026-12-13T07:00:05Z", content: "Also check the token refresh path" },
        ],
      }),
      [],
    );
    expect(chips.find((c) => c.label === "steer")?.value).toBe("Also check the token refresh path");
  });
});

describe("roomChain", () => {
  it("delegates, calls a tool, then waits on the human", () => {
    const chain = roomChain(
      session({ status: "awaiting_input" }),
      [ev("run.started", { member: "the-reviewer" }), ev("tool.called", { name: "grep" }), ev("tool.result", { name: "grep" })],
    );
    expect(chain.nodes.map((n) => n.kind)).toEqual(["agent", "tool", "human"]);
    expect(chain.links).toEqual(["delegates", "calls", "needs review"]);
    expect(chain.nodes.at(-1)?.badge).toEqual({ label: "waiting", tone: "gold" });
  });

  it("shows no working agent beside the result on a terminal session", () => {
    const chain = roomChain(
      session({
        status: "succeeded",
        interaction: [{ role: "member", member: "the-builder", at: "2026-12-13T07:00:01Z", content: "done" }],
      }),
      [ev("run.started", { member: "the-builder" })],
    );
    const agent = chain.nodes.find((n) => n.kind === "agent");
    expect(agent?.badge).toEqual({ label: "done", tone: "ok" });
  });

  it("shows done from a recorded run completion even without an attributed turn", () => {
    const chain = roomChain(
      session({
        status: "succeeded",
        task: { member: "the-builder", prompt: "build it" },
        interaction: [{ role: "member", at: "2026-12-13T07:00:01Z", content: "done" }],
      }),
      [ev("run.completed", { member: "the-builder" })],
    );
    expect(chain.nodes.find((n) => n.kind === "agent")?.badge).toEqual({ label: "done", tone: "ok" });
    const { agents } = roomParticipants({
      session: session({
        status: "succeeded",
        task: { member: "the-builder", prompt: "build it" },
        interaction: [{ role: "member", at: "2026-12-13T07:00:01Z", content: "done" }],
      }),
      events: [ev("run.completed", { member: "the-builder" })],
      members: [],
    });
    expect(agents.find((a) => a.name === "the-builder")?.badge).toEqual({ label: "done", tone: "ok" });
  });

  it("shows a queued member with no turn yet as idle, not done", () => {
    const chain = roomChain(
      session({ status: "queued", task: { member: "the-builder", prompt: "build it" }, interaction: [] }),
      [],
    );
    const agent = chain.nodes.find((n) => n.kind === "agent");
    expect(agent?.badge).toEqual({ label: "idle", tone: "muted" });
  });

  it("does not paint a failed run green: result step and badges read failed", () => {
    const failedSession = session({
      status: "failed",
      task: { member: "the-builder", prompt: "build it" },
      interaction: [{ role: "member", member: "the-builder", at: "2026-12-13T07:00:01Z", content: "partial" }],
    });
    const steps = runSteps(failedSession, [ev("run.started", { member: "the-builder" })]);
    expect(steps.find((s) => s.key === "result")?.state).toBe("failed");
    expect(steps.find((s) => s.key === "review")?.state).not.toBe("done");
    const chain = roomChain(failedSession, [ev("tool.called", { name: "grep" })]);
    // the member produced its turn before the failure: done stands, tool reads failed
    expect(chain.nodes.find((n) => n.kind === "agent")?.badge).toEqual({ label: "done", tone: "ok" });
    expect(chain.nodes.find((n) => n.kind === "tool")?.badge).toEqual({ label: "failed", tone: "danger" });
    expect(chain.nodes.find((n) => n.kind === "tool")?.subtitle).toBe("failed");
    expect(steps.map((s) => s.state)).toEqual(["done", "done", "pending", "pending", "failed"]);
  });

  it("does not paint a cancelled run green either", () => {
    const steps = runSteps(session({ status: "cancelled" }), []);
    expect(steps.find((s) => s.key === "steer")?.state).not.toBe("done");
    expect(steps.find((s) => s.key === "review")?.state).not.toBe("done");
    expect(steps.find((s) => s.key === "result")?.state).toBe("done");
  });

  it("ends on a result node once the session is terminal", () => {
    const chain = roomChain(session({ status: "succeeded" }), [ev("run.started", { member: "the-fixer" })]);
    expect(chain.nodes.at(-1)).toMatchObject({ kind: "result", title: "result" });
    expect(chain.links.at(-1)).toBe("completes");
  });
});
