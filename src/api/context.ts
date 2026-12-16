import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { SessionBackend } from '../session/sessionBackend'
import { canReadProject, canWriteProject } from './projectAcl'
import { tenantBackendForRequest } from './tenant'
import {
  MEMORY_KINDS,
  agentAllowed,
  loadContext,
  sanitizeInvocationError,
  saveContext,
  serializeContext,
  type Invocation,
  type McpServer,
  type McpTool,
  type Memory,
  type MemoryKind,
  type ProjectContext,
} from '../context/store'
import { assertSafeMcpEndpoint, callMcpTool, listMcpTools } from '../context/mcpClient'

// Runtime body validation: the TS Body generics never check a wire request,
// so every body-bearing route declares a schema (additionalProperties:false
// also keeps client-supplied server-owned fields like `id` out of the file).
const nonBlank = { type: 'string', minLength: 1, pattern: '\\S' }
const agentsSchema = { type: 'array', items: { type: 'string', minLength: 1 } }
const toolsSchema = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'enabled'],
    properties: { name: { type: 'string', minLength: 1 }, enabled: { type: 'boolean' }, description: { type: 'string' }, agents: agentsSchema },
  },
}
const accessSchema = { type: 'array', items: { type: 'string' } }
const bodySchema = (required: string[], properties: Record<string, unknown>) => ({
  body: { type: 'object', additionalProperties: false, required, properties },
})
const secretEnvSchema = { type: 'string', pattern: '^([A-Za-z_][A-Za-z0-9_]*)?$' }

/**
 * A project editor must not aim any daemon env var at a tenant-chosen
 * endpoint: only names the operator allowlisted (ATLASLINK_MCP_SECRET_ENVS)
 * or namespaced under ATLASLINK_MCP_SECRET_ may be referenced.
 */
function secretEnvAllowed(name: string): boolean {
  if (name === 'ATLASLINK_MCP_SECRET_ENVS') return false
  if (name.startsWith('ATLASLINK_MCP_SECRET_') && name.length > 'ATLASLINK_MCP_SECRET_'.length) return true
  const list = (process.env.ATLASLINK_MCP_SECRET_ENVS ?? '').split(',').map((v) => v.trim()).filter(Boolean)
  return list.includes(name)
}

function resolveSecret(server: McpServer): string | undefined {
  return server.secretEnv ? process.env[server.secretEnv] : undefined
}

/** Denial reason for an invocation, or null when the call may proceed. */
function denialFor(server: McpServer, tool: string, agent: string): string | null {
  if (server.secretEnv && !secretEnvAllowed(server.secretEnv)) return 'secretEnv is not in the operator allowlist'
  const toolEntry = server.tools.find((item) => item.name === tool)
  if (!server.enabled) return 'MCP server is disabled'
  if (!toolEntry) return 'unknown MCP tool'
  if (!toolEntry.enabled) return 'MCP tool is disabled'
  if (!agentAllowed(server.agents, agent)) return `agent ${agent} may not use this server`
  if (!agentAllowed(toolEntry.agents, agent)) return `agent ${agent} may not use this tool`
  return null
}

