# ADR-016: MCP Invocation Is Server-Side; Secrets Referenced by Env-Var Name

**Date:** 2026-12-15
**Status:** Accepted

## Context

Project MCP servers are registered per project. Two decisions needed a home:
who executes a tool call and who owns the audit record, and how (or whether)
a server credential reaches the daemon's outbound call.

## Decision

1. **Server-side invocation, server-owned audit.** `POST
   /projects/:id/mcp-invocations` verifies the server/tool exist and are
   enabled and that the acting agent is allowlisted, performs the
   streamable-HTTP JSON-RPC round trip itself (initialize →
   notifications/initialized → tools/call, one overall deadline), and
   writes the audit entry (session-derived agent, authenticated user,
   duration, status ok/error/denied, sanitized error). Callers cannot
   forge status, user, agent (when a session is referenced), duration, or
   outcome. Tool *results* return to the caller but are never stored.
2. **Secrets by env-var name only.** A server record may carry `secretEnv`:
   the *name* of a daemon environment variable, resolved server-side at
   call time into a `Bearer` header and redacted from audit errors. Only
   names the operator allowlisted (`ATLASLINK_MCP_SECRET_ENVS`) or
   namespaced `ATLASLINK_MCP_SECRET_*` are accepted, so a project editor
   cannot aim an arbitrary host secret (JWT secret, provider keys) at a
   tenant-chosen endpoint. A configured-but-unset variable denies the call.
3. **Endpoint policy.** Server-side fetches refuse non-http(s) URLs and
   cloud-metadata hosts, refuse redirects, and cap response size.
   Loopback endpoints remain allowed (local MCP servers are a real use).

## Alternatives Considered

| Option | Why Considered | Why Rejected |
|--------|----------------|-------------|
| Client-reported invocation log (previous shape) | Zero daemon code | Fully forgeable audit; no enforcement point |
| Persist the bearer token in `project-context.json` | Simple | Secret at rest in a tenant-writable file, committed nowhere but replicated with backups |
| Agent-run MCP via sandbox exemption | Tools inside runs | ADR-014 disables agent-run MCP; per-tool allowlists are not representable in the runtime config, so exemption would bypass them |

## Consequences

**Positive:** the audit trail is evidence, not a claim; per-agent/per-tool
denials are enforced and recorded; no credential material is stored.

**Negative:** operators must provision named env vars on the daemon; a
missing variable denies calls (fail-closed, visible in the panel audit);
two servers may share one env var name by operator choice.

**Neutral:** agent-run MCP exposure remains off (ADR-014 addendum); if it
is ever enabled, it needs a filtering layer that enforces the same
allowlists — removing the sandbox strip alone would bypass them.

## References

- `src/api/context.ts`, `src/context/mcpClient.ts`, `src/context/store.ts`
- ADR-014 (read-only agent tools and host-mediated writes)
