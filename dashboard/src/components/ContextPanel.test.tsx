import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { ContextPanel } from "./ContextPanel";

const apiMock = vi.hoisted(() => ({
  createMcpServer: vi.fn(),
  createProjectMemory: vi.fn(),
  updateMcpServer: vi.fn(),
  deleteProjectMemory: vi.fn(),
  getProjectContext: vi.fn(),
  updateProjectMemory: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  createMcpServer: apiMock.createMcpServer,
  createProjectMemory: apiMock.createProjectMemory,
  updateMcpServer: apiMock.updateMcpServer,
  deleteProjectMemory: apiMock.deleteProjectMemory,
  getProjectContext: apiMock.getProjectContext,
  updateProjectMemory: apiMock.updateProjectMemory,
}));

type Fixture = {
  servers: Array<{ id: string; name: string; endpoint: string; enabled: boolean; tools: Array<{ name: string; enabled: boolean }>; createdAt: string; updatedAt: string }>;
  memories: Array<{ id: string; content: string; source: string; agent: string; access: string[]; createdAt: string; updatedAt: string }>;
  invocations: Array<{ id: string; serverId: string; tool: string; agent: string; status: string; at: string }>;
};

function fixture(overrides: Partial<Fixture> = {}): Fixture {
  return {
    servers: [
      { id: "srv-1", name: "docs", endpoint: "https://example.com", enabled: true, tools: [{ name: "search", enabled: true }], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
    ],
    memories: [],
    invocations: [],
    ...overrides,
  };
}

const memory = { id: "mem-1", content: "ship on Fridays", source: "human", agent: "human", access: ["all"], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };

beforeEach(() => {
  apiMock.getProjectContext.mockResolvedValue({ ok: true, context: fixture() });
  apiMock.createMcpServer.mockResolvedValue({ ok: true, server: {} });
  apiMock.createProjectMemory.mockResolvedValue({ ok: true, memory });
  apiMock.updateMcpServer.mockResolvedValue({ ok: true, server: {} });
  apiMock.deleteProjectMemory.mockResolvedValue({ ok: true });
  apiMock.updateProjectMemory.mockResolvedValue({ ok: true, memory });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ContextPanel", () => {
  it("shows the initial load error with a retry instead of hanging on loading", async () => {
    apiMock.getProjectContext
      .mockRejectedValueOnce(new Error("daemon down"))
      .mockResolvedValue({ ok: true, context: fixture() });
    render(<ContextPanel projectId="proj-1" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("daemon down");
    expect(screen.queryByText(/Loading project context/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("docs")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces a failed memory save, keeps the draft, and clears the error on retry", async () => {
    apiMock.getProjectContext
      .mockResolvedValueOnce({ ok: true, context: fixture() })
      .mockResolvedValue({ ok: true, context: fixture({ memories: [memory] }) });
    apiMock.createProjectMemory
      .mockRejectedValueOnce(new Error("save failed"))
      .mockResolvedValue({ ok: true, memory });
    render(<ContextPanel projectId="proj-1" />);
    await screen.findByText("docs");
    const draft = screen.getByLabelText(/New memory/);
    fireEvent.change(draft, { target: { value: "ship on Fridays" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("save failed")).toBeDefined();
    expect(draft).toHaveValue("ship on Fridays");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("ship on Fridays")).toBeDefined();
    expect(screen.queryByText("save failed")).toBeNull();
    expect(draft).toHaveValue("");
  });

  it("disables tool toggles while a mutation is in flight", async () => {
    let resolveUpdate!: (value: { ok: boolean; server: Record<string, never> }) => void;
    apiMock.updateMcpServer.mockImplementation(
      () => new Promise<{ ok: boolean; server: Record<string, never> }>((resolve) => { resolveUpdate = resolve; })
    );
    render(<ContextPanel projectId="proj-1" />);
    const tool = await screen.findByRole("button", { name: "search" });
    fireEvent.click(tool);
    await waitFor(() => expect(tool).toBeDisabled());
    fireEvent.click(tool);
    expect(apiMock.updateMcpServer).toHaveBeenCalledTimes(1);
    resolveUpdate({ ok: true, server: {} });
    await waitFor(() => expect(screen.getByRole("button", { name: "search" })).not.toBeDisabled());
  });

  it("names the memory editor and preserves its draft when a save fails", async () => {
    apiMock.getProjectContext.mockResolvedValue({ ok: true, context: fixture({ memories: [memory] }) });
    apiMock.updateProjectMemory.mockRejectedValue(new Error("nope"));
    render(<ContextPanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "Edit memory content" });
    fireEvent.change(editor, { target: { value: "ship on Mondays" } });
    // the editor's Save is the first "Save" in the panel (before the new-memory form)
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[0]);
    expect(await screen.findByText("nope")).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Edit memory content" })).toHaveValue("ship on Mondays");
  });

  it("offers a GET-only retry when a post-mutation refresh fails with context loaded", async () => {
    apiMock.getProjectContext
      .mockResolvedValueOnce({ ok: true, context: fixture() })
      .mockRejectedValueOnce(new Error("refresh failed"))
      .mockResolvedValue({ ok: true, context: fixture({ memories: [{ ...memory, content: "ship on Mondays" }] }) });
    apiMock.createProjectMemory.mockResolvedValue({ ok: true, memory });
    render(<ContextPanel projectId="proj-1" />);
    const input = await screen.findByLabelText("New memory");
    fireEvent.change(input, { target: { value: "ship on Mondays" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("refresh failed")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("ship on Mondays")).toBeDefined();
    // the retry repeated only the GET, not the mutation
    expect(apiMock.createProjectMemory).toHaveBeenCalledTimes(1);
  });

  it("disables draft fields while a mutation is pending", async () => {
    let resolveCreate: ((v: unknown) => void) | undefined;
    apiMock.getProjectContext.mockResolvedValue({ ok: true, context: fixture() });
    apiMock.createProjectMemory.mockImplementation(() => new Promise((r) => { resolveCreate = r; }));
    render(<ContextPanel projectId="proj-1" />);
    const input = await screen.findByLabelText("New memory");
    fireEvent.change(input, { target: { value: "one" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByLabelText("New memory")).toHaveProperty("disabled", true));
    resolveCreate?.({ ok: true, memory });
  });
});
