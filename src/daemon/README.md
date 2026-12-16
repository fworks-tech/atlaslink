# src/daemon — the run-execution glue

The one-shot execution path: nothing here touches the wire. It builds the
Agenthood runtime pieces a single run needs and reports the outcome back through
the registry.

## Modules

| File | Responsibility |
|------|----------------|
| `contextFactory.ts` | `validateConfig` (fails fast at boot when a provider key is missing) and `createContext` — an `ApplicationContext` built **lazily per run**, because `ApplicationContext.create` connects the vector store and touches the LLM (pattern re-index). |
| `runTask.ts` | `runSession`: creates the context, subscribes to the run's `RunEventBus`, invokes the member, and finalizes the session from the real outcome (`runMemberTask` throws on failure, so status is never guessed). Injectable `createApp` keeps it hermetic in tests. Authorized project memories are appended to the prompt by the runner (`contextSuffix`) and their use recorded fire-and-forget; project MCP servers deliberately do not join runs (ADR-014/016). |
| `sessionSandbox.ts` | Derives the per-session root, writes host-safe runtime config, clones/sanitizes the Agenthood config, and locks the model-facing tool surface to read/explain/ask. |

## Invariants

- **Lazy context creation:** never at boot; only when a task actually runs.
- **Contained root:** the context uses the session's tenant/project workspace, or
  an isolated project-less directory; never the daemon's global cwd.
- **Read-only tools:** direct model tools are limited to `read_file`,
  `explain_code`, and `ask_human`; the host-aware reader rejects reserved,
  credential-shaped, aliased, and escaping paths. `atlaslink:write` is the only
  model-driven persistence path (ADR-014).
- **Terminal-from-registry:** the session's final status comes from the runtime's
  outcome, never from a heuristic.
- **Untouched by the M3/multi-account refactor:** `runTask.ts` and
  `taskRegistry.ts` are a cross-branch invariant — the HTTP layer drives them only
  through `SessionQueue` (ADR-002 read-only contract).