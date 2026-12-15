import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { SessionBackend } from '../session/sessionBackend'
import { canReadProject, canWriteProject } from './projectAcl'
import { tenantBackendForRequest } from './tenant'

type McpTool = { name: string; enabled: boolean; description?: string }
type McpServer = { id: string; name: string; endpoint: string; enabled: boolean; tools: McpTool[]; createdAt: string; updatedAt: string }
type Memory = { id: string; content: string; source: string; agent: string; access: string[]; createdAt: string; updatedAt: string }
type Invocation = { id: string; serverId: string; tool: string; agent: string; status: string; at: string }
export type ProjectContext = { servers: McpServer[]; memories: Memory[]; invocations: Invocation[] }

const empty = (): ProjectContext => ({ servers: [], memories: [], invocations: [] })

// Runtime body validation: the TS Body generics never check a wire request,
// so every body-bearing route declares a schema (additionalProperties:false
// also keeps client-supplied server-owned fields like `id` out of the file).
const nonBlank = { type: 'string', minLength: 1, pattern: '\\S' }
const toolsSchema = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'enabled'],
    properties: { name: { type: 'string', minLength: 1 }, enabled: { type: 'boolean' }, description: { type: 'string' } },
  },
}
const accessSchema = { type: 'array', items: { type: 'string' } }
const bodySchema = (required: string[], properties: Record<string, unknown>) => ({
  body: { type: 'object', additionalProperties: false, required, properties },
})

export function registerContextRoutes(app: FastifyInstance, deps: { backend: SessionBackend; dataDir: string }): void {
  const fileFor = (tenantId: string, projectId: string) => join(deps.dataDir, 'project-context', tenantId, `${projectId}.json`)
  async function load(tenantId: string, projectId: string): Promise<ProjectContext> {
    let raw: string
    try {
      raw = await readFile(fileFor(tenantId, projectId), 'utf8')
    } catch (err) {
      // only a missing file means "no context yet" — a read failure or corrupt
      // JSON must surface, never become an empty context the next save overwrites
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty()
      throw err
    }
    const parsed = JSON.parse(raw) as Partial<ProjectContext>
    for (const key of ['servers', 'memories', 'invocations'] as const) {
      if (parsed[key] !== undefined && !Array.isArray(parsed[key])) throw new Error(`corrupt project context: ${key} is not an array`)
    }
    return { ...empty(), ...parsed }
  }
  async function save(tenantId: string, projectId: string, value: ProjectContext): Promise<void> {
    const file = fileFor(tenantId, projectId)
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
    await rename(tmp, file)
  }
  // Serializing only the save would still let two tabs load the same snapshot
  // and the second save silently replace the first accepted mutation, so the
  // whole load–modify–save cycle runs inside a per-project chain.
  const chains = new Map<string, Promise<void>>()
  function serialize<T>(tenantId: string, projectId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${tenantId}:${projectId}`
    const run = (chains.get(key) ?? Promise.resolve()).then(fn)
    chains.set(key, run.then(() => undefined, () => undefined))
    return run
  }
  type Authorized = { tenantId: string } | { code: number; error: string }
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
    return { tenantId: tenant.tenantId! }
  }

  app.get<{ Params: { projectId: string } }>('/projects/:projectId/context', async (request, reply) => {
    const auth = await authorize(request, request.params.projectId)
    if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
    return reply.send({ ok: true, context: await load(auth.tenantId, request.params.projectId) })
  })
  app.post<{ Params: { projectId: string }; Body: { name: string; endpoint: string; tools?: McpTool[] } }>(
    '/projects/:projectId/mcp-servers',
    { schema: bodySchema(['name', 'endpoint'], { name: nonBlank, endpoint: nonBlank, tools: toolsSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const server = await serialize(auth.tenantId, request.params.projectId, async () => {
        const now = new Date().toISOString()
        const context = await load(auth.tenantId, request.params.projectId)
        const created: McpServer = { id: randomUUID(), name: request.body.name.trim(), endpoint: request.body.endpoint.trim(), enabled: true, tools: request.body.tools ?? [], createdAt: now, updatedAt: now }
        context.servers.push(created)
        await save(auth.tenantId, request.params.projectId, context)
        return created
      })
      return reply.code(201).send({ ok: true, server })
    }
  )
  app.patch<{ Params: { projectId: string; serverId: string }; Body: { enabled?: boolean; tools?: McpTool[] } }>(
    '/projects/:projectId/mcp-servers/:serverId',
    { schema: bodySchema([], { enabled: { type: 'boolean' }, tools: toolsSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const server = await serialize(auth.tenantId, request.params.projectId, async () => {
        const context = await load(auth.tenantId, request.params.projectId)
        const found = context.servers.find((item) => item.id === request.params.serverId)
        if (!found) return null
        if (request.body.enabled !== undefined) found.enabled = request.body.enabled
        if (request.body.tools) found.tools = request.body.tools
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
  app.post<{ Params: { projectId: string }; Body: { content: string; source: string; agent: string; access: string[] } }>(
    '/projects/:projectId/memories',
    { schema: bodySchema(['content', 'source', 'agent', 'access'], { content: nonBlank, source: nonBlank, agent: nonBlank, access: accessSchema }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const memory = await serialize(auth.tenantId, request.params.projectId, async () => {
        const now = new Date().toISOString()
        const context = await load(auth.tenantId, request.params.projectId)
        const created: Memory = { id: randomUUID(), content: request.body.content.trim(), source: request.body.source.trim(), agent: request.body.agent.trim(), access: request.body.access, createdAt: now, updatedAt: now }
        context.memories.push(created)
        await save(auth.tenantId, request.params.projectId, context)
        return created
      })
      return reply.code(201).send({ ok: true, memory })
    }
  )
  app.patch<{ Params: { projectId: string; memoryId: string }; Body: Partial<Pick<Memory, 'content' | 'source' | 'agent' | 'access'>> }>(
    '/projects/:projectId/memories/:memoryId',
    { schema: bodySchema([], { content: { type: 'string' }, source: { type: 'string' }, agent: { type: 'string' }, access: accessSchema }) },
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
  app.post<{ Params: { projectId: string }; Body: { serverId: string; tool: string; agent: string; status: string } }>(
    '/projects/:projectId/mcp-invocations',
    { schema: bodySchema(['serverId', 'tool', 'agent', 'status'], { serverId: nonBlank, tool: nonBlank, agent: nonBlank, status: nonBlank }) },
    async (request, reply) => {
      const auth = await authorize(request, request.params.projectId, true)
      if ('error' in auth) return reply.code(auth.code).send({ ok: false, error: auth.error })
      const invocation = await serialize(auth.tenantId, request.params.projectId, async () => {
        const context = await load(auth.tenantId, request.params.projectId)
        const created: Invocation = { id: randomUUID(), serverId: request.body.serverId, tool: request.body.tool, agent: request.body.agent, status: request.body.status, at: new Date().toISOString() }
        context.invocations.unshift(created)
        context.invocations = context.invocations.slice(0, 200)
        await save(auth.tenantId, request.params.projectId, context)
        return created
      })
      return reply.code(201).send({ ok: true, invocation })
    }
  )
}
