import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { SessionBackend } from '../session/sessionBackend'
import { canReadProject, canWriteProject } from './projectAcl'
import { tenantBackendForRequest } from './tenant'
import {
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

export type { Invocation, McpServer, McpTool, Memory, MemoryKind, ProjectContext } from '../context/store'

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

const MCP_CALL_TIMEOUT_MS = 15_000

/** One JSON-RPC round trip against a streamable-HTTP MCP server. */
async function mcpRpc(endpoint: string, headers: Record<string, string>, sessionId: string | undefined, payload: unknown): Promise<{ data: unknown; sessionId?: string }> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(MCP_CALL_TIMEOUT_MS),
  })
  const nextSession = res.headers.get('mcp-session-id') ?? undefined
  const text = await res.text()
  if (!res.ok) throw new Error(`MCP server responded ${res.status}: ${text.slice(0, 200)}`)
  const json = (contentType: string) => {
    try { return JSON.parse(text) as Record<string, unknown> } catch { return null }
  }
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    let data: unknown = null
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue
      try { data = JSON.parse(line.slice(5).trim()) } catch { /* keep scanning */ }
    }
    return { data, sessionId: nextSession }
  }
  return { data: json(res.headers.get('content-type') ?? ''), sessionId: nextSession }
}

async function callMcpTool(server: McpServer, tool: string, args: Record<string, unknown>, secretValue?: string): Promise<unknown> {
  const headers: Record<string, string> = {}
  if (secretValue) headers.authorization = `Bearer ${secretValue}`
  const init = await mcpRpc(server.endpoint, headers, undefined, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'atlaslink', version: '1.0.0' } },
  })
  if ((init.data as { error?: unknown } | null)?.error) throw new Error(`MCP initialize failed: ${JSON.stringify((init.data as { error: unknown }).error)}`)
  if (init.sessionId) {
    await mcpRpc(server.endpoint, headers, init.sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => undefined)
  }
  const called = await mcpRpc(server.endpoint, headers, init.sessionId, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args },
  })
  const payload = called.data as { result?: unknown; error?: { message?: string } } | null
  if (payload?.error) throw new Error(payload.error.message ?? 'MCP tool call failed')
  return payload?.result ?? null
}

export function registerContextRoutes(app: FastifyInstance, deps: { backend: SessionBackend; dataDir: string }): void {
  const load = (tenantId: string, projectId: string) => loadContext(deps.dataDir, tenantId, projectId)
  const save = (tenantId: string, projectId: string, value: ProjectContext) => saveContext(deps.dataDir, tenantId, projectId, value)
  const serialize = <T>(tenantId: string, projectId: string, fn: () => Promise<T>) => serializeContext(deps.dataDir, tenantId, projectId, fn)

  type Authorized = { tenantId: string; userId?: string } | { code: number; error: string }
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
    return { tenantId: tenant.tenantId!, userId: request.auth?.userId }
  }

  app.get<{ Params: { projectId: string } }>('/projects/:projectId/context', async (request, reply) => {
    const auth = await authorize(request, request.params.projectId)
    if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
    return reply.send({ ok: true, context: await load(auth.tenantId, request.params.projectId) })
  })
  app.post<{ Params: { projectId: string }; Body: { name: string; endpoint: string; secretEnv?: string; agents?: string[]; tools?: McpTool[] } }>(
    '/projects/:projectId/mcp-servers',
    { schema: bodySchema(['name', 'endpoint'], { name: nonBlank, endpoint: nonBlank, secretEnv: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$' }, agents: agentsSchema, tools: toolsSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const server = await serialize(auth.tenantId, request.params.projectId, async () => {
        const now = new Date().toISOString()
        const context = await load(auth.tenantId, request.params.projectId)
        const created: McpServer = { id: randomUUID(), name: request.body.name.trim(), endpoint: request.body.endpoint.trim(), ...(request.body.secretEnv ? { secretEnv: request.body.secretEnv } : {}), ...(request.body.agents ? { agents: request.body.agents } : {}), enabled: true, tools: request.body.tools ?? [], createdAt: now, updatedAt: now }
        context.servers.push(created)
        await save(auth.tenantId, request.params.projectId, context)
        return created
      })
      return reply.code(201).send({ ok: true, server })
    }
  )
  app.patch<{ Params: { projectId: string; serverId: string }; Body: { enabled?: boolean; tools?: McpTool[]; agents?: string[]; secretEnv?: string } }>(
    '/projects/:projectId/mcp-servers/:serverId',
    { schema: bodySchema([], { enabled: { type: 'boolean' }, tools: toolsSchema, agents: agentsSchema, secretEnv: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$' } }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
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
    { schema: bodySchema(['content', 'source', 'agent', 'access'], { content: nonBlank, source: nonBlank, agent: nonBlank, kind: { type: 'string', enum: ['human', 'agent', 'decision', 'session'] }, access: accessSchema }) },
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
    { schema: bodySchema([], { content: { type: 'string' }, source: { type: 'string' }, agent: { type: 'string' }, kind: { type: 'string', enum: ['human', 'agent', 'decision', 'session'] }, access: accessSchema }) },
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
    { schema: bodySchema(['serverId', 'tool', 'agent'], { serverId: nonBlank, tool: nonBlank, agent: nonBlank, sessionId: { type: 'string', maxLength: 200 }, arguments: { type: 'object' } }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const { serverId, tool, agent, sessionId } = request.body
      const args = request.body.arguments ?? {}
      const started = Date.now()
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
      const toolEntry = server.tools.find((item) => item.name === tool)
      const denial = !server.enabled ? 'MCP server is disabled'
        : !toolEntry ? 'unknown MCP tool'
        : !toolEntry.enabled ? 'MCP tool is disabled'
        : !agentAllowed(server.agents, agent) ? `agent ${agent} may not use this server`
        : !agentAllowed(toolEntry.agents, agent) ? `agent ${agent} may not use this tool`
        : null
      if (denial) {
        const invocation = await record('denied', denial, Date.now() - started)
        return reply.code(403).send({ ok: false, error: denial, invocation })
      }
      const secretValue = server.secretEnv ? process.env[server.secretEnv] : undefined
      try {
        const result = await callMcpTool(server, tool, args, secretValue)
        const invocation = await record('ok', undefined, Date.now() - started)
        return reply.send({ ok: true, invocation, result })
      } catch (err) {
        const message = sanitizeInvocationError(err instanceof Error ? err.message : 'MCP call failed', secretValue)
        const invocation = await record('error', message, Date.now() - started)
        return reply.code(502).send({ ok: false, error: message, invocation })
      }
    }
  )
}
