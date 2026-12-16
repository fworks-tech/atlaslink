import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { WorkspacePanel } from "./WorkspacePanel";

const apiMock = vi.hoisted(() => ({
  listWorkspaceFiles: vi.fn(),
  readWorkspaceFile: vi.fn(),
  logWorkspaceCommits: vi.fn(),
  diffWorkspace: vi.fn(),
  commitWorkspace: vi.fn(),
  writeWorkspaceFile: vi.fn(),
  deleteWorkspaceFile: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  listWorkspaceFiles: apiMock.listWorkspaceFiles,
  readWorkspaceFile: apiMock.readWorkspaceFile,
  logWorkspaceCommits: apiMock.logWorkspaceCommits,
  diffWorkspace: apiMock.diffWorkspace,
  commitWorkspace: apiMock.commitWorkspace,
  writeWorkspaceFile: apiMock.writeWorkspaceFile,
  deleteWorkspaceFile: apiMock.deleteWorkspaceFile,
}));

afterEach(cleanup);

describe("WorkspacePanel", () => {
  beforeEach(() => {
    apiMock.listWorkspaceFiles.mockResolvedValue({ ok: true, files: [".gitignore", "notes.md"] });
    apiMock.logWorkspaceCommits.mockResolvedValue({
      ok: true,
      commits: [
        { sha: "b".repeat(40), at: "2026-11-14T10:01:00Z", message: "add notes" },
        { sha: "a".repeat(40), at: "2026-11-14T10:00:00Z", message: "chore: initialize workspace" },
      ],
    });
    apiMock.readWorkspaceFile.mockResolvedValue({ ok: true, content: "# hello\n" });
    apiMock.diffWorkspace.mockResolvedValue({ ok: true, diff: "+# hello" });
    apiMock.commitWorkspace.mockResolvedValue({ ok: true, sha: "c".repeat(40) });
    apiMock.writeWorkspaceFile.mockResolvedValue({ ok: true, sha: "d".repeat(40) });
    apiMock.deleteWorkspaceFile.mockResolvedValue({ ok: true, sha: "e".repeat(40) });
  });

  it("lists files and history, opens a file in the attributed editor", async () => {
    render(<WorkspacePanel projectId="proj-1" />);
    expect(await screen.findByRole("button", { name: "Open notes.md" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Show add notes" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Open notes.md" }));
    expect(await screen.findByText("# hello")).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Edit notes.md" })).toHaveValue("# hello\n");
    expect(screen.getByText(/Human changes are attributed/)).toBeDefined();
  });

  it("clears the loading state when a file read fails", async () => {
    apiMock.readWorkspaceFile.mockRejectedValue(new Error("file too large for inline view"));
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    expect(await screen.findByText(/file too large/)).toBeDefined();
    await waitFor(() => expect(screen.queryByText(/Loading file/)).toBeNull());
  });

  it("does not restore a pre-delete read after the removal completes", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    expect(await screen.findByRole("textbox", { name: "Edit notes.md" })).toBeDefined();
    let resolveDelete: ((v: unknown) => void) | undefined;
    apiMock.deleteWorkspaceFile.mockImplementation(() => new Promise((r) => { resolveDelete = r; }));
    fireEvent.click(screen.getByRole("button", { name: "Remove file" }));
    // navigation is blocked while the delete is pending, so no stale read can land
    await waitFor(() => expect(screen.getByRole("button", { name: "Open notes.md" })).toHaveProperty("disabled", true));
    resolveDelete?.({ ok: true, sha: "e".repeat(40) });
    await waitFor(() => expect(apiMock.deleteWorkspaceFile).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit notes.md" })).toBeNull());
  });

  it("blocks file navigation while a save is pending", async () => {
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    expect(await screen.findByRole("textbox", { name: "Edit notes.md" })).toHaveValue("# hello\n");
    let resolveWrite: ((v: unknown) => void) | undefined;
    apiMock.writeWorkspaceFile.mockImplementation(() => new Promise((r) => { resolveWrite = r; }));
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open notes.md" })).toHaveProperty("disabled", true));
    resolveWrite?.({ ok: true, sha: "d".repeat(40), blobSha: "e".repeat(40) });
    await waitFor(() => expect(screen.getByRole("button", { name: "Open notes.md" })).toHaveProperty("disabled", false));
    expect(screen.getByRole("textbox", { name: "Edit notes.md" })).toHaveValue("# hello\n");
  });

  it("forwards the read blob sha and chains the returned blobSha into the next save", async () => {
    apiMock.readWorkspaceFile.mockReset();
    apiMock.writeWorkspaceFile.mockReset();
    apiMock.readWorkspaceFile.mockResolvedValue({ ok: true, content: "# hello\n", sha: "a".repeat(40) });
    apiMock.writeWorkspaceFile
      .mockResolvedValueOnce({ ok: true, sha: "c".repeat(40), blobSha: "d".repeat(40) })
      .mockResolvedValue({ ok: true, sha: "e".repeat(40), blobSha: "f".repeat(40) });
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    const editor = await screen.findByRole("textbox", { name: "Edit notes.md" });
    fireEvent.change(editor, { target: { value: "# v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() =>
      expect(apiMock.writeWorkspaceFile).toHaveBeenCalledWith("proj-1", "notes.md", "# v2", "edit notes.md", undefined, "a".repeat(40))
    );
    fireEvent.change(editor, { target: { value: "# v3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() =>
      expect(apiMock.writeWorkspaceFile).toHaveBeenCalledWith("proj-1", "notes.md", "# v3", "edit notes.md", undefined, "d".repeat(40))
    );
  });

  it("keeps the original base after a 409 until the user explicitly reloads", async () => {
    apiMock.readWorkspaceFile.mockReset();
    apiMock.writeWorkspaceFile.mockReset();
    apiMock.readWorkspaceFile
      .mockResolvedValueOnce({ ok: true, content: "# hello\n", sha: "a".repeat(40) })
      .mockResolvedValue({ ok: true, content: "# someone else\n", sha: "b".repeat(40) });
    apiMock.writeWorkspaceFile.mockRejectedValue(new Error("file changed since it was read; reload before saving"));
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    const editor = await screen.findByRole("textbox", { name: "Edit notes.md" });
    fireEvent.change(editor, { target: { value: "# mine" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    expect(await screen.findByText(/changed since it was read/)).toBeDefined();
    expect(editor).toHaveValue("# mine");
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() => expect(apiMock.writeWorkspaceFile).toHaveBeenCalledTimes(2));
    expect(apiMock.writeWorkspaceFile).toHaveBeenNthCalledWith(2, "proj-1", "notes.md", "# mine", "edit notes.md", undefined, "a".repeat(40));
    fireEvent.click(screen.getByRole("button", { name: /Reload latest/ }));
    expect(await screen.findByRole("textbox", { name: "Edit notes.md" })).toHaveValue("# someone else\n");
  });

  it("clears a file conflict when navigating to another file", async () => {
    apiMock.readWorkspaceFile.mockReset();
    apiMock.writeWorkspaceFile.mockReset();
    apiMock.readWorkspaceFile
      .mockResolvedValueOnce({ ok: true, content: "# hello\n", sha: "a".repeat(40) })
      .mockResolvedValue({ ok: true, content: "# other\n", sha: "b".repeat(40) });
    apiMock.writeWorkspaceFile.mockRejectedValue(new Error("file changed since it was read; reload before saving"));
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Edit notes.md" }), { target: { value: "# mine" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    expect(await screen.findByText(/changed since it was read/)).toBeDefined();
    expect(screen.getByRole("button", { name: /Reload latest/ })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Open .gitignore" }));
    expect(await screen.findByRole("textbox", { name: "Edit .gitignore" })).toHaveValue("# other\n");
    expect(screen.queryByRole("button", { name: /Reload latest/ })).toBeNull();
    expect(screen.queryByText(/changed since it was read/)).toBeNull();
  });

  it("preserves edits typed while a save is pending and advances only the base sha", async () => {
    apiMock.readWorkspaceFile.mockReset();
    apiMock.writeWorkspaceFile.mockReset();
    apiMock.readWorkspaceFile.mockResolvedValue({ ok: true, content: "# hello\n", sha: "a".repeat(40) });
    let resolveWrite: ((v: unknown) => void) | undefined;
    apiMock.writeWorkspaceFile.mockImplementation(() => new Promise((r) => { resolveWrite = r; }));
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    const editor = await screen.findByRole("textbox", { name: "Edit notes.md" });
    fireEvent.change(editor, { target: { value: "# v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    fireEvent.change(editor, { target: { value: "# v3 draft" } });
    resolveWrite?.({ ok: true, sha: "c".repeat(40), blobSha: "d".repeat(40) });
    await waitFor(() => expect(screen.getByRole("button", { name: "Open notes.md" })).toHaveProperty("disabled", false));
    expect(editor).toHaveValue("# v3 draft");
    apiMock.writeWorkspaceFile.mockResolvedValue({ ok: true, sha: "e".repeat(40), blobSha: "f".repeat(40) });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() =>
      expect(apiMock.writeWorkspaceFile).toHaveBeenCalledWith("proj-1", "notes.md", "# v3 draft", "edit notes.md", undefined, "d".repeat(40))
    );
  });

  it("saves an edited file with attribution", async () => {
    render(<WorkspacePanel projectId="proj-1" sessionId="ses-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open notes.md" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Edit notes.md" }), { target: { value: "# changed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() => expect(apiMock.writeWorkspaceFile).toHaveBeenCalledWith("proj-1", "notes.md", "# changed", "edit notes.md", "ses-1", undefined));
  });

  it("opens a commit diff against its parent", async () => {
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Show add notes" }));
    await waitFor(() =>
      expect(apiMock.diffWorkspace).toHaveBeenCalledWith("proj-1", "a".repeat(40), "b".repeat(40))
    );
    expect(await screen.findByText("+# hello")).toBeDefined();
  });

  it("keeps the later file when an earlier read resolves last", async () => {
    apiMock.listWorkspaceFiles.mockResolvedValue({ ok: true, files: ["a.txt", "b.txt"] });
    let resolveA!: (value: { ok: boolean; content: string }) => void;
    const pendingA = new Promise<{ ok: boolean; content: string }>((resolve) => {
      resolveA = resolve;
    });
    apiMock.readWorkspaceFile.mockImplementation((_projectId: string, path: string) =>
      path === "a.txt" ? pendingA : Promise.resolve({ ok: true, content: "B content" })
    );
    render(<WorkspacePanel projectId="proj-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Open a.txt" }));
    expect(screen.queryByRole("button", { name: "Save file" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open b.txt" }));
    expect(await screen.findByRole("textbox", { name: "Edit b.txt" })).toHaveValue("B content");
    resolveA({ ok: true, content: "A content" });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Edit b.txt" })).toHaveValue("B content"));
    expect(screen.queryByRole("textbox", { name: "Edit a.txt" })).toBeNull();
  });

  it("saves to the exact repository path, leading space included", async () => {
    apiMock.listWorkspaceFiles.mockResolvedValue({ ok: true, files: [" notes.md"] });
    render(<WorkspacePanel projectId="proj-1" />);
    // accessible names collapse the leading space; the regexes match that form
    fireEvent.click(await screen.findByRole("button", { name: /Open notes\.md/ }));
    fireEvent.change(await screen.findByRole("textbox", { name: /Edit notes\.md/ }), { target: { value: "# spaced" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() =>
      expect(apiMock.writeWorkspaceFile).toHaveBeenCalledWith("proj-1", " notes.md", "# spaced", "edit  notes.md", undefined, undefined)
    );
  });

  it("commits with the session link and refreshes", async () => {
    render(<WorkspacePanel projectId="proj-1" sessionId="ses-1" />);
    fireEvent.change(screen.getByLabelText(/commit working tree/i), { target: { value: "human touch" } });
    fireEvent.click(screen.getByRole("button", { name: "Commit" }));
    await waitFor(() => expect(apiMock.commitWorkspace).toHaveBeenCalledWith("proj-1", "human touch", "ses-1"));
    await waitFor(() => expect(apiMock.listWorkspaceFiles).toHaveBeenCalledTimes(2));
  });
});
