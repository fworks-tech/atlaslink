"use client";
import { useEffect, useState } from "react";
import { Button, EmptyState, Field, SectionHeader } from "@/components/ui";
import { createMcpServer, createProjectMemory, updateMcpServer, deleteProjectMemory, getProjectContext, updateProjectMemory, type ProjectContext } from "@/lib/api";

export function ContextPanel({ projectId }: { projectId: string }) {
  const [context, setContext] = useState<ProjectContext | null>(null); const [memoryAccess, setMemoryAccess] = useState("all"); const [serverName, setServerName] = useState(""); const [serverEndpoint, setServerEndpoint] = useState(""); const [draft, setDraft] = useState(""); const [editingId, setEditingId] = useState<string | null>(null); const [editingDraft, setEditingDraft] = useState(""); const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null);
  const refresh = async () => { try { setContext((await getProjectContext(projectId)).context); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Could not load context"); } };
  useEffect(() => {
    let cancelled = false;
    getProjectContext(projectId).then(({ context: loaded }) => { if (!cancelled) { setContext(loaded); setError(null); } }).catch((e: unknown) => { if (!cancelled) setError(e instanceof Error ? e.message : "Could not load context"); });
    return () => { cancelled = true; };
  }, [projectId]);
  const run = async (op: () => Promise<void>, after?: () => void) => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await op(); after?.(); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not update project context"); }
    finally { setBusy(false); }
  };
  async function toggleServer(server: ProjectContext["servers"][number]) { await run(async () => { await updateMcpServer(projectId, server.id, { enabled: !server.enabled }); }); }
  async function toggleTool(server: ProjectContext["servers"][number], toolName: string) { await run(async () => { await updateMcpServer(projectId, server.id, { tools: server.tools.map(tool => tool.name === toolName ? { ...tool, enabled: !tool.enabled } : tool) }); }); }
  async function addServer() { if (!serverName.trim() || !serverEndpoint.trim()) return; await run(async () => { await createMcpServer(projectId, { name: serverName.trim(), endpoint: serverEndpoint.trim(), tools: [] }); }, () => { setServerName(""); setServerEndpoint(""); }); }
  async function addMemory() { if (!draft.trim()) return; await run(async () => { await createProjectMemory(projectId, { content: draft.trim(), source: "human", agent: "human", access: memoryAccess.split(",").map(value => value.trim()).filter(Boolean) }); }, () => setDraft("")); }
  async function removeMemory(id: string) { await run(async () => { await deleteProjectMemory(projectId, id); }); }
  async function saveMemory(id: string) { const submitted = editingDraft; await run(async () => { await updateProjectMemory(projectId, id, { content: submitted }); }, () => { setEditingId((cur) => (cur === id ? null : cur)); }); }
  if (!context) return error ? (
    <div className="space-y-3" data-testid="context-panel">
      <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 p-3 text-xs text-danger">{error}</p>
      <Button variant="secondary" size="sm" onClick={() => void refresh()}>Retry</Button>
    </div>
  ) : <p className="text-sm text-muted" role="status">Loading project context…</p>;
  return <div className="space-y-6" data-testid="context-panel">
    {error ? <div className="flex items-center gap-2"><p role="alert" className="rounded-md border border-danger/30 bg-danger/10 p-3 text-xs text-danger">{error}</p><Button variant="secondary" size="sm" onClick={() => void refresh()}>Retry</Button></div> : null}
    <section><SectionHeader title="MCP connections" description="Servers, enabled tools and recent invocations available to this project." />
      {context.servers.length === 0 ? <EmptyState title="No MCP servers connected" body="Add a server when this project needs an external tool. Credentials stay outside the project context." /> : <div className="space-y-2">{context.servers.map(server => <div key={server.id} className="rounded-md border border-line p-3"><div className="flex items-center justify-between"><strong className="text-sm">{server.name}</strong><Button size="sm" variant="ghost" onClick={() => void toggleServer(server)} disabled={busy}>{server.enabled ? "Disable" : "Enable"}</Button></div><p className="mt-1 truncate font-mono text-xs text-muted">{server.endpoint}</p><div className="mt-2 flex flex-wrap gap-1">{server.tools.map(tool => <button key={tool.name} type="button" disabled={busy} onClick={() => void toggleTool(server, tool.name)} className={`rounded-full px-2 py-0.5 text-[11px] disabled:opacity-50 ${tool.enabled ? "bg-accent/15 text-accent" : "bg-raised text-muted"}`}>{tool.name}</button>)}</div></div>)}</div>}
      <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_1.5fr_auto]"><Field label="Server name" value={serverName} disabled={busy} onChange={e => setServerName(e.target.value)} placeholder="Docs MCP" /><Field label="Endpoint" value={serverEndpoint} disabled={busy} onChange={e => setServerEndpoint(e.target.value)} placeholder="https://…" /><Button variant="secondary" onClick={() => void addServer()} disabled={busy || !serverName.trim() || !serverEndpoint.trim()}>Connect</Button></div>
    </section>
    <section><SectionHeader title="Project memory" description="Persistent context with source, responsible agent and access scope." />
      <div className="space-y-2">{context.memories.length === 0 ? <EmptyState title="No project memories yet" body="Save a decision or convention here so agents can use it in future sessions." /> : context.memories.map(memory => <div key={memory.id} className="rounded-md border border-line p-3"><div className="flex items-start justify-between gap-3">{editingId === memory.id ? <textarea aria-label="Edit memory content" className="min-h-20 flex-1 rounded-md border border-line bg-raised/40 p-2 text-sm text-foreground" value={editingDraft} onChange={e => setEditingDraft(e.target.value)} /> : <p className="whitespace-pre-wrap text-sm text-foreground">{memory.content}</p>}<div className="flex shrink-0 gap-1">{editingId === memory.id ? <Button size="sm" variant="secondary" onClick={() => void saveMemory(memory.id)} disabled={busy}>Save</Button> : <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditingId(memory.id); setEditingDraft(memory.content); }}>Edit</Button>}<Button size="sm" variant="ghost" onClick={() => void removeMemory(memory.id)} disabled={busy}>Remove</Button></div></div><p className="mt-2 text-[11px] text-muted">Source: {memory.source} · Agent: {memory.agent} · Access: {memory.access.join(", ")}</p></div>)}</div>
      <div className="mt-3 grid items-end gap-2 sm:grid-cols-[1fr_180px_auto]"><Field label="New memory" value={draft} disabled={busy} onChange={e => setDraft(e.target.value)} placeholder="A decision agents should remember" /><Field label="Agent access" value={memoryAccess} disabled={busy} onChange={e => setMemoryAccess(e.target.value)} placeholder="all, architect" /><Button variant="secondary" onClick={() => void addMemory()} disabled={busy || !draft.trim()}>Save</Button></div>
    </section>
    <section><SectionHeader title="MCP audit" description="The last tool invocations are retained for review." />{context.invocations.length === 0 ? <p className="text-sm text-muted">No invocations recorded.</p> : <ul className="space-y-1 text-xs text-muted">{context.invocations.slice(0, 10).map(item => <li key={item.id} className="flex justify-between gap-3"><span>{item.agent} · {item.tool}</span><span>{item.status}</span></li>)}</ul>}</section>
  </div>;
}
