import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WriteFileSkill } from '../../node_modules/agenthood/dist/tools/project/WriteFileSkill.js'
import { TOOL_VOCABULARY } from '../../node_modules/agenthood/dist/members/toolVocabulary.js'
import { workspacePathFor, workspaceRootFor } from '../workspace'
import { lockdownAgenthood, prepareSessionRoot, sandboxSessionConfig } from './sessionSandbox'

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'atlaslink-session-sandbox-'))
}

test('project sessions execute in their tenant workspace and ignore runtime artifacts', async () => {
  const dir = tempRoot()
  try {
    const root = await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-a', sessionId: 'ses-a' })
    assert.equal(root, workspacePathFor(workspaceRootFor(dir), 'tenant-a', 'proj-a'))
    assert.equal(existsSync(join(root, '.git')), true)
    assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /^\.agenthood\/$/m)

    mkdirSync(join(root, '.agenthood'), { recursive: true })
    writeFileSync(join(root, '.agenthood', 'traces.ndjson'), '{"trace":true}\n')
    assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('project-less sessions get isolated per-session roots instead of the daemon cwd', async () => {
  const dir = tempRoot()
  try {
    const first = await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', sessionId: 'ses-a' })
    const second = await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', sessionId: 'ses-b' })
    assert.equal(first, join(dir, 'agent-sessions', 'tenant-a', 'ses-a'))
    assert.equal(second, join(dir, 'agent-sessions', 'tenant-a', 'ses-b'))
    assert.notEqual(first, second)
    assert.notEqual(first, process.cwd())
    assert.equal(existsSync(first), true)
    assert.equal(existsSync(join(first, '.git')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session roots reject symlink escapes and replace untrusted runtime config', async () => {
  const dir = tempRoot()
  try {
    const outside = join(dir, 'outside')
    mkdirSync(outside, { recursive: true })
    const tenantRoot = join(dir, 'workspaces', 'tenant-a')
    mkdirSync(tenantRoot, { recursive: true })
    symlinkSync(outside, join(tenantRoot, 'proj-link'), 'dir')
    await assert.rejects(
      prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-link', sessionId: 'ses-a' }),
      /unsafe session directory/
    )

    const root = await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-safe', sessionId: 'ses-a' })
    const configPath = join(root, '.agenthood', 'config.json')
    writeFileSync(configPath, JSON.stringify({ observability: { tracePath: join(outside, 'traces.ndjson'), redaction: { enabled: false } } }))
    const tracePath = join(dir, 'host-traces.ndjson')
    await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-safe', sessionId: 'ses-a', tracePath })
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), {
      observability: { tracePath, redaction: { enabled: true } },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session roots reject unsafe tenant and session segments', async () => {
  const dir = tempRoot()
  try {
    await assert.rejects(prepareSessionRoot({ dataDir: dir, tenantId: '..', projectId: 'proj-a', sessionId: 'ses-a' }), /unsafe workspace tenant/)
    await assert.rejects(prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', sessionId: '../escape' }), /unsafe workspace project/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sandbox config disables host escape surfaces without mutating the shared config', () => {
  const shared = {
    provider: 'opencode-go',
    interactive: true,
    debug: true,
    sentry: { dsn: 'https://example.invalid' },
    remoteCatalogs: { sources: [{ url: 'https://example.invalid' }] },
    security: { sandbox: true, trustedAuthors: ['someone'], autoAllowSkillDirs: true },
    skills: { disabled: ['already-disabled'] },
    mcpServers: { filesystem: { command: 'mcp-server' } },
  }
  const sandboxed = sandboxSessionConfig(shared)
  assert.deepEqual(sandboxed.skills?.disabled, ['already-disabled'])
  assert.deepEqual(sandboxed.mcpServers, {})
  assert.equal(sandboxed.interactive, false)
  assert.equal(sandboxed.debug, false)
  assert.equal(sandboxed.sentry, undefined)
  assert.equal(sandboxed.remoteCatalogs, undefined)
  assert.equal(sandboxed.security?.sandbox, false)
  assert.equal(sandboxed.security?.autoAllowSkillDirs, false)
  assert.equal(sandboxed.security?.strictSkillIntegrity, undefined)
  assert.deepEqual(shared.mcpServers, { filesystem: { command: 'mcp-server' } })
  assert.equal(shared.interactive, true)
})

test('context lockdown removes write, skill, delegation, and MCP capabilities', () => {
  const manifests = new Map<string, unknown>([['alpha', {}]])
  const allowlist = new Set(['/outside/skills'])
  const member = {
    permissionProfile: 'trusted',
    tools: ['file.read', 'file.write', 'pr_sync'],
    declaredTools: ['mcp.filesystem.read'],
    canDelegate: true,
  }
  const app = {
    ctx: {
      skillsCatalog: 'catalog',
      skillManifests: manifests,
      skillAllowlist: allowlist,
      skillAllowedTools: (_name: string) => ['file.write'],
    },
    members: { list: () => [member] },
  }

  lockdownAgenthood(app)

  assert.equal(app.ctx.skillsCatalog, undefined)
  assert.equal(manifests.size, 0)
  assert.equal(allowlist.size, 0)
  assert.deepEqual(app.ctx.skillAllowedTools?.('alpha'), [])
  assert.equal(member.permissionProfile, 'restricted')
  assert.deepEqual(member.tools, ['file.read', 'code.explain'])
  assert.equal(member.declaredTools, undefined)
  assert.equal(member.canDelegate, false)
})

test('session roots reject symlinked children inside git and agenthood metadata', async () => {
  const dir = tempRoot()
  const outside = tempRoot()
  try {
    const root = await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-a', sessionId: 'ses-a' })
    mkdirSync(join(root, '.agenthood', 'memory'), { recursive: true })
    writeFileSync(join(outside, 'memory.json'), '{}\n')
    rmSync(join(root, '.agenthood', 'memory'), { recursive: true })
    symlinkSync(outside, join(root, '.agenthood', 'memory'), 'junction')

    await assert.rejects(
      prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-a', sessionId: 'ses-a' }),
      /metadata|symlink/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('contained read_file denies credentials, reserved metadata, aliases, and symlink escapes', async () => {
  const dir = tempRoot()
  const outside = tempRoot()
  try {
    const root = await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-a', sessionId: 'ses-a' })
    writeFileSync(join(root, '.env'), 'SECRET=1\n')
    writeFileSync(join(root, 'inside.txt'), 'inside\n')
    writeFileSync(join(outside, 'secret.txt'), 'outside\n')
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'), 'file')
    lockdownAgenthood({ members: { list: () => [] } })
    const tool = new TOOL_VOCABULARY['file.read']()
    const context = { project: { localPath: root, name: 'proj-a' } } as Parameters<typeof tool.execute>[1]

    for (const path of ['.env', '.git/config', '.agenthood/config.json', 'link.txt']) {
      const denied = await tool.execute({ path }, context)
      assert.equal(denied.success, false, path)
    }
    if (process.platform === 'win32') {
      const alias = await tool.execute({ path: 'GIT~1/config' }, context)
      assert.equal(alias.success, false)
    }
    const allowed = await tool.execute({ path: 'inside.txt' }, context)
    assert.equal(allowed.success, true)
    assert.equal(allowed.output, 'inside\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('Agenthood file tools are contained by the prepared session root', async () => {
  const dir = tempRoot()
  try {
    const root = await prepareSessionRoot({ dataDir: dir, tenantId: 'tenant-a', projectId: 'proj-a', sessionId: 'ses-a' })
    const context = { project: { localPath: root, name: 'proj-a' } } as Parameters<WriteFileSkill['execute']>[1]
    const tool = new WriteFileSkill()
    const outside = join(dir, 'escape.txt')

    const denied = await tool.execute({ path: outside, content: 'nope' }, context)
    assert.equal(denied.success, false)
    assert.match(denied.error ?? '', /Path traversal denied/)
    assert.equal(existsSync(outside), false)

    const allowed = await tool.execute({ path: 'inside.txt', content: 'yes' }, context)
    assert.equal(allowed.success, true)
    assert.equal(readFileSync(join(root, 'inside.txt'), 'utf8'), 'yes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