export function registerContextRoutes(app: FastifyInstance, deps: { backend: SessionBackend; dataDir: string }): void {
  const load = (tenantId: string, projectId: string) => loadContext(deps.dataDir, tenantId, projectId)
  const save = (tenantId: string, projectId: string, value: ProjectContext) => saveContext(deps.dataDir, tenantId, projectId, value)
  const serialize = <T>(tenantId: string, projectId: string, fn: () => Promise<T>) => serializeContext(deps.dataDir, tenantId, projectId, fn)

  type Authorized = { tenantId: string; userId?: string; backend: SessionBackend } | { code: number; error: string }
  async function authorize(request: FastifyRequest, projectId: string, write = false): Promise<Authorized> {
    // deps.backend is default-tenant scoped; project and membership checks
    // must run against the caller's tenant backend or another tenant's JWT
    // could read/write a default-tenant project through the legacy ACL
    const tenant = tenantBackendForRequest(request, deps.backend)
    if (tenant.error) return { code: 400, error: tenant.error }
    const project = await tenant.backend.getProject(projectId)
    if (!project) return { code: 404, error: 'unknown project' }
    // optional userId: unauthenticated loopback mode has no request.auth and
    // the ACL helpers already treat that as the legacy owner
    const allowed = write
      ? await canWriteProject(tenant.backend, projectId, request.auth?.userId)
      : await canReadProject(tenant.backend, projectId, request.auth?.userId)
    if (!allowed) return { code: 404, error: 'unknown project' }
    return { tenantId: tenant.tenantId!, userId: request.auth?.userId, backend: tenant.backend }
  }

  app.get<{ Params: { projectId: string } }>('/projects/:projectId/context', async (request, reply) => {
    const auth = await authorize(request, request.params.projectId)
    if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
    return reply.send({ ok: true, context: await load(auth.tenantId, request.params.projectId) })
  })
  app.post<{ Params: { projectId: string }; Body: { name: string; endpoint: string; secretEnv?: string; agents?: string[]; tools?: McpTool[] } }>(
    '/projects/:projectId/mcp-servers',
    { schema: bodySchema(['name', 'endpoint'], { name: nonBlank, endpoint: nonBlank, secretEnv: secretEnvSchema, agents: agentsSchema, tools: toolsSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      if (request.body.secretEnv && !secretEnvAllowed(request.body.secretEnv)) {
        return reply.code(400).send({ ok: false, error: 'secretEnv is not in the operator allowlist' })
      }
      try {
        assertSafeMcpEndpoint(request.body.endpoint.trim())
      } catch (err) {
        return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'invalid MCP endpoint' })
      }
      // Discover the server's tools when the caller did not declare any, so a
      // panel-created server is invocable without hand-writing tool names.
      // Best effort: an unreachable endpoint still saves the record.
      let discovered: McpTool[] | undefined
      if (!request.body.tools || request.body.tools.length === 0) {
        const secretValue = request.body.secretEnv ? process.env[request.body.secretEnv] : undefined
        discovered = await listMcpTools(request.body.endpoint.trim(), secretValue)
          .then((tools) => tools.map((tool) => ({ name: tool.name, enabled: true, ...(tool.description ? { description: tool.description } : {}) })))
          .catch(() => undefined)
      }
      const server = await serialize(auth.tenantId, request.params.projectId, async () => {
        const now = new Date().toISOString()
        const context = await load(auth.tenantId, request.params.projectId)
        const created: McpServer = { id: randomUUID(), name: request.body.name.trim(), endpoint: request.body.endpoint.trim(), ...(request.body.secretEnv ? { secretEnv: request.body.secretEnv } : {}), ...(request.body.agents ? { agents: request.body.agents } : {}), enabled: true, tools: request.body.tools?.length ? request.body.tools : (discovered ?? []), createdAt: now, updatedAt: now }
        context.servers.push(created)
        await save(auth.tenantId, request.params.projectId, context)
        return created
      })
      return reply.code(201).send({ ok: true, server })
    }
  )
  app.patch<{ Params: { projectId: string; serverId: string }; Body: { enabled?: boolean; tools?: McpTool[]; agents?: string[]; secretEnv?: string } }>(
    '/projects/:projectId/mcp-servers/:serverId',
    { schema: bodySchema([], { enabled: { type: 'boolean' }, tools: toolsSchema, agents: agentsSchema, secretEnv: secretEnvSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      if (request.body.secretEnv && !secretEnvAllowed(request.body.secretEnv)) {
        return reply.code(400).send({ ok: false, error: 'secretEnv is not in the operator allowlist' })
      }
      const server = await serialize(auth.tenantId, request.params.projectId, async () => {
        const context = await load(auth.tenantId, request.params.projectId)
        const found = context.servers.find((item) => item.id === request.params.serverId)
        if (!found) return null
        if (request.body.enabled !== undefined) found.enabled = request.body.enabled
        if (request.body.tools) found.tools = request.body.tools
        if (request.body.agents !== undefined) found.agents = request.body.agents
        if (request.body.secretEnv !== undefined) found.secretEnv = request.body.secretEnv || undefined
        found.updatedAt = new Date().toISOString()
        await save(auth.tenantId, request.params.projectId, context)
        return found
      })
      if (!server) return reply.code(404).send({ ok: false, error: 'unknown MCP server' })
      return reply.send({ ok: true, server })
    }
  )
  app.delete<{ Params: { projectId: string; serverId: string } }>('/projects/:projectId/mcp-servers/:serverId', async (request, reply) => {
    const auth = await authorize(request, request.params.projectId, true)
    if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
    const removed = await serialize(auth.tenantId, request.params.projectId, async () => {
      const context = await load(auth.tenantId, request.params.projectId)
      const before = context.servers.length
      context.servers = context.servers.filter((item) => item.id !== request.params.serverId)
      if (context.servers.length === before) return false
      await save(auth.tenantId, request.params.projectId, context)
      return true
    })
    if (!removed) return reply.code(404).send({ ok: false, error: 'unknown MCP server' })
    return reply.send({ ok: true })
  })
  app.post<{ Params: { projectId: string }; Body: { content: string; source: string; agent: string; kind?: MemoryKind; access: string[] } }>(
    '/projects/:projectId/memories',
    { schema: bodySchema(['content', 'source', 'agent', 'access'], { content: nonBlank, source: nonBlank, agent: nonBlank, kind: { type: 'string', enum: [...MEMORY_KINDS] }, access: accessSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const memory = await serialize(auth.tenantId, request.params.projectId, async () => {
        const now = new Date().toISOString()
        const context = await load(auth.tenantId, request.params.projectId)
        const created: Memory = { id: randomUUID(), content: request.body.content.trim(), source: request.body.source.trim(), agent: request.body.agent.trim(), kind: request.body.kind ?? 'human', access: request.body.access, useCount: 0, createdAt: now, updatedAt: now }
        context.memories.push(created)
        await save(auth.tenantId, request.params.projectId, context)
        return created
      })
      return reply.code(201).send({ ok: true, memory })
    }
  )
  app.patch<{ Params: { projectId: string; memoryId: string }; Body: Partial<Pick<Memory, 'content' | 'source' | 'agent' | 'kind' | 'access'>> }>(
    '/projects/:projectId/memories/:memoryId',
    { schema: bodySchema([], { content: { type: 'string' }, source: { type: 'string' }, agent: { type: 'string' }, kind: { type: 'string', enum: [...MEMORY_KINDS] }, access: accessSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const memory = await serialize(auth.tenantId, request.params.projectId, async () => {
        const context = await load(auth.tenantId, request.params.projectId)
        const found = context.memories.find((item) => item.id === request.params.memoryId)
        if (!found) return null
        if (request.body.content !== undefined) found.content = request.body.content
        if (request.body.source !== undefined) found.source = request.body.source
        if (request.body.agent !== undefined) found.agent = request.body.agent
        if (request.body.kind !== undefined) found.kind = request.body.kind
        if (request.body.access !== undefined) found.access = request.body.access
        found.updatedAt = new Date().toISOString()
        await save(auth.tenantId, request.params.projectId, context)
        return found
      })
      if (!memory) return reply.code(404).send({ ok: false, error: 'unknown memory' })
      return reply.send({ ok: true, memory })
    }
  )
  app.delete<{ Params: { projectId: string; memoryId: string } }>('/projects/:projectId/memories/:memoryId', async (request, reply) => {
    const auth = await authorize(request, request.params.projectId, true)
    if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
    const removed = await serialize(auth.tenantId, request.params.projectId, async () => {
      const context = await load(auth.tenantId, request.params.projectId)
      const before = context.memories.length
      context.memories = context.memories.filter((item) => item.id !== request.params.memoryId)
      if (before === context.memories.length) return false
      await save(auth.tenantId, request.params.projectId, context)
      return true
    })
    if (!removed) return reply.code(404).send({ ok: false, error: 'unknown memory' })
    return reply.send({ ok: true })
  })
  // Real invocation: the server checks enabled/permission state, performs the
  // JSON-RPC tools/call itself, and writes the audit record server-side —
  // the caller cannot forge status, user, duration, or the outcome.
  app.post<{ Params: { projectId: string }; Body: { serverId: string; tool: string; agent: string; sessionId?: string; arguments?: Record<string, unknown> } }>(
    '/projects/:projectId/mcp-invocations',
    { schema: bodySchema(['serverId', 'tool', 'agent', 'sessionId'], { serverId: nonBlank, tool: nonBlank, agent: nonBlank, sessionId: { type: 'string', minLength: 1, maxLength: 200 }, arguments: { type: 'object' } }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const { serverId, tool, sessionId } = request.body
      const args = request.body.arguments ?? {}
      const started = Date.now()
      // The acting agent is derived from the referenced session — a
      // caller-supplied name alone is spoofable against allowlists, so
      // sessionId is required and the session must belong to this project.
      let agent = request.body.agent
      if (sessionId) {
        const session = await auth.backend.get(sessionId).catch(() => null)
        if (session && session.projectId !== request.params.projectId) {
          const invocation: Invocation = { id: randomUUID(), serverId, tool, agent, sessionId, ...(auth.userId ? { userId: auth.userId } : {}), status: 'denied', error: 'session belongs to another project', at: new Date().toISOString() }
          await serialize(auth.tenantId, request.params.projectId, async () => {
            const context = await load(auth.tenantId, request.params.projectId)
            context.invocations.unshift(invocation)
            context.invocations = context.invocations.slice(0, 200)
            await save(auth.tenantId, request.params.projectId, context)
          })
          return reply.code(403).send({ ok: false, error: 'session belongs to another project', invocation })
        }
        if (!session) {
          const invocation: Invocation = { id: randomUUID(), serverId, tool, agent, sessionId, ...(auth.userId ? { userId: auth.userId } : {}), status: 'denied', error: 'unknown session', at: new Date().toISOString() }
          await serialize(auth.tenantId, request.params.projectId, async () => {
            const context = await load(auth.tenantId, request.params.projectId)
            context.invocations.unshift(invocation)
            context.invocations = context.invocations.slice(0, 200)
            await save(auth.tenantId, request.params.projectId, context)
          })
          return reply.code(403).send({ ok: false, error: 'unknown session', invocation })
        }
        agent = session.task.member
      }
      const record = async (status: string, error?: string, durationMs?: number): Promise<Invocation> => {
        const invocation: Invocation = {
          id: randomUUID(), serverId, tool, agent,
          ...(sessionId ? { sessionId } : {}),
          ...(auth.userId ? { userId: auth.userId } : {}),
          status, ...(error ? { error } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
          at: new Date().toISOString(),
        }
        await serialize(auth.tenantId, request.params.projectId, async () => {
          const context = await load(auth.tenantId, request.params.projectId)
          context.invocations.unshift(invocation)
          context.invocations = context.invocations.slice(0, 200)
          await save(auth.tenantId, request.params.projectId, context)
        })
        return invocation
      }
      const context = await load(auth.tenantId, request.params.projectId)
      const server = context.servers.find((item) => item.id === serverId)
      if (!server) {
        const invocation = await record('denied', 'unknown MCP server')
        return reply.code(404).send({ ok: false, error: 'unknown MCP server', invocation })
      }
      const denial = denialFor(server, tool, agent)
      if (denial) {
        const invocation = await record('denied', denial, Date.now() - started)
        return reply.code(403).send({ ok: false, error: denial, invocation })
      }
      const secretValue = resolveSecret(server)
      if (server.secretEnv && !secretValue) {
        const invocation = await record('denied', 'configured secret env var is not set on the server', Date.now() - started)
        return reply.code(403).send({ ok: false, error: 'configured secret env var is not set on the server', invocation })
      }
      try {
        const result = await callMcpTool(server.endpoint, tool, args, secretValue, {
          // Re-check right before tools/call so disabling a tool during the
          // initialize round trip still stops this invocation.
          beforeCall: async () => {
            const fresh = await load(auth.tenantId, request.params.projectId)
            const current = fresh.servers.find((item) => item.id === serverId)
            const reason = !current ? 'unknown MCP server' : denialFor(current, tool, agent)
            if (reason) throw Object.assign(new Error(reason), { denied: true })
          },
        })
        const invocation = await record('ok', undefined, Date.now() - started)
        return reply.send({ ok: true, invocation, result })
      } catch (err) {
        if ((err as { denied?: boolean }).denied) {
          const reason = err instanceof Error ? err.message : 'denied'
          const invocation = await record('denied', reason, Date.now() - started)
          return reply.code(403).send({ ok: false, error: reason, invocation })
        }
        const message = sanitizeInvocationError(err instanceof Error ? err.message : 'MCP call failed', secretValue)
        const invocation = await record('error', message, Date.now() - started)
        return reply.code(502).send({ ok: false, error: message, invocation })
      }
    }
  )
}
