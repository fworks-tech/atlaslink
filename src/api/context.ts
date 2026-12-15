import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { SessionBackend } from '../session/sessionBackend'
import { canReadProject, canWriteProject } from './projectAcl'

type McpTool = { name: string; enabled: boolean; description?: string }
type McpServer = { id: string; name: string; endpoint: string; enabled: boolean; tools: McpTool[]; createdAt: string; updatedAt: string }
type Memory = { id: string; content: string; source: string; agent: string; access: string[]; createdAt: string; updatedAt: string }
type Invocation = { id: string; serverId: string; tool: string; agent: string; status: string; at: string }
export type ProjectContext = { servers: McpServer[]; memories: Memory[]; invocations: Invocation[] }

const empty = (): ProjectContext => ({ servers: [], memories: [], invocations: [] })

export function registerContextRoutes(app: FastifyInstance, deps: { backend: SessionBackend; dataDir: string }): void {
  const fileFor = (projectId: string) => join(deps.dataDir, 'project-context', `${projectId}.json`)
  async function load(projectId: string): Promise<ProjectContext> {
    try { return { ...empty(), ...(JSON.parse(await readFile(fileFor(projectId), 'utf8')) as ProjectContext) } } catch { return empty() }
  }
  async function save(projectId: string, value: ProjectContext): Promise<void> {
    const file = fileFor(projectId); await mkdir(dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8'); await rename(tmp, file)
  }
  async function allowed(request: { auth?: { userId?: string } }, projectId: string, write = false): Promise<boolean> {
    const project = await deps.backend.getProject(projectId); if (!project || !request.auth?.userId) return false
    return write ? canWriteProject(deps.backend, projectId, request.auth.userId) : canReadProject(deps.backend, projectId, request.auth.userId)
  }

  app.get<{ Params: { projectId: string } }>('/projects/:projectId/context', async (request, reply) => {
    if (!await allowed(request, request.params.projectId)) return reply.code(404).send({ ok: false, error: 'unknown project' })
    return reply.send({ ok: true, context: await load(request.params.projectId) })
  })
  app.post<{ Params: { projectId: string }; Body: { name: string; endpoint: string; tools?: McpTool[] } }>('/projects/:projectId/mcp-servers', async (request, reply) => {
    if (!await allowed(request, request.params.projectId, true)) return reply.code(404).send({ ok: false, error: 'unknown project' })
    const now = new Date().toISOString(); const context = await load(request.params.projectId)
    const server: McpServer = { id: randomUUID(), name: request.body.name.trim(), endpoint: request.body.endpoint.trim(), enabled: true, tools: request.body.tools ?? [], createdAt: now, updatedAt: now }
    context.servers.push(server); await save(request.params.projectId, context); return reply.code(201).send({ ok: true, server })
  })
  app.patch<{ Params: { projectId: string; serverId: string }; Body: { enabled?: boolean; tools?: McpTool[] } }>('/projects/:projectId/mcp-servers/:serverId', async (request, reply) => {
    if (!await allowed(request, request.params.projectId, true)) return reply.code(404).send({ ok: false, error: 'unknown project' })
    const context = await load(request.params.projectId); const server = context.servers.find((item) => item.id === request.params.serverId)
    if (!server) return reply.code(404).send({ ok: false, error: 'unknown MCP server' }); if (request.body.enabled !== undefined) server.enabled = request.body.enabled; if (request.body.tools) server.tools = request.body.tools; server.updatedAt = new Date().toISOString(); await save(request.params.projectId, context); return reply.send({ ok: true, server })
  })
  app.delete<{ Params: { projectId: string; serverId: string } }>('/projects/:projectId/mcp-servers/:serverId', async (request, reply) => {
    if (!await allowed(request, request.params.projectId, true)) return reply.code(404).send({ ok: false, error: 'unknown project' }); const context = await load(request.params.projectId); const before = context.servers.length; context.servers = context.servers.filter((item) => item.id !== request.params.serverId); if (context.servers.length === before) return reply.code(404).send({ ok: false, error: 'unknown MCP server' }); await save(request.params.projectId, context); return reply.send({ ok: true })
  })
  app.post<{ Params: { projectId: string }; Body: { content: string; source: string; agent: string; access: string[] } }>('/projects/:projectId/memories', async (request, reply) => {
    if (!await allowed(request, request.params.projectId, true)) return reply.code(404).send({ ok: false, error: 'unknown project' }); const now = new Date().toISOString(); const context = await load(request.params.projectId); const memory: Memory = { id: randomUUID(), content: request.body.content.trim(), source: request.body.source.trim(), agent: request.body.agent.trim(), access: request.body.access ?? [], createdAt: now, updatedAt: now }; context.memories.push(memory); await save(request.params.projectId, context); return reply.code(201).send({ ok: true, memory })
  })
  app.patch<{ Params: { projectId: string; memoryId: string }; Body: Partial<Pick<Memory, 'content' | 'source' | 'agent' | 'access'>> }>('/projects/:projectId/memories/:memoryId', async (request, reply) => {
    if (!await allowed(request, request.params.projectId, true)) return reply.code(404).send({ ok: false, error: 'unknown project' }); const context = await load(request.params.projectId); const memory = context.memories.find((item) => item.id === request.params.memoryId); if (!memory) return reply.code(404).send({ ok: false, error: 'unknown memory' }); Object.assign(memory, request.body, { updatedAt: new Date().toISOString() }); await save(request.params.projectId, context); return reply.send({ ok: true, memory })
  })
  app.delete<{ Params: { projectId: string; memoryId: string } }>('/projects/:projectId/memories/:memoryId', async (request, reply) => {
    if (!await allowed(request, request.params.projectId, true)) return reply.code(404).send({ ok: false, error: 'unknown project' }); const context = await load(request.params.projectId); const before = context.memories.length; context.memories = context.memories.filter((item) => item.id !== request.params.memoryId); if (before === context.memories.length) return reply.code(404).send({ ok: false, error: 'unknown memory' }); await save(request.params.projectId, context); return reply.send({ ok: true })
  })
  app.post<{ Params: { projectId: string }; Body: Omit<Invocation, 'id' | 'at'> }>('/projects/:projectId/mcp-invocations', async (request, reply) => {
    if (!await allowed(request, request.params.projectId, true)) return reply.code(404).send({ ok: false, error: 'unknown project' }); const context = await load(request.params.projectId); const invocation = { ...request.body, id: randomUUID(), at: new Date().toISOString() }; context.invocations.unshift(invocation); context.invocations = context.invocations.slice(0, 200); await save(request.params.projectId, context); return reply.code(201).send({ ok: true, invocation })
  })
}
