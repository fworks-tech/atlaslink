import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { ProjectSheet } from "./ProjectSheet";
import type { Project, Session } from "@/lib/types";

vi.mock("@/components/WorkspacePanel", () => ({
  WorkspacePanel: ({ projectId }: { projectId: string }) => (
    <div data-testid="workspace-panel" data-project={projectId} />
  ),
}));

const project: Project = { id: "p-1", name: "inbox" } as Project;

function session(id: string, prompt: string, status: Session["status"] = "running"): Session {
  return {
    sessionId: id,
    correlationId: `cor-${id}`,
    status,
    version: 1,
    task: { member: "the-mediator", prompt },
  } as Session;
}

beforeEach(() => cleanup());

describe("ProjectSheet", () => {
  it("renders nothing without a project", () => {
    const { container } = render(
      <ProjectSheet project={null} sessions={[]} onClose={vi.fn()} onAskAtlas={vi.fn()} onSelectSession={vi.fn()} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("lists the project's sessions and opens one on click", () => {
    const onSelectSession = vi.fn();
    render(
      <ProjectSheet
        project={project}
        sessions={[session("ses-1", "review PR"), session("ses-2", "plan the split")]}
        onClose={vi.fn()}
        onAskAtlas={vi.fn()}
        onSelectSession={onSelectSession}
      />,
    );
    expect(screen.getByRole("heading", { name: "inbox" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /plan the split/ }));
    expect(onSelectSession).toHaveBeenCalledWith("ses-2");
  });

  it("asks Atlas from inside the project through the primary action", () => {
    const onAskAtlas = vi.fn();
    render(
      <ProjectSheet
        project={project}
        sessions={[]}
        onClose={vi.fn()}
        onAskAtlas={onAskAtlas}
        onSelectSession={vi.fn()}
      />,
    );
    expect(screen.getByText("No sessions in this project yet")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Ask Atlas here" }));
    expect(onAskAtlas).toHaveBeenCalledWith("p-1");
  });

  it("swaps the sessions list for the shared workspace", () => {
    render(
      <ProjectSheet
        project={project}
        sessions={[session("ses-1", "review PR")]}
        onClose={vi.fn()}
        onAskAtlas={vi.fn()}
        onSelectSession={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("workspace-panel")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "workspace" }));
    expect(screen.getByTestId("workspace-panel").getAttribute("data-project")).toBe("p-1");
  });

  it("keeps visited panels mounted so tab switches preserve their state", () => {
    render(
      <ProjectSheet
        project={project}
        sessions={[session("ses-1", "review PR")]}
        onClose={vi.fn()}
        onAskAtlas={vi.fn()}
        onSelectSession={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "workspace" }));
    const panel = screen.getByTestId("workspace-panel");
    fireEvent.click(screen.getByRole("tab", { name: "sessions" }));
    expect(screen.getByTestId("workspace-panel")).toBe(panel);
    expect(panel.closest("[hidden]")).not.toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "workspace" }));
    expect(screen.getByTestId("workspace-panel")).toBe(panel);
  });
});
