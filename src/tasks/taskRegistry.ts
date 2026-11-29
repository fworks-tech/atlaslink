import { randomUUID } from 'node:crypto'

/** Session states per ADR-003: a session is one user-initiated task run. */
export const SessionStatus = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  PARKED: 'parked',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const)

export type SessionStatusType = (typeof SessionStatus)[keyof typeof SessionStatus]

export function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * In-memory task/session store (persisted in M3). A session always carries a
 * dedicated correlationId that is stamped onto the run's ExecutionContext so
 * events, traces, decisions, and provenance can be joined by it.
 */
export class TaskRegistry {
  #sessions = new Map<string, Session>()
  #abortControllers = new Map<string, AbortController>()
  #queuedPromptTokens = new Map<string, symbol>()
  #dispatching = new Set<string>()

  static #assert(status: SessionStatusType, step: string): void {
    if (status !== SessionStatus.QUEUED) {
      throw new Error(`cannot ${step} session in status "${status}"`)
    }
  }

  create(params: {
    member: string
    prompt: string
    provider?: string
    tenantId?: string
    persisted?: boolean
    id?: string
    correlationId?: string
    resume?: { checkpointId: string; reply: string }
  }): Session {
    if (!params.member || typeof params.member !== 'string') {
      throw new Error('member is required')
    }
    if (!params.prompt || typeof params.prompt !== 'string') {
      throw new Error('prompt is required')
    }
    const session: Session = {
      id: params.id ?? `ses-${randomUUID()}`,
      correlationId: params.correlationId ?? `cor-${randomUUID()}`,
      status: SessionStatus.QUEUED,
      task: { member: params.member, prompt: params.prompt, ...(params.provider ? { provider: params.provider } : {}) },
      ...(params.tenantId !== undefined ? { tenantId: params.tenantId } : {}),
      persisted: params.persisted === true,
      createdAt: new Date().toISOString(),
      startedAt: undefined,
      finishedAt: undefined,
      output: undefined,
      error: undefined,
      durationMs: undefined,
      ...(params.resume ? { resume: params.resume } : {}),
    }
    this.#sessions.set(session.id, session)
    return session
  }

  get(id: string): Session | undefined {
    return this.#sessions.get(id)
  }

  has(id: string): boolean {
    return this.#sessions.has(id)
  }

  list(): Session[] {
    return [...this.#sessions.values()]
  }

  start(id: string): Session {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    TaskRegistry.#assert(session.status, 'start')
    session.status = SessionStatus.RUNNING
    this.#dispatching.delete(id)
    session.startedAt = new Date().toISOString()
    return session
  }

  /**
   * Park a running session: the worker returned early on AskHumanSignal, so
   * the pump slot is already free — this only records where the session went.
   * The question is the unified ask_human payload ({question, context?}).
   * Parked is terminal for the original: resume always spawns a linked
   * follow-up session, never restarts this entry. Only legal from RUNNING.
   */
  park(id: string, { question }: { question: unknown }): Session {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    if (session.status !== SessionStatus.RUNNING) {
      throw new Error(`cannot park session in status "${session.status}"`)
    }
    session.status = SessionStatus.PARKED
    session.question = question
    return session
  }

  /**
   * Cancel a queued session so the pump skips it, a parked session whose
   * human never replies (parked-forever stays cancellable), or a running
   * session whose in-flight run was steered/interrupted (the abort path in
   * runSession finalizes here once the race resolves). Only legal from
   * QUEUED, PARKED, or RUNNING; a terminal session is untouched (the queue
   * calls this only after the store commit succeeded, which the pump drains
   * before starting).
   */
  cancel(id: string): Session {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    if (
      session.status !== SessionStatus.QUEUED &&
      session.status !== SessionStatus.PARKED &&
      session.status !== SessionStatus.RUNNING
    ) {
      throw new Error(`cannot cancel session in status "${session.status}"`)
    }
    session.status = SessionStatus.CANCELLED
    this.#dispatching.delete(id)
    session.finishedAt = new Date().toISOString()
    return session
  }

  beginDispatch(id: string): boolean {
    const session = this.#sessions.get(id)
    if (!session || session.status !== SessionStatus.QUEUED) return false
    this.#dispatching.add(id)
    return true
  }

  dispatchStarted(id: string): boolean {
    return this.#dispatching.has(id)
  }

  /**
   * Rewrite the prompt of a queued session (human steer before the run
   * starts). Only legal from QUEUED — the pump reads the registry copy when
   * the run starts, so the store CAS in the steer route commits second with
   * a registry rollback on failure.
   */
  reprompt(id: string, prompt: string): Session {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    if (session.status !== SessionStatus.QUEUED || this.#dispatching.has(id)) {
      throw new Error(`cannot reprompt session in status "${session.status}"`)
    }
    session.task.prompt = prompt
    this.#queuedPromptTokens.set(id, Symbol())
    return session
  }

  queuedPromptToken(id: string): symbol | undefined {
    return this.#queuedPromptTokens.get(id)
  }

  restoreQueuedState(
    id: string,
    state: { prompt: string; resume?: { checkpointId: string; reply: string } },
    token: symbol
  ): boolean {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    if (session.status !== SessionStatus.QUEUED || this.#queuedPromptTokens.get(id) !== token) return false
    session.task.prompt = state.prompt
    if (state.resume === undefined) delete session.resume
    else session.resume = state.resume
    this.#queuedPromptTokens.set(id, Symbol())
    return true
  }

  clearResume(id: string): Session {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    if (session.status !== SessionStatus.QUEUED || this.#dispatching.has(id)) {
      throw new Error(`cannot clear resume session in status "${session.status}"`)
    }
    delete session.resume
    return session
  }

  /**
   * Interrupt a running session: flags it and fires the AbortController the
   * run attached at start. Returns false when no live run exists (already
   * finalized or never started) — the caller must not record anything.
   * runSession races the in-flight call against the signal and finalizes
   * CANCELLED the moment it fires; the orphaned provider call completes in
   * the background with its output discarded (true provider-side abort is a
   * follow-up — the OpenAI SDK path has no signal support).
   */
  abort(id: string): boolean {
    const session = this.#sessions.get(id)
    if (!session || session.status !== SessionStatus.RUNNING || !this.#abortControllers.has(id)) return false
    this.#abortControllers.get(id)?.abort()
    return true
  }

  /** Attach the run's AbortController (sync at run start, before any await). */
  attachAbort(id: string, controller: AbortController): void {
    this.#abortControllers.set(id, controller)
  }

  /** Release the run's AbortController once the run finalized. */
  untrackAbort(id: string): void {
    this.#abortControllers.delete(id)
  }

  succeed(id: string, { output, durationMs }: { output: string; durationMs?: number }): Session {    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    if (session.status !== SessionStatus.RUNNING) {
      throw new Error(`cannot succeed session in status "${session.status}"`)
    }
    session.status = SessionStatus.SUCCEEDED
    session.output = output
    session.durationMs = durationMs
    session.finishedAt = new Date().toISOString()
    return session
  }

  failSetup(id: string, { error }: { error: string }): Session {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    TaskRegistry.#assert(session.status, 'fail setup for')
    session.status = SessionStatus.FAILED
    this.#dispatching.delete(id)
    session.error = error
    session.finishedAt = new Date().toISOString()
    return session
  }

  fail(id: string, { error, durationMs }: { error: string; durationMs?: number }): Session {
    const session = this.#sessions.get(id)
    if (!session) throw new Error(`unknown session "${id}"`)
    if (session.status !== SessionStatus.RUNNING) {
      throw new Error(`cannot fail session in status "${session.status}"`)
    }
    session.status = SessionStatus.FAILED
    session.error = error
    session.durationMs = durationMs
    session.finishedAt = new Date().toISOString()
    return session
  }
}

export interface Session {
  id: string
  correlationId: string
  status: SessionStatusType
  task: { member: string; prompt: string; provider?: string }
  /** Tenant the session was created in; stamped on bridge envelopes. */
  tenantId?: string
  /** True when a durable aggregate must exist before execution. */
  persisted: boolean
  createdAt: string
  startedAt: string | undefined
  finishedAt: string | undefined
  output: string | undefined
  error: string | undefined
  durationMs: number | undefined
  /** Unified ask_human payload ({question, context?}) the run parked on (PARKED only) */
  question?: unknown
  /** True-resume link for a reply follow-up: checkpoint row + sanitized reply (QUEUED only) */
  resume?: { checkpointId: string; reply: string }
}
