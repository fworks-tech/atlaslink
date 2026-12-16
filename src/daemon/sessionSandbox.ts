import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { LLMConfig } from 'agenthood/dist/llm/types.js'
// Agenthood 4.5.0 does not export its tool vocabulary; containment must replace
// the reader before MemberAgent constructs the model-facing tool list.
import { TOOL_VOCABULARY } from '../../node_modules/agenthood/dist/members/toolVocabulary.js'
import { assertNoMetadataLinks, ensureWorkspace, resolveAllowedRepoPath, workspacePathFor, workspaceRootFor } from '../workspace'

function assertDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error(`unsafe session directory: ${path}`)
}

function assertRegularFile(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error(`unsafe session file: ${path}`)
}

function writeRuntimeConfig(root: string, tracePath?: string): void {
  const dir = join(root, '.agenthood')
  assertDirectory(dir)
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'config.json')
  assertRegularFile(configPath)
  writeFileSync(configPath, `${JSON.stringify({
    observability: {
      ...(tracePath ? { tracePath } : {}),
      redaction: { enabled: true },
    },
  })}\n`, 'utf8')
}

export function purgeSkillCaches(root: string): void {
  rmSync(join(root, '.agenthood', 'skill-cache'), { recursive: true, force: true })
  rmSync(join(root, '.agenthood', 'skill-output'), { recursive: true, force: true })
}

export const WORKSPACE_WRITE_PROTOCOL = [
  'Workspace file writes are host-mediated.',
  'To create or update a file, emit exactly:',
  '```atlaslink:write path=<path>',
  '<file content>',
  '```',
  'Deliver workspace files only through this fence; direct write tools are disabled.',
].join('\n')

export async function prepareSessionRoot(params: {
  dataDir: string
  tenantId: string
  projectId?: string
  sessionId: string
  tracePath?: string
}): Promise<string> {
  const base = params.projectId !== undefined
    ? workspaceRootFor(params.dataDir)
    : resolve(params.dataDir, 'agent-sessions')
  const binding = params.projectId ?? params.sessionId
  const root = workspacePathFor(base, params.tenantId, binding)
  assertDirectory(base)
  assertDirectory(join(base, params.tenantId))
  assertDirectory(root)
  if (params.projectId !== undefined) await ensureWorkspace(root)
  else mkdirSync(root, { recursive: true })
  assertNoMetadataLinks(root)
  writeRuntimeConfig(root, params.tracePath)
  return root
}

/** API sessions have no OS sandbox, so skill scripts and MCP child processes stay off. Host-mediated HTTP MCP lives only in the REST invocation route (ADR-014 addendum, ADR-016). */
export function sandboxSessionConfig(config: LLMConfig): LLMConfig {
  return {
    ...config,
    interactive: false,
    debug: false,
    sentry: undefined,
    remoteCatalogs: undefined,
    mcpServers: {},
    security: {
      ...config.security,
      sandbox: false,
      trustedAuthors: [],
      autoAllowSkillDirs: false,
    },
  }
}

class ContainedReadFileSkill {
  name = 'read_file'
  description = 'Read the contents of a file at the given path'
  inputSchema = {
    type: 'object',
    properties: { path: { type: 'string', description: 'Path to the file to read' } },
    required: ['path'],
  }

  async execute(input: unknown, context: { project: { localPath: string } }): Promise<{ success: boolean; output: string; error?: string }> {
    const path = (input as { path?: unknown } | null)?.path
    if (typeof path !== 'string') return { success: false, output: '', error: 'path must be a string' }
    try {
      const target = resolveAllowedRepoPath(context.project.localPath, path)
      return { success: true, output: await readFile(target, 'utf8') }
    } catch (err) {
      return { success: false, output: '', error: err instanceof Error ? err.message : String(err) }
    }
  }
}

interface ContainableMember {
  permissionProfile: string
  tools: string[]
  declaredTools?: string[]
  canDelegate?: boolean
}

export function lockdownAgenthood(app: {
  ctx?: {
    skillsCatalog?: string
    skillManifests?: { clear(): void }
    skillAllowlist?: Set<string>
    skillAllowedTools?: (name: string) => string[] | undefined
  }
  members?: { list(): ContainableMember[] }
}): void {
  TOOL_VOCABULARY['file.read'] = ContainedReadFileSkill as unknown as typeof TOOL_VOCABULARY['file.read']
  if (app.ctx) {
    app.ctx.skillsCatalog = undefined
    app.ctx.skillManifests?.clear()
    app.ctx.skillAllowlist?.clear()
    app.ctx.skillAllowedTools = () => []
  }
  for (const member of app.members?.list() ?? []) {
    member.permissionProfile = 'restricted'
    member.tools = ['file.read', 'code.explain']
    member.declaredTools = undefined
    member.canDelegate = false
  }
}
