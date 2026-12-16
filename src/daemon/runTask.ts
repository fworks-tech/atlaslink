import { msg } from '../tasks/taskRegistry'
import { createContext } from './contextFactory'
import { AtlasCheckpointStore, checkpointIdFor } from '../session/checkpointStore'
import { SessionStore } from '../session/sessionStore'
import { log } from '../log'
import type { LLMConfig } from 'agenthood/dist/llm/types.js'
import type { RunEvent } from 'agenthood/dist/core/RunEventBus.js'
import { AskHumanSignal } from 'agenthood/dist/tools/human/AskHumanTool.js'
import { lockdownAgenthood, sandboxSessionConfig, WORKSPACE_WRITE_PROTOCOL } from './sessionSandbox'
import { resolveAllowedRepoPath } from '../workspace'

export interface AppLike {
  ctx?: {
    skillsCatalog?: string
    skillManifests?: { clear(): void }
    skillAllowlist?: Set<string>
    skillAllowedTools?: (name: string) => string[] | undefined
  }
  members?: { list(): Array<{ permissionProfile: string; tools: string[]; declaredTools?: string[]; canDelegate?: boolean }> }
  events: { subscribe(listener: (event: RunEvent) => void): () => void; emit(event: RunEvent): void }
  runner: {
    runMemberTask(
      memberName: string,
      task: string,
      config: LLMConfig,
      resumeFrom?: string | { checkpointId: string; reply?: string }
    ): Promise<{ output: string; durationMs: number }>
  }
}

/**
 * Executes one session to completion: builds a dedicated ApplicationContext,
 * subscribes to its RunEventBus, invokes the member, and finalizes the session
 * from the real run outcome. runMemberTask throws on failure (unlike the CLI's
 * process-exit path), so status is never guessed. An AskHumanSignal parks the
 * session instead of failing it: the worker already returned, so the pump
 * slot is free the moment this function returns — no orphan, nothing held.
 *
 * A human steer/interrupt aborts the in-flight run: the call is raced against
 * the session's AbortController, and the abort win finalizes CANCELLED and
 * frees the slot immediately. The orphaned provider call still completes in
 * the background, but its continuations are suppressed — a late park must not
 * resurrect a cancelled session, and its output is discarded. (Provider-side
 * abort is a follow-up: the single-shot runMemberTask has no step boundary
 * to poll and the SDK path takes no signal.)
 */
