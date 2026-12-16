import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export type McpTool = { name: string; enabled: boolean; description?: string; agents?: string[] }
export type McpServer = { id: string; name: string; endpoint: string; secretEnv?: string; agents?: string[]; enabled: boolean; tools: McpTool[]; createdAt: string; updatedAt: string }
export const MEMORY_KINDS = ['human', 'agent', 'decision', 'session'] as const
export type MemoryKind = typeof MEMORY_KINDS[number]
export type Memory = { id: string; content: string; source: string; agent: string; kind: MemoryKind; access: string[]; useCount: number; lastUsedAt?: string; lastSessionId?: string; createdAt: string; updatedAt: string }
export type Invocation = { id: string; serverId: string; tool: string; agent: string; sessionId?: string; userId?: string; status: string; durationMs?: number; error?: string; at: string }
export type ProjectContext = { servers: McpServer[]; memories: Memory[]; invocations: Invocation[] }

const emptyContext = (): ProjectContext => ({ servers: [], memories: [], invocations: [] })

function contextFileFor(dataDir: string, tenantId: string, projectId: string): string {
  return join(dataDir, 'project-context', tenantId, `${projectId}.json`)
}

export async function loadContext(dataDir: string, tenantId: string, projectId: string): Promise<ProjectContext> {
  let raw: string
  try {
    raw = await readFile(contextFileFor(dataDir, tenantId, projectId), 'utf8')
  } catch (err) {
    // only a missing file means "no context yet" — a read failure or corrupt
    // JSON must surface, never become an empty context the next save overwrites
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyContext()
    throw err
  }
  const parsed = JSON.parse(raw) as Partial<ProjectContext>
  for (const key of ['servers', 'memories', 'invocations'] as const) {
    if (parsed[key] !== undefined && !Array.isArray(parsed[key])) throw new Error(`corrupt project context: ${key} is not an array`)
  }
  const context = { ...emptyContext(), ...parsed }
  // files written before usage tracking existed have no useCount/kind
  for (const memory of context.memories) {
    memory.useCount = typeof memory.useCount === 'number' ? memory.useCount : 0
    memory.kind = memory.kind ?? 'human'
  }
  return context
}

export async function saveContext(dataDir: string, tenantId: string, projectId: string, value: ProjectContext): Promise<void> {
  const file = contextFileFor(dataDir, tenantId, projectId)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await rename(tmp, file)
}

// Serializing only the save would still let two writers load the same snapshot
// and the second save silently replace the first accepted mutation, so the
// whole load–modify–save cycle runs inside a per-project chain.
const chains = new Map<string, Promise<void>>()
export function serializeContext<T>(dataDir: string, tenantId: string, projectId: string, fn: () => Promise<T>): Promise<T> {
  const key = `${dataDir}:${tenantId}:${projectId}`
  const run = (chains.get(key) ?? Promise.resolve()).then(fn)
  chains.set(key, run.then(() => undefined, () => undefined))
  return run
}

/** An empty or `all` allowlist means every agent; otherwise the member must be listed. */
export function agentAllowed(allowlist: string[] | undefined, member: string): boolean {
  return !allowlist || allowlist.length === 0 || allowlist.includes('all') || allowlist.includes(member)
}

export function authorizedMemories(context: ProjectContext, member: string): Memory[] {
  return context.memories.filter((memory) => agentAllowed(memory.access, member))
}

/** Authorized when any of the given names (custom agent and its base member) is allowed. */
export function authorizedMemoriesForNames(context: ProjectContext, members: string[]): Memory[] {
  return context.memories.filter((memory) => members.some((member) => agentAllowed(memory.access, member)))
}

/** Memory-usage bookkeeping for memories injected into a run's prompt. */
export async function recordMemoryUsage(
  dataDir: string,
  tenantId: string,
  projectId: string,
  memoryIds: string[],
  sessionId: string
): Promise<void> {
  if (memoryIds.length === 0) return
  await serializeContext(dataDir, tenantId, projectId, async () => {
    const context = await loadContext(dataDir, tenantId, projectId)
    const at = new Date().toISOString()
    for (const memory of context.memories) {
      if (!memoryIds.includes(memory.id)) continue
      memory.useCount = (memory.useCount ?? 0) + 1
      memory.lastUsedAt = at
      memory.lastSessionId = sessionId
    }
    await saveContext(dataDir, tenantId, projectId, context)
  })
}

export function sanitizeInvocationError(raw: string, secretValue?: string): string {
  let text = raw
  if (secretValue) {
    text = text.split(secretValue).join('[redacted]')
    const encoded = encodeURIComponent(secretValue)
    if (encoded !== secretValue) text = text.split(encoded).join('[redacted]')
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 300)
}
