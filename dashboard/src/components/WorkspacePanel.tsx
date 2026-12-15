"use client";

import { useCallback, useEffect, useState } from "react";
import {
  commitWorkspace,
  deleteWorkspaceFile,
  diffWorkspace,
  listWorkspaceFiles,
  logWorkspaceCommits,
  readWorkspaceFile,
  writeWorkspaceFile,
  type WorkspaceCommit,
} from "@/lib/api";
import { Button, EmptyState, Field, SectionHeader } from "@/components/ui";

// git's well-known empty-tree object — diffing the oldest commit against it
// shows the initial tree without teaching the server new rev syntax.
// Keep in sync with EMPTY_TREE in src/api/workspace.ts.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Project workspace panel (Phase D): the shared git canvas — file browser,
 * inert viewer, commit history with diffs, and human commits attributed via
 * the `user:` trailer (agent runs carry `session:`). Content renders in
 * <pre>, never as HTML.
 */
export function WorkspacePanel({ projectId, sessionId }: { projectId: string; sessionId?: string }) {
  const [files, setFiles] = useState<string[]>([]);
  const [commits, setCommits] = useState<WorkspaceCommit[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const [diffTitle, setDiffTitle] = useState("");
  const [message, setMessage] = useState("");
  const [editPath, setEditPath] = useState("");
  const [editContent, setEditContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Single loader for mount and manual refresh; the cancelled check keeps a
  // slow fetch for a previous project from overwriting the current one.
  const refresh = useCallback(async (isCancelled: () => boolean = () => false) => {
    try {
      const [f, l] = await Promise.all([listWorkspaceFiles(projectId), logWorkspaceCommits(projectId)]);
      if (isCancelled()) return;
      setFiles(f.files);
      setCommits(l.commits);
      setError(null);
    } catch (err) {
      if (isCancelled()) return;
      setError(err instanceof Error ? err.message : "workspace unavailable");
    }
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await refresh(() => cancelled);
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  const openFile = async (path: string): Promise<void> => {
    setSelectedFile(path);
    setDiff(null);
    try {
      const res = await readWorkspaceFile(projectId, path);
      setContent(res.content);
      setEditPath(path);
      setEditContent(res.content);
    } catch (err) {
      setContent(null);
      setError(err instanceof Error ? err.message : "cannot read file");
    }
  };

  const openCommit = async (index: number): Promise<void> => {
    const commit = commits[index];
    if (!commit) return;
    setSelectedFile(null);
    setContent(null);
    const parent = commits[index + 1]?.sha ?? EMPTY_TREE;
    setDiffTitle(`${parent.slice(0, 8)}…${commit.sha.slice(0, 8)} ${commit.message}`);
    try {
      const res = await diffWorkspace(projectId, parent, commit.sha);
      setDiff(res.diff.length > 0 ? res.diff : "(no changes)");
    } catch (err) {
      setDiff(null);
      setError(err instanceof Error ? err.message : "cannot load diff");
    }
  };


  const saveFile = async (): Promise<void> => {
    const path = editPath.trim();
    if (!path || busy) return;
    setBusy(true); setError(null);
    try { await writeWorkspaceFile(projectId, path, editContent, `edit ${path}`, sessionId); await refresh(); setSelectedFile(path); setContent(editContent); }
    catch (err) { setError(err instanceof Error ? err.message : "file save failed"); }
    finally { setBusy(false); }
  };

  const removeFile = async (): Promise<void> => {
    const path = editPath.trim();
    if (!path || busy || !window.confirm(`Remove ${path}?`)) return;
    setBusy(true); setError(null);
    try { await deleteWorkspaceFile(projectId, path, `remove ${path}`, sessionId); setEditPath(""); setEditContent(""); setSelectedFile(null); setContent(null); await refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : "file removal failed"); }
    finally { setBusy(false); }
  };

  const submitCommit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const text = message.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      await commitWorkspace(projectId, text, sessionId);
      setMessage("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "commit failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="workspace-panel">
      <SectionHeader
        eyebrow="shared canvas"
        title="Workspace"
        description="Every run pins its outcome here. Browse the tree, read a diff, commit with attribution."
      />
      {error && (
        <div role="alert" className="mt-2 text-xs text-danger">
          {error}
        </div>
      )}
      <div className="mt-3 grid gap-4 md:grid-cols-[0.9fr_1.1fr]">
        <div className="min-w-0">
          <div className="text-[11px] uppercase tracking-widest text-muted">files</div>
          <ul className="mt-1 max-h-56 overflow-auto rounded-card border border-line bg-raised/60 p-1">
            {files.length === 0 && (
              <li className="px-2 py-6 text-center text-xs text-muted">No files yet. The first run lands here.</li>
            )}
            {files.map((f) => (
              <li key={f}>
                <button
                  type="button"
                  onClick={() => void openFile(f)}
                  aria-label={`Open ${f}`}
                  className={`block w-full truncate rounded px-2 py-1 text-left font-mono text-xs hover:bg-line ${selectedFile === f ? "bg-line text-foreground" : "text-muted"}`}
                >
                  {f}
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-3 text-[11px] uppercase tracking-widest text-muted">history</div>
          <ul className="mt-1 max-h-56 overflow-auto rounded-card border border-line bg-raised/60 p-1">
            {commits.length === 0 && <li className="px-2 py-6 text-center text-xs text-muted">No commits yet.</li>}
            {commits.map((c, i) => (
              <li key={c.sha}>
                <button
                  type="button"
                  onClick={() => void openCommit(i)}
                  aria-label={`Show ${c.message}`}
                  className="block w-full truncate rounded px-2 py-1 text-left text-xs text-muted hover:bg-line hover:text-foreground"
                >
                  <span className="font-mono">{c.sha.slice(0, 8)}</span> {c.message}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="min-w-0">
          {diff === null && content === null ? (
            <EmptyState
              title="Pick a file or a commit"
              body="A file opens read-only. A commit opens the diff against its parent."
            />
          ) : null}
          {diff !== null && (
            <div>
              <div className="text-[11px] uppercase tracking-widest text-muted" title={diffTitle}>diff</div>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-card border border-line bg-raised/60 p-2 font-mono text-[11px] text-foreground">{diff}</pre>
            </div>
          )}
          {content !== null && selectedFile && (
            <div>
              <div className="truncate text-[11px] uppercase tracking-widest text-muted" title={selectedFile}>{selectedFile}</div>
              <textarea aria-label={`Edit ${selectedFile}`} value={editContent} onChange={(e) => setEditContent(e.target.value)} className="mt-1 min-h-48 w-full rounded-card border border-line bg-raised/60 p-2 font-mono text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" />
              <div className="mt-2 flex gap-2">
                <Button type="button" size="sm" variant="primary" busy={busy} onClick={() => void saveFile()}>Save file</Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void removeFile()}>Remove file</Button>
              </div>
              <p className="mt-2 text-[11px] text-muted">Human changes are attributed to your account. Session-linked changes carry the agent run.</p>
            </div>
          )}
          <form onSubmit={submitCommit} className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1">
              <Field
                label={sessionId ? "commit working tree · linked to this session" : "commit working tree"}
                value={message}
                onChange={(e) => setMessage(e.target.value.slice(0, 2000))}
                placeholder="What changed in the working tree…"
              />
            </div>
            <Button type="submit" variant="primary" busy={busy} disabled={!message.trim()}>
              Commit
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
