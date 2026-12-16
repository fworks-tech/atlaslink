# ADR-014: Read-Only Agent Tools with Host-Mediated Workspace Writes

**Date:** 2026-11-29
**Status:** Accepted
**Issue:** #421

---

## Context

Atlaslink sessions shared the daemon's global `process.cwd()` with Agenthood.
Project/tenant binding was applied only after execution, when fenced output was
committed into a project workspace. Standard members could therefore read or
overwrite daemon source, credentials, Agenthood state, and other tenants'
workspaces. Agenthood 4.5.0 adds MCP child processes but still has no general
per-call filesystem permission hook or whole-agent sandbox.

The existing `atlaslink:write` fence already provides a host-mediated write
channel with path validation, secret-shape rejection, symlink checks, and a
per-workspace lock. Keeping direct write tools enabled would require OS-level
isolation to be safe against symlink parents, git hooks/filters, skill scripts,
and future tool drift.

## Decision

1. **Per-session root:** project sessions execute with
   `<dataDir>/workspaces/<tenant>/<project>` as `context.project.localPath`.
   Project-less sessions use `<dataDir>/agent-sessions/<tenant>/<sessionId>`.
   The daemon never calls `process.chdir`.
2. **Read-only model tools:** contained sessions expose only `read_file`,
   `explain_code`, and `ask_human`. The host replaces `read_file` with a policy-aware
   implementation that rejects reserved metadata, credential-shaped paths, symlink
   escapes, and Windows short aliases. Write, search, delegation, skill activation,
   skill scripts, MCP, remote catalogs, debug dumps, and Sentry are disabled.
3. **Host-mediated writes:** `atlaslink:write` is the only model-driven file
   persistence path. Project-bound prompts receive host-controlled instructions
   with the exact fence syntax because skill activation is disabled. Reserved
   control paths (`.agenthood`, `.agents`, `.claude`,
   `.githooks`, root `skills`, `.gitignore`, `.gitattributes`, `.gitmodules`)
   are rejected.
4. **Tenant-correct runtime:** each run uses a tenant-scoped backend for aggregate
   reads/writes, custom-agent lookup, cost accounting, and checkpoints.
5. **Checkpoint policy:** new checkpoints are stamped `read-only-v1`, carry no
   activated skills, and are validated against the complete runner schema before
   resume. Legacy/malformed checkpoints degrade to a fresh run with the folded Q&A
   prompt; valid checkpoints resume from history and are consumed once.
   Consumption happens only after required workspace setup succeeds
   (`prepareSessionRoot`/`ensureWorkspace`, #429): hydration loads without
   consuming, the durable row is deleted at the consume point just before the
   run starts, and a terminal drop never deletes an unconsumed resume row —
   so a setup failure leaves the checkpoint replayable by a later follow-up.
   "Required setup" is `prepareSessionRoot`, not the post-run
   `finalizeWorkspace` commit (which stays warn-only). Dispatch/setup
   failures that cannot be mirrored because the store itself is failing are
   journaled durably and reconciled terminally once storage returns (#429).
6. **Audit:** forbidden tool calls and path-guard failures are emitted as
   `tool.denied` in addition to the original runtime event.
7. **Workspace hardening:** `.agenthood` and credential-shaped paths are excluded
   from both baseline and normal staging, regardless of gitignore negation.
   Existing repositories are upgraded without discarding user entries. Host
   initialization recursively rejects symlinked `.git`/`.agenthood` metadata,
   replaces tenant-controlled runtime config with host-safe defaults, removes
   executable git config (hooks/fsmonitor/filters/includes), sanitizes the Git
   environment case-insensitively, and commits with `--no-verify`.
8. **Telemetry compatibility:** the host writes an observability config pointing
   traces at the existing global trace file, so the insights subgraph keeps
   working while project memory/decisions/provenance stay in the workspace.

## Alternatives Considered

| Option | Pros | Cons | Why Rejected |
|--------|------|------|--------------|
| Keep direct write tools and only change cwd | Small diff; agents can code directly | Symlink-parent writes, search escapes, git hooks/filters, skill/MCP processes remain | Not a security boundary |
| OS/container sandbox for every member tool | Strong isolation | New runtime, image, volume and lifecycle requirements | Separate phase; too large for #421 |
| Read-only tools + fenced writes (chosen) | Uses existing audited writer; closes model-driven host escape paths | Capability reduction; same-project sessions still share committed state | Smallest complete containment without OS changes |

## Consequences

- Standard agents can analyze/read and propose fenced writes, but cannot directly
  edit files or run scripts in Atlaslink-hosted sessions.
- Same-project sessions still share the committed workspace; the host writer
  serializes finalization, not every model read.
- Agenthood metrics/trajectories and other internals that still use global cwd are
  trusted host telemetry, not a model-controlled filesystem capability.
- This is application-level containment, not an OS sandbox. Hard links, adversarial
  filesystem races, compromised pre-existing workspaces, and provider-side behavior
  remain follow-up hardening work.
- Project-less execution roots need a cleanup/TTL policy in a later issue. The
  one-shot CLI therefore starts without the caller's repository context; tasks
  that need files must run through a project-bound daemon session.

## Addendum (2026-12-15): host-mediated MCP and project memories

Two clarifications the original decision did not cover:

- **MCP:** child-process MCP servers and agent-run MCP tool exposure stay
  disabled (`mcpServers` remains stripped by the sandbox). What is enabled
  is *host-mediated HTTP* MCP: `POST /projects/:id/mcp-invocations` performs
  the JSON-RPC `tools/call` server-side with server/tool enabled state and
  per-agent allowlists enforced at call time, and writes the audit record
  server-side (ADR-016). No MCP capability reaches the model.
- **Project memories** live in the per-project context store
  (`<dataDir>/project-context/<tenant>/<project>.json`), not in the git
  workspace. At session preparation, memories whose `access` allows the
  member (custom or base) are injected into the prompt as a marked
  reference block — information, not instructions — and their use is
  recorded. Checkpoint-backed resumes rebuild the request from stored
  messages and discard the new prompt suffix, so those runs neither
  receive the block nor count it as used; the block also never reaches
  the tenant-wide event stream (`run.started.task` carries only the
  original task text). This corrects the earlier line "project memory/decisions/
  provenance stay in the workspace": those stay in git history via the
  workspace; memory *context* lives in the store.

## References

- Issue #421
- Issue #429 (checkpoint consumption timing, durable dispatch-failure reconciliation)
- ADR-012 (git-backed workspace and host-mediated writes)
- `src/daemon/sessionSandbox.ts`
- `src/daemon/sessionRunner.ts`
- `src/session/checkpointStore.ts`
- `src/session/dispatchFailureJournal.ts`
- `src/daemon/runTask.ts`
- `src/daemon/sessionWrites.ts`
- `src/workspace/infrastructure/git.ts`
