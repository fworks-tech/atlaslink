import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import { availableProviders, loadDaemonConfig, resolveSessionConfig, type ProviderChoice } from './config'
import type { DaemonConfig } from './config'
import { validateConfig, MissingApiKeyError } from './daemon/contextFactory'
import { TaskRegistry, msg } from './tasks/taskRegistry'
import { log as logger } from './log'
import { isKnownMember } from './members'
import { runSession } from './daemon/runTask'
import { prepareSessionRoot } from './daemon/sessionSandbox'
import { finalizeWorkspace } from './daemon/sessionWrites'
import { workspaceRootFor } from './workspace'
import { EventLogStore } from './bridge/EventLogStore'
import { EventBroadcaster } from './bridge/EventBroadcaster'
import { SessionQueue } from './bridge/SessionQueue'
import { SseHandler } from './bridge/sseEndpoint'
import { createSessionBackend, backendForTenant, DEFAULT_TENANT_ID } from './session/backendFactory'
import { resolveTenantIdFromAuth } from './session/tenant'
import { costUsageOf } from './session/costUsage'
import { PostgresBackend } from './session/postgresBackend'
import { SessionStore } from './session/sessionStore'
import { AtlasCheckpointStore, checkpointIdFor } from './session/checkpointStore'
import type { SessionBackend } from './session/sessionBackend'
import type { Session as AggregateSession, SessionDelta, AskHumanQuestion } from './session/types'
import type { BridgeEnvelope } from './bridge/EventLogStore'
import { VersionConflictError } from './session/types'
import { registerTaskRoutes } from './api/tasks'
import { foldReplyPrompt } from './api/sessionActions'
import { registerCostRoutes } from './api/cost'
import { registerProjectRoutes } from './api/projects'
import { registerAgentRoutes } from './api/agents'
import { registerWorkspaceRoutes } from './api/workspace'
import { registerNotificationRoutes } from './api/notifications'
import type { MentionDirectory } from './api/notify'
import { registerRoomRoutes } from './api/room'
import { registerSessionSubgraph } from './subgraphs/session/resolvers'
import { registerTaskSubgraph } from './subgraphs/task/resolvers'
import { registerInsightsSubgraph } from './subgraphs/insights/resolvers'
import { registerFilesSubgraph } from './subgraphs/files/resolvers'
import { registerTokenGate, registerAuthGate } from './api/auth'
import { registerAuthRoutes, registerAuthKeyRoutes } from './api/authRoutes'
import { registerSecurityHeaders } from './api/securityHeaders'
import { AuthStore } from './session/authStore'
import rateLimit from '@fastify/rate-limit'
import websocket from '@fastify/websocket'
import cors from '@fastify/cors'
import type { LLMConfig } from 'agenthood/dist/llm/types.js'
import type { RunEvent } from 'agenthood/dist/core/RunEventBus.js'
import { ASK_HUMAN_MAX_CONTEXT_LENGTH, ASK_HUMAN_MAX_QUESTION_LENGTH } from 'agenthood/dist/tools/human/AskHumanTool.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Member-level RunEvents mirrored into the durable store as `member.event`,
 * so past/failed sessions keep their inspector artifacts after the live
 * stream is gone. `run.*` lifecycle types stay out — the session.* mirrors
 * already carry those. */
const MEMBER_EVENT_TYPES: ReadonlySet<RunEvent['type']> = new Set([
  'reasoning',
  'tool.called',
  'tool.result',
  'tool.approval',
  'tool.denied',
  'decision.recorded',
  'provenance.recorded',
])

/**
 * The runner hands us `unknown` (custom AppLike fakes, future runners) — a
 * malformed question mirrors without it rather than crashing the seam or
 * storing an unusable payload the projection would choke on. Caps are the
 * agenthood tool schema limits, imported so a compromised runner cannot park
 * an unbounded question that is stored raw and fanned out on SSE.
 */