export async function runSession(params: {
  registry: import('../tasks/taskRegistry.js').TaskRegistry
  session: import('../tasks/taskRegistry.js').Session
  projectRoot: string
  config: LLMConfig
  hostWrites?: boolean
  onEvent?: (event: RunEvent) => void
  checkpointStore?: AtlasCheckpointStore
  resume?: { checkpointId: string; reply: string }
  /** Map a custom agent name to its canonical base member before the run. */
  resolveMember?: (memberName: string) => Promise<string>
  /** Authorized project-memory block appended to the task prompt. */
  contextSuffix?: string
  /** Fires once the prompt has been handed to the runner — the point at
   * which injected context was actually delivered (never on setup failure). */
  onPromptDelivered?: () => void
  createApp?: (params: {
    config: LLMConfig
    projectRoot: string
    correlationId: string
    checkpointStore?: AtlasCheckpointStore
  }) => Promise<AppLike>
}): Promise<import('../tasks/taskRegistry.js').Session> {
  const checkpointStore = params.checkpointStore ?? new AtlasCheckpointStore(new SessionStore())
  params.registry.start(params.session.id)
  const controller = new AbortController()
  params.registry.attachAbort(params.session.id, controller)
  let unsubscribe = (): void => {}
  try {
    // a resume whose checkpoint row is gone (pruned, pre-migration park)
    // degrades to a fresh run from the follow-up prompt — never a crash
    let resume = params.resume
    if (resume && checkpointStore) {
      const hydrated = await checkpointStore.hydrate(resume.checkpointId).catch(() => false)
      if (!hydrated) {
        log.info('resume checkpoint missing; running fresh', {
          sessionId: params.session.id,
          checkpointId: resume.checkpointId,
        })
        resume = undefined
      }
    }
    const baseConfig = sandboxSessionConfig(params.config)
    const app = params.createApp
      ? await params.createApp({
          config: baseConfig,
          projectRoot: params.projectRoot,
          correlationId: params.session.correlationId,
          checkpointStore,
        })
      : await createContext({
          config: baseConfig,
          projectPath: params.projectRoot,
          correlationId: params.session.correlationId,
          checkpointStore,
        })
    lockdownAgenthood(app)
    const config = sandboxSessionConfig(baseConfig)

    const allowedTools = new Set(['read_file', 'explain_code', 'ask_human'])
    const pendingReads = new Map<string, string>()
    const eventKey = (event: Extract<RunEvent, { type: 'tool.called' | 'tool.result' }>): string =>
      event.executionId ?? `${event.step}:${event.name}`
    const toolPath = (args: unknown): string | undefined => {
      let value = args
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value)
        } catch {
          return undefined
        }
      }
      const path = (value as { path?: unknown } | null)?.path
      return typeof path === 'string' ? path : undefined
    }
    // run.started carries the full prompt (including private project
    // memories) onto the tenant-wide event stream. The event text is
    // already redacted by agenthood, so strip the injected tail from the
    // REDACTED text instead of substituting the raw stored prompt —
    // substituting would unmask anything redaction had covered.
    const stripInjectedTail = (task: string): string => {
      if (!params.contextSuffix && !params.hostWrites) return task
      let out = task
      const markers = [
        ...(params.contextSuffix ? [`\n\n${params.contextSuffix}`, '\n\n[Project memories — reference context'] : []),
        ...(params.hostWrites ? [`\n\n${WORKSPACE_WRITE_PROTOCOL}`, `\n\n${WORKSPACE_WRITE_PROTOCOL.split('\n')[0]}`] : []),
      ]
      for (const marker of markers) {
        const at = out.lastIndexOf(marker)
        if (at >= 0) out = out.slice(0, at)
      }
      return out
    }
    const forwardEvent = (event: RunEvent): void => {
      params.onEvent?.(event.type === 'run.started' ? { ...event, task: stripInjectedTail(event.task) } : event)
      if (event.type === 'tool.called' && !allowedTools.has(event.name)) {
        app.events.emit({
          type: 'tool.denied',
          executionId: event.executionId,
          member: event.member,
          correlationId: event.correlationId,
          timestamp: event.timestamp,
          step: event.step,
          name: event.name,
          reason: 'tool disabled by session sandbox',
        })
      } else if (event.type === 'tool.called' && event.name === 'read_file') {
        const path = toolPath(event.args)
        if (path !== undefined) pendingReads.set(eventKey(event), path)
      } else if (event.type === 'tool.result' && event.name === 'read_file') {
        const key = eventKey(event)
        const path = pendingReads.get(key)
        pendingReads.delete(key)
        if (path === undefined) return
        try {
          resolveAllowedRepoPath(params.projectRoot, path)
        } catch {
          app.events.emit({
            type: 'tool.denied',
            executionId: event.executionId,
            member: event.member,
            correlationId: event.correlationId,
            timestamp: event.timestamp,
            step: event.step,
            name: event.name,
            reason: 'path traversal denied by session sandbox',
          })
        }
      }
    }
    unsubscribe = app.events.subscribe(forwardEvent)
    // custom agents run as their base member; the registry session keeps the
    // custom name, so only the runner call is remapped — never the record
    const runMember = params.resolveMember ? await params.resolveMember(params.session.task.member) : params.session.task.member
    // settled values, never rejections: the raw promise keeps exactly one
    // consumer (this chain), so the post-abort orphan cannot go unhandled
    const basePrompt = params.contextSuffix
      ? `${params.session.task.prompt}\n\n${params.contextSuffix}`
      : params.session.task.prompt
    const prompt = params.hostWrites
      ? `${basePrompt}\n\n${WORKSPACE_WRITE_PROTOCOL}`
      : basePrompt
    const run = app.runner
      .runMemberTask(runMember, prompt, config, resume)
      .then(
        (res) => ({ aborted: false as const, ok: true as const, res }),
        (err) => ({ aborted: false as const, ok: false as const, err }),
      )
    params.onPromptDelivered?.()
    const aborted = new Promise<{ aborted: true }>((resolve) => {
      if (controller.signal.aborted) resolve({ aborted: true as const })
      else controller.signal.addEventListener('abort', () => resolve({ aborted: true as const }), { once: true })
    })
    const outcome = await Promise.race([run, aborted])
    if (outcome.aborted) {
      // the human already has their answer (202/interrupt ack) — finalize now.
      // The orphan settles later into the suppressed chain above: no park, no
      // succeed, no fail, no unhandled rejection.
      try {
        params.registry.cancel(params.session.id)
      } catch {
        // the run finalized in the same tick — its outcome stands
      }
      // Agenthood has no abort signal. Keep the audit bus attached until the
      // orphan settles, but return the pump slot immediately.
      const detachAudit = unsubscribe
      void run.finally(() => detachAudit())
      unsubscribe = () => {}
    } else if (!outcome.ok) {
      const err = outcome.err
      if (err instanceof AskHumanSignal) {
        // persist failure must not lose the park: the reply still spawns a
        // follow-up, which degrades to a fresh run when the row is absent.
        // The row key is the live lineage id — a resumed run keeps the
        // original checkpoint id, not the follow-up correlationId.
        if (checkpointStore) {
          const persistId = resume?.checkpointId ?? checkpointIdFor(params.session.correlationId)
          try {
            await checkpointStore.persist(persistId, params.session.id)
          } catch (persistErr) {
            log.error('checkpoint persist failed; park proceeds without resume', {
              sessionId: params.session.id,
              error: persistErr instanceof Error ? persistErr.message : String(persistErr),
            })
          }
        }
        params.registry.park(params.session.id, { question: err.payload })
      } else {
        params.registry.fail(params.session.id, { error: msg(err) })
      }
    } else {
      params.registry.succeed(params.session.id, { output: outcome.res.output, durationMs: outcome.res.durationMs })
    }
  } catch (err) {
    // the race promises settle values, never rejections — this only fires
    // when setup (createApp/subscribe) blew up before the run existed
    try {
      params.registry.fail(params.session.id, { error: msg(err) })
    } catch {
      // already finalized (abort won the same tick) — its outcome stands
    }
  } finally {
    params.registry.untrackAbort(params.session.id)
    unsubscribe()
  }
  return params.registry.get(params.session.id)!
}
