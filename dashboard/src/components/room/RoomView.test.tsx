import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Session } from "@/lib/types";
import { RoomView } from "./RoomView";

afterEach(cleanup);

function running(): Session {
  return {
    sessionId: "ses-1",
    correlationId: "cor-1",
    status: "running",
    version: 1,
    task: { member: "atlas", prompt: "Review my PR for security holes" },
    interaction: [
      { role: "user", at: "2026-12-13T07:00:00Z", content: "Review my PR for security holes" },
      { role: "atlas", at: "2026-12-13T07:00:01Z", content: "On it. Handing the review to the-reviewer." },
      { role: "member", member: "the-reviewer", at: "2026-12-13T07:00:02Z", content: "Starting a five-axis review of the diff." },
    ],
  };
}

function awaiting(): Session {
  return {
    ...running(),
    status: "awaiting_input",
    nextStep: { awaiting_input: true, prompt: "Apply the suggested fix?" },
    question: { question: "Apply the suggested fix?" },
  };
}

const events = [
  { eventId: 1, type: "run.started", correlationId: "cor-1", member: "the-reviewer" },
  { eventId: 2, type: "tool.called", correlationId: "cor-1", name: "grep" },
  { eventId: 3, type: "tool.result", correlationId: "cor-1", name: "grep" },
];

describe("RoomView", () => {
  it("shows the room headcount, the thread and the delegated chain", () => {
    render(
      <RoomView
        session={running()}
        events={events}
        members={[{ id: "u2", name: "sam", joinedAt: "2026-12-13T07:00:00Z" }]}
        self={{ id: "u1", name: "fabio@example.com" }}
      />,
    );
    expect(screen.getByText("2 humans · 2 agents in the room")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "the-room" })).toBeInTheDocument();
    expect(screen.getByText("On it. Handing the review to the-reviewer.")).toBeInTheDocument();
    expect(screen.getAllByText("the-reviewer").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("tool · grep")).toBeInTheDocument();
    expect(screen.getByText("atlas://the-room")).toBeInTheDocument();
  });

  it("renders the approval card and hands the decision to the reply path", () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    render(<RoomView session={awaiting()} events={events} members={[]} onApprove={onApprove} onReject={onReject} />);
    expect(screen.getByTestId("room-approval")).toBeInTheDocument();
    expect(screen.getByText("Apply the suggested fix?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "approve" }));
    fireEvent.click(screen.getByRole("button", { name: "reject" }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it("shows the live composer and forwards what the human types", () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    render(
      <RoomView
        session={running()}
        events={events}
        members={[]}
        composer={{ mode: "chat", value: "hi", onChange, onSubmit }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Message the room"), { target: { value: "also check the token refresh" } });
    expect(onChange).toHaveBeenCalledWith("also check the token refresh");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("renders the reply composer with the phone-safe form", () => {
    render(
      <RoomView
        session={awaiting()}
        events={events}
        members={[]}
        composer={{ mode: "reply", value: "go ahead", onChange: vi.fn(), onSubmit: vi.fn() }}
      />,
    );
    const form = screen.getByLabelText("Reply to Atlas").closest("form");
    expect(form?.className).toMatch(/flex-col/);
    expect(screen.getByRole("button", { name: "Send" }).className).toMatch(/min-h-\[44px\]/);
  });

  it("surfaces who is typing", () => {
    render(<RoomView session={running()} events={events} members={[]} typing={["sam"]} />);
    expect(screen.getByText("sam is typing…")).toBeInTheDocument();
  });

  it("keeps a send failure visible instead of pretending it landed", () => {
    render(
      <RoomView
        session={running()}
        events={events}
        members={[]}
        composer={{ mode: "chat", value: "hello", onChange: vi.fn(), onSubmit: vi.fn(), error: "network down" }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("network down");
  });
});