export function asAskHumanQuestion(value: unknown): AskHumanQuestion | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { question, context } = value as { question?: unknown; context?: unknown }
  if (typeof question !== 'string' || question.length === 0 || question.length > ASK_HUMAN_MAX_QUESTION_LENGTH) {
    return undefined
  }
  if (context !== undefined && (typeof context !== 'string' || context.length > ASK_HUMAN_MAX_CONTEXT_LENGTH)) {
    return undefined
  }
  return value as AskHumanQuestion
}

function parseArgs(argv: string[]): { runMode: boolean; member?: string; task?: string } {
  let runMode = false
  let member: string | undefined
  let task: string | undefined
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--run') {
      runMode = true
      member = argv[i + 1]
      task = argv.slice(i + 2).join(' ').trim()
      break
    }
  }
  return { runMode, member, task }
}

function friendlyKeyError(err: unknown): string {
  return err instanceof MissingApiKeyError
    ? `\n${err.message}\nRun \`cp .env.example .env\` and set the key, or add GROQ_API_KEY/use Ollama.\n`
    : err instanceof Error ? err.message : String(err)
}

async function runOnce({ config, member, task }: { config: LLMConfig; member: string; task: string }): Promise<boolean> {
  const registry = new TaskRegistry()
  const session = registry.create({ member, prompt: task, tenantId: DEFAULT_TENANT_ID })
  const dataDir = mkdtempSync(join(tmpdir(), 'atlaslink-cli-'))
  try {
    const projectRoot = await prepareSessionRoot({
      dataDir,
      tenantId: DEFAULT_TENANT_ID,
      sessionId: session.id,
      tracePath: resolve(process.cwd(), '.agenthood', 'traces', 'traces.ndjson'),
    })
    logger.info('session created', { correlationId: session.correlationId, member: session.task.member })
    const finished = await runSession({
      registry,
      session,
      projectRoot,
      config,
      onEvent: (event: RunEvent) => {
        logger.info('run event', {
          correlationId: session.correlationId,
          type: event.type,
          ...('step' in event ? { step: (event as { step: number }).step } : {}),
          ...('name' in event ? { name: (event as { name: string }).name } : {}),
        })
      },
    })
    if (finished.status === 'succeeded') {
      console.log(`\n✔ ${finished.task.member} result:\n${finished.output}\n`)
      return true
    }
    console.error(`\n✘ ${finished.task.member} failed: ${finished.error}\n`)
    return false
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

/**
 * Build the daemon HTTP server with its routes wired against the given event
 * log. Does not listen; `listen()` manages the port. The returned broadcaster,
 * queue, and sse handler let run code (POST /runs) and the entrypoint (shutdown)
 * drive the live stream, and let tests inject fakes.
 *
 * The app runs on Fastify (ADR-006 Decision 1) with `logger: false`; the
 * ADR-005 `request` envelope is emitted by an `onResponse` hook through the
 * `src/log.ts` facade so the logged shape stays the shipped contract.
 */
export async function createAppServer(params: {
  log: EventLogStore
  registry: TaskRegistry
  queue: SessionQueue
  sse: SseHandler
  backend?: SessionBackend
  providers?: ProviderChoice[]
  /** Trace store the insights subgraph folds (default: project-cwd `.agenthood/traces`). */
  insightsTracesPath?: string
  authStore?: AuthStore | null
  /** Forwarded to the ungated auth routes (inbox seeding on register). */
  authDeps?: Parameters<typeof registerAuthRoutes>[2]
  bindHost?: string
  version?: string
  rateLimit?: { max: number; timeWindow: string }
  corsOrigins?: string[]
}): Promise<{ server: Server; broadcaster: EventBroadcaster; sse: SseHandler; queue: SessionQueue; app: FastifyInstance }> {
  const { log, registry, queue, sse } = params
  const backend = params.backend ?? new SessionStore()
  const appVersion = params.version ?? version
  // 300/min: every browser behind the BFF legacy token keys to the same
  // 'system' bucket until the dashboard ships per-user JWTs — one poller
  // must not 429 everyone. Per-user JWT callers still get their own bucket.
  const rateLimitOpts = params.rateLimit ?? { max: 300, timeWindow: '1 minute' }
  // Explicit allowlist, never a wildcard: the browser must only ever read this
  // API from the dashboard origin (dev + production). Server-to-server callers
  // carry no Origin header and are unaffected.
  const corsOrigins = params.corsOrigins ?? ['http://localhost:3001', 'https://atlas.flabs.tech']

  // Fastify's serverFactory lets the entrypoint (and tests) own the socket:
  // `server.listen(port)` drives Fastify's router without app.listen().
  let server: Server
  const app = Fastify({
    logger: false,
    ignoreTrailingSlash: true,
    serverFactory: (handler) => {
      server = createServer((req, res) => handler(req, res))
      return server
    },
  })

  // Root-level rate limit registered before any route so its onRoute hook sees
  // every route (gated scope included); /health opts out below. Per-user
  // keying when auth is present (falls back to IP for unauthenticated).
  await app.register(rateLimit, {
    ...rateLimitOpts,
    keyGenerator: (request) => request.auth?.userId ?? request.ip,
    errorResponseBuilder: () => ({ statusCode: 429, message: 'rate limit exceeded' }),
  })

  // CORS at the root so preflight short-circuits before the gated scope's auth
  // gate (OPTIONS never needs a bearer token). Allowlist only.
  await app.register(cors, { origin: corsOrigins })

  // Security headers: CSP, X-Content-Type-Options, X-Frame-Options, etc.
  registerSecurityHeaders(app, corsOrigins[0] ?? 'https://atlas.flabs.tech')

  // WS room channels (Stage 5): upgrade support for the gated scope below.
  // The handshake passes the same bearer gate + root rate limit as any route;
  // per-message auth/tenant is enforced in the room handler itself.
  await app.register(websocket)

  app.addHook('onResponse', (request, reply, done) => {
    // long-lived SSE streams do not emit a request envelope (same as pre-Fastify)
    const route = request.routeOptions.url
    if (route !== '/v1/events' && route !== '/v1/events/:sessionId' && route !== '/v1/notifications/stream') {
      logger.info('request', {
        method: request.method,
        url: request.url,
        status: reply.statusCode,
        durationMs: reply.elapsedTime,
      })
    }
    done()
  })

  // --- Safety health ---
  app.get('/health', { config: { rateLimit: false } }, async () => {
    const mem = process.memoryUsage()
    return {
      ok: true,
      name: 'atlaslink',
      version: appVersion,
      uptime: process.uptime(),
      memory: { rss: mem.rss, heapUsed: mem.heapUsed },
      // build marker: a stale release (failed image build keeps the old one
      // serving) reports 0 — the deploy workflow's health poll keys on this
      providers: params.providers?.length ?? 0,
    }
  })

  // --- Auth routes (register, login, API key management) ---
  // These are intentionally outside the auth gate — you cannot authenticate
  // to register or login. Versioned under /v1/ for backward compatibility.
  if (params.authStore) {
    // default inbox seeding wired here; tests may inject their own authDeps
    app.register(async (unauth) => {
      registerAuthRoutes(unauth, params.authStore!, params.authDeps ?? {
        createInbox: async (user) => {
          const tb = backendForTenant(backend, user.tenant_id)
          await tb.createProject(`proj-inbox-${user.id}`, 'inbox')
          await tb.setProjectMember(`proj-inbox-${user.id}`, user.id, 'owner')
        },
      })
    }, { prefix: '/v1' })
  }

  // --- Account-facing surface (spec §3/§6/§7) ---
  // One security boundary for /runs, /events, and the task-rest routes: the
  // pre-auth bearer gate (fail-closed on non-loopback binds) plus the root rate
  // limit. /health stays on the root app, outside the gate, unthrottled.
  // Versioned under /v1/ for backward compatibility.
  app.register(async (api) => {
    if (params.authStore) {
      registerAuthGate(api, params.authStore, { bindHost: params.bindHost })
    } else {
      registerTokenGate(api, { bindHost: params.bindHost })
    }

    // --- M4 Project API: project-scoped session workspace ---
    registerProjectRoutes(api, { backend, authStore: params.authStore ?? null })

    // --- Phase C custom agents: tenant-owned persona overlays ---
    registerAgentRoutes(api, { backend })

    // --- Auth key management (requires authentication) ---
    if (params.authStore) {
      registerAuthKeyRoutes(api, params.authStore)
    }

    // --- POST /runs (M3 preview, spec §6): delegate a session to the queue ---
    api.post(
      '/runs',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['member', 'prompt'],
            properties: {
              member: { type: 'string' },
              prompt: { type: 'string' },
            },
          },
        },
      },
      async (request, reply) => {
        const { member, prompt } = request.body as { member: string; prompt: string }
        const { tenantId, error } = resolveTenantIdFromAuth(request.auth?.tenantId, request.headers)
        if (error) return reply.code(400).send({ ok: false, error })
        // same member gate as session creation: unknown names 400 here, not at runtime.
        // getAgent throws on infra failure (500 via Fastify) and returns null
        // for unknown names (400 below) — never conflate the two.
        if (!isKnownMember(member)) {
          const agent = await backendForTenant(backend, tenantId).getAgent(member)
          if (!agent) return reply.code(400).send({ ok: false, error: `unknown member '${member}'` })
        }
        const session = registry.create({ member, prompt, tenantId })
        queue.declareSession(session)
        logger.info('session delegated', { sessionId: session.id, correlationId: session.correlationId, member })
        return reply.code(202).send({ ok: true, session: { id: session.id, status: session.status } })
      },
    )

    // --- SSE endpoint: GET /events ---
    // Fastify cedes the socket (reply.hijack) and the existing SseHandler owns the
    // stream — the reconnection contract (Last-Event-ID, ping, bridge.gap/shutdown)
    // survives the framework swap untouched (ADR-006 Decision 2).
    api.get('/events', (request, reply) => {
      // The global stream carries every session's chat and run events: scope
      // it to the caller's identity, never the process-wide firehose.
      const { tenantId, error } = resolveTenantIdFromAuth(request.auth?.tenantId, request.headers)
      if (error) return reply.code(400).send({ ok: false, error })
      reply.hijack()
      sse.handleForTenant(request.raw, reply.raw, tenantId)
    })

    // --- M3 Task API (spec §3/§7): token-gated, store-backed, queue-driven ---
    // providers: the session-creation pick list, precomputed once from the
    // agenthood config (tests inject their own roster)
    // Mention directory for notification bells: tenant users matched by id or
    // email (case-insensitive); unknown mentions resolve to null (dropped).
    const directory: MentionDirectory | undefined = params.authStore
      ? {
          resolveUserId: async (tenantId, mention) => {
            const users = await params.authStore!.listUsersByTenant(tenantId)
            const lowered = mention.toLowerCase()
            return users.find((u) => u.id === mention || u.email.toLowerCase() === lowered)?.id ?? null
          },
          resolveUserIds: async (tenantId, mentions) => {
            const users = await params.authStore!.listUsersByTenant(tenantId)
            return mentions.map((mention) => {
              const lowered = mention.toLowerCase()
              return users.find((u) => u.id === mention || u.email.toLowerCase() === lowered)?.id ?? null
            })
          },
        }
      : undefined
    registerTaskRoutes(api, { backend, registry, queue, sse, providers: params.providers ?? [], ...(directory !== undefined ? { directory } : {}) })

    // --- Phase B notifications (#175/#176): per-user bells + live stream ---
    registerNotificationRoutes(api, { backend, sse })

    // --- Cost rollup (#168): derived from full-text reasoning mirrors ---
    registerCostRoutes(api, { backend })

    // --- M5 room channel (spec §5): WS per-session room, same gate ---
    const { rosterOf } = registerRoomRoutes(api, { backend, registry, queue, broadcaster: sse.broadcaster, log, ...(directory !== undefined ? { directory } : {}) })

    // --- M5 session subgraph (#293): graph surface over the same handlers ---
    registerSessionSubgraph(api, { backend, registry, queue, sse, eventLog: log, rosterOf })

    // --- M5 task subgraph (#294): task CRUD + diagram over the same handlers ---
    registerTaskSubgraph(api, { backend, registry, queue, sse, providers: params.providers ?? [] })

    // --- M5 insights subgraph (#295): read-only fold over the trace store ---
    registerInsightsSubgraph(api, { tracesPath: params.insightsTracesPath })

    // --- M5 files subgraph (#296): git workspace list/read/diff/commit ---
    registerFilesSubgraph(api, { backend, workspaceRoot: workspaceRootFor(log.dataDir) })

    // --- Phase D workspace REST: same canvas, REST shape for the dashboard ---
    registerWorkspaceRoutes(api, { backend, workspaceRoot: workspaceRootFor(log.dataDir) })
  }, { prefix: '/v1' })

  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send({ ok: false, error: 'not found' })
  })

  // Route/validation errors keep the { ok: false, error } envelope the pre-Fastify
  // router returned; server internals never leak on 5xx (fail-closed).
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500
    const message = status >= 500 ? 'internal error' : error.message
    return reply.code(status).send({ ok: false, error: message })
  })

  // boot the lifecycle so the router, hooks, and 404 handler are live before the
  // caller (or a test) attaches the socket with server.listen()
  await app.ready()

  return { server: server!, broadcaster: sse.broadcaster, sse, queue, app }
}

async function listen(config: DaemonConfig): Promise<{ server: Server; sse: SseHandler; registry: TaskRegistry; queue: SessionQueue }> {
  const registry = new TaskRegistry()
  const backend = await createSessionBackend()
  const db = backend instanceof PostgresBackend ? backend.db : null
  const authStore = db ? new AuthStore(db) : null

  const log = await EventLogStore.open(config.dataDir, { maxBytes: 10 * 1024 * 1024 })
  const broadcaster = new EventBroadcaster(log)
  const sse = new SseHandler(log, broadcaster)
  const queue = new SessionQueue({
    broadcaster,
    registry,
    runner: async (sessionId) => {
       const session = registry.get(sessionId)!
       // The registry carries the server-stamped tenant even when /runs has no
       // aggregate yet; every store operation below stays in that tenant.
       const tenantId = session.tenantId ?? DEFAULT_TENANT_ID
       const runBackend = backendForTenant(backend, tenantId)
       const checkpoints = new AtlasCheckpointStore(runBackend)
       let seed: AggregateSession | null = null
       if (session.persisted) {
         for (let attempt = 0; attempt < 2; attempt++) {
           try {
             seed = await runBackend.get(sessionId)
             if (!seed) throw new Error('persisted session aggregate is missing')
             break
           } catch (err) {
             if (attempt === 1) {
               registry.failSetup(session.id, { error: msg(err) })
               logger.error('session aggregate read failed', { sessionId, error: msg(err) })
               return
             }
           }
         }
       }
       // Mirror lifecycle into the store so GET /tasks read the live aggregate.
       // /runs-created sessions live only in the registry — the store stays the
       // /tasks surface, so a missing aggregate is skipped, not invented. A
       // cancelled aggregate is final: never overwrite it with the run outcome.
       const mirror = async (delta: SessionDelta, opts?: { retry?: boolean }): Promise<void> => {
         for (let attempt = 0; ; attempt++) {
           const current = await runBackend.get(sessionId)
           if (!current || current.status === 'cancelled') return
           try {
             await runBackend.readModifyWrite(sessionId, current.version, () => [{ ...delta, tenantId }])
             return
           } catch (err) {
             if (!(err instanceof VersionConflictError)) throw err
             if (opts?.retry) {
               if (attempt < 2) continue
               throw err
             }
             // a cancel landed between read and write — the aggregate moved on,
             // and the store already reflects the terminal decision; mirror drops
             return
           }
         }
       }
        const at = (): string => new Date().toISOString()
        // checkpoint rows are consume-once: the follow-up hydrates the
        // parked run's history, then the row is dropped so a stale resume
        // can never replay twice; the follow-up persists its own row on park
        const dropCheckpoint = (correlationId: string): Promise<void> =>
          checkpoints.drop(checkpointIdFor(correlationId)).catch(() => undefined)
        // member.event mirrors serialize on this chain (each does a CAS
        // read-modify-write, so concurrent mirrors would conflict-drop each
        // other) and are drained before the terminal mirrors below — a
        // pending member mirror must never race a session.succeeded/failed
        // commit, whose conflict the mirror helper silently drops
        let memberMirror = Promise.resolve()
        const costBackend = runBackend
        const costFallbackDay = seed?.createdAt
        let resume: typeof session.resume
        try {
          const requestedResume = session.resume
          if (requestedResume) {
            const followup = await runBackend.get(sessionId)
            if (!followup?.resumeOf) throw new Error('resume follow-up aggregate is missing')
            const original = await runBackend.get(followup.resumeOf)
            if (!original) throw new Error('resume original aggregate is missing')
            resume = session.resume
            if (resume) {
              const fallbackPrompt = foldReplyPrompt(
                original.task.prompt,
                original.question?.question ?? '',
                original.question?.context,
                resume.reply
              )
              // hydrateForResume keeps the live mirror for runSession and consumes
              // only the durable row, so a stale resume cannot replay the same work.
              const hydrated = await checkpoints.hydrateForResume(resume.checkpointId).catch(() => false)
              if (session.resume?.checkpointId !== resume.checkpointId) {
                await checkpoints.drop(requestedResume.checkpointId).catch(() => undefined)
                resume = undefined
              } else if (!hydrated) {
                logger.info('resume checkpoint gone; follow-up runs fresh', { sessionId, checkpointId: resume.checkpointId })
                session.task.prompt = fallbackPrompt
                await mirror({ type: 'session.steer', correlationId: session.correlationId, at: at(), message: fallbackPrompt }, { retry: true })
                resume = undefined
              }
            } else {
              await checkpoints.drop(requestedResume.checkpointId).catch(() => undefined)
            }
          }
          await mirror({ type: 'session.running', correlationId: session.correlationId, at: at() })
          if (resume && session.resume?.checkpointId !== resume.checkpointId) {
            await checkpoints.drop(resume.checkpointId).catch(() => undefined)
            resume = undefined
          }
          const projectRoot = await prepareSessionRoot({
            dataDir: log.dataDir,
            tenantId,
            projectId: seed?.projectId,
            sessionId,
            tracePath: resolve(process.cwd(), '.agenthood', 'traces', 'traces.ndjson'),
          }).catch((err) => {
            logger.error('session sandbox setup failed', { sessionId, error: msg(err) })
            registry.failSetup(session.id, { error: `session sandbox setup failed: ${msg(err)}` })
            return undefined
          })
          if (!projectRoot) throw new Error('session sandbox setup failed')
          await runSession({
            registry,
            session,
            projectRoot,
            hostWrites: seed?.projectId !== undefined,
            // custom agents execute as their base member — the persona already
            // rides the stored prompt, so the registry/store keep the custom
            // name for display while the runtime sees a canonical member.
            // A throwing lookup fails the run loudly; falling back to the
            // custom name would only misreport an infra failure as unknown member.
            resolveMember: async (name) => (await costBackend.getAgent(name))?.baseMember ?? name,
            config: resolveSessionConfig(config.agenthood, session.task),
            onEvent: (event: RunEvent) => {
              broadcaster.emit({ eventId: 0, ...event, tenantId })
              // fire-and-forget on a serialized chain: the live run is never
              // gated on disk, and this chain is drained before the terminal
              // mirrors so no member mirror can outlive the run
              if (MEMBER_EVENT_TYPES.has(event.type)) {
                memberMirror = memberMirror
                  .then(() =>
                    mirror({
                      type: 'member.event',
                      correlationId: session.correlationId,
                      at: new Date().toISOString(),
                      payload: event as unknown as Record<string, unknown>,
                    })
                  )
                  // spend happened even when the event mirror conflict-drops,
                  // so the counter records independently of the mirror result
                  .then(() => {
                    const usage = costUsageOf(event as unknown as Record<string, unknown>, costFallbackDay)
                    return usage ? costBackend.recordCostUsage(usage).catch(() => undefined) : undefined
                  })
                  .catch(() => {})
              }
            },
            checkpointStore: checkpoints,
            ...(resume ? { resume } : {}),
          })
        } catch (err) {
          logger.error('session run threw unexpectedly', {
            sessionId,
            correlationId: session.correlationId,
            error: msg(err),
          })
          try {
            registry.failSetup(session.id, { error: msg(err) })
          } catch {
            // runSession already finalized, or the failure happened after a terminal mirror
          }
        }
        await memberMirror
         const final = registry.get(sessionId)!
        // pin the workspace to this run before the terminal mirror flips, so
        // every status — including failed — stays traceable to a commit (#301)
        await finalizeWorkspace({
          workspaceRoot: workspaceRootFor(log.dataDir),
          tenantId,
          projectId: seed?.projectId,
          sessionId,
          status: final.status,
          member: final.task.member,
          output: final.output,
        }).catch((err) => logger.warn('workspace finalize failed', { sessionId, error: msg(err) }))
        if (final.status === 'succeeded') {
          await mirror({ type: 'session.succeeded', correlationId: final.correlationId, at: at(), output: final.output, durationMs: final.durationMs })
          await dropCheckpoint(resume?.checkpointId ?? final.correlationId)
        } else if (final.status === 'failed') {
          await mirror({ type: 'session.failed', correlationId: final.correlationId, at: at(), error: final.error, durationMs: final.durationMs })
          await dropCheckpoint(resume?.checkpointId ?? final.correlationId)
        } else if (final.status === 'cancelled') {
          // a steered/interrupted run: the abort race finalized CANCELLED and
          // freed the slot — mirror it so the aggregate stops reading running
          await mirror({ type: 'session.cancelled', correlationId: final.correlationId, at: at() })
          await dropCheckpoint(resume?.checkpointId ?? final.correlationId)
        } else if (final.status === 'parked') {
          // the worker returned on AskHumanSignal — slot free, question in hand.
          // Park is the most time-sensitive transition, so it fans out live
          // instead of waiting for a dashboard refetch (store stays truth).
          const question = asAskHumanQuestion(final.question)
          const parkedAt = at()
          await mirror({
            type: 'session.awaiting_input',
            correlationId: final.correlationId,
            at: parkedAt,
            member: final.task.member,
            ...(question !== undefined ? { question } : {}),
          })
          try {
            const envelope: BridgeEnvelope = {
              eventId: 0, // assigned by the broadcaster
              type: 'session.awaiting_input',
              sessionId,
              correlationId: final.correlationId,
              member: final.task.member,
              tenantId,
              at: parkedAt,
              ...(question !== undefined ? { question } : {}),
            }
            broadcaster.emit(envelope)
          } catch {
            // best-effort; store is truth
          }
        }
     },
   })

  const { server } = await createAppServer({
    log,
    registry,
    queue,
    sse,
    backend,
    authStore,
    bindHost: config.host,
    corsOrigins: config.corsOrigins,
    providers: availableProviders(config.agenthood),
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, resolve)
  })

  logger.info('daemon online', { host: config.host, port: config.port, version })
  return { server, sse, registry, queue }
}

async function main(): Promise<void> {
  const { runMode, member, task } = parseArgs(process.argv.slice(2))
  const config: DaemonConfig = await loadDaemonConfig()

  try {
    validateConfig(config.agenthood)
  } catch (err) {
    logger.error(friendlyKeyError(err))
    process.exit(1)
  }

  if (runMode) {
    if (!member || !task) {
      console.error('Usage: atlaslink --run <member> "<task>"')
      process.exit(1)
    }
    const ok = await runOnce({ config: config.agenthood, member, task })
    process.exit(ok ? 0 : 1)
  }

  const { server, sse } = await listen(config)

  const shutdown = (signal: string): void => {
    logger.info('shutdown signal', { signal })
    sse.shutdown()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

// Only boot the daemon when executed directly (e.g. `tsx src/server.ts`), never
// when imported by tests.
if (process.argv[1] && new URL(`file://${resolve(process.argv[1])}`).href === import.meta.url) {
  main().catch((err) => {
    logger.error('startup failed', { error: err instanceof Error ? err.message : String(err) })
    process.exit(1)
  })
}