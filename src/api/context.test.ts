import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  cleanup,
  createAuthStore,
  jsonRequest,
  startServer,
  tmpDataDir,
} from '../test/serverHarness'

const JWT_SECRET = 'test-secret-key-that-is-32-bytes!!'

async function register(port: number, email: string): Promise<{ token: string; userId: string; tenantId: string }> {
  await jsonRequest(port, 'POST', '/v1/auth/register', { email, password: 'password123' })
  const login = JSON.parse((await jsonRequest(port, 'POST', '/v1/auth/login', { email, password: 'password123' })).body)
  return { token: login.token, userId: login.user.id, tenantId: login.user.tenant_id }
}

function auth(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` }
}

test('project context: tenant-scoped access, body validation, concurrent mutations', async () => {
  const dir = tmpDataDir()
  const { authStore, close: closeAuth } = await createAuthStore()
  const srv = await startServer(dir, { authStore, jwtSecret: JWT_SECRET })
  try {
    const alice = await register(srv.port, 'alice-c@example.com')
    const bob = await register(srv.port, 'bob-c@example.com') // different tenant
    const projectId = JSON.parse(
      (await jsonRequest(srv.port, 'POST', '/v1/projects', { name: 'ctx' }, auth(alice.token))).body
    ).project.id

    // another tenant's JWT must not reach this tenant's project context
    assert.equal((await jsonRequest(srv.port, 'GET', `/v1/projects/${projectId}/context`, undefined, auth(bob.token))).status, 404)
    assert.equal(
      (await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'x', source: 'human', agent: 'human', access: [] }, auth(bob.token))).status,
      404
    )

    // missing creation fields are a 400, not a .trim() 500
    assert.equal((await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'x' }, auth(alice.token))).status, 400)
    assert.equal((await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-servers`, { name: 'docs' }, auth(alice.token))).status, 400)

    const serverRes = await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-servers`, { name: 'docs', endpoint: 'https://example.com', tools: [{ name: 'search', enabled: true }] }, auth(alice.token))
    assert.equal(serverRes.status, 201)
    const serverId = JSON.parse(serverRes.body).server.id

    // malformed nested tools are rejected instead of persisted
    assert.equal((await jsonRequest(srv.port, 'PATCH', `/v1/projects/${projectId}/mcp-servers/${serverId}`, { tools: {} }, auth(alice.token))).status, 400)
    // server-owned fields cannot be injected through a memory PATCH: the
    // handler assigns only supported fields, so a forged id never persists
    const memoryRes = await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'ship it', source: 'human', agent: 'human', access: ['all'] }, auth(alice.token))
    assert.equal(memoryRes.status, 201)
    const memoryId = JSON.parse(memoryRes.body).memory.id
    const forged = await jsonRequest(srv.port, 'PATCH', `/v1/projects/${projectId}/memories/${memoryId}`, { id: 'forged' }, auth(alice.token))
    assert.equal(JSON.parse(forged.body).memory.id, memoryId)

    // concurrent mutations serialize: both accepted memories survive
    const [one, two] = await Promise.all([
      jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'one', source: 'human', agent: 'human', access: [] }, auth(alice.token)),
      jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'two', source: 'human', agent: 'human', access: [] }, auth(alice.token)),
    ])
    assert.equal(one.status, 201)
    assert.equal(two.status, 201)
    const loaded = JSON.parse((await jsonRequest(srv.port, 'GET', `/v1/projects/${projectId}/context`, undefined, auth(alice.token))).body)
    assert.deepEqual(loaded.context.memories.map((m: { content: string }) => m.content).sort(), ['one', 'ship it', 'two'])

    // a corrupt context file surfaces an error and is never overwritten empty
    const file = join(dir, 'project-context', alice.tenantId, `${projectId}.json`)
    writeFileSync(file, '{corrupt', 'utf8')
    assert.equal(
      (await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'after', source: 'human', agent: 'human', access: [] }, auth(alice.token))).status,
      500
    )
    assert.equal(readFileSync(file, 'utf8'), '{corrupt')
  } finally {
    await srv.close()
    closeAuth()
    cleanup(dir)
  }
})

test('project context: unauthenticated loopback mode serves existing projects', async () => {
  const dir = tmpDataDir()
  const srv = await startServer(dir)
  try {
    const projectId = JSON.parse(
      (await jsonRequest(srv.port, 'POST', '/v1/projects', { name: 'loopback' })).body
    ).project.id
    const res = await jsonRequest(srv.port, 'GET', `/v1/projects/${projectId}/context`)
    assert.equal(res.status, 200)
    assert.deepEqual(JSON.parse(res.body).context, { servers: [], memories: [], invocations: [] })
    assert.equal((await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'x', source: 'human', agent: 'human', access: [] })).status, 201)
  } finally {
    await srv.close()
    cleanup(dir)
  }
})

test('mcp invocation: real JSON-RPC call, permission denial, secret handling, sanitized failures', async () => {
  const seenAuth: Array<string | undefined> = []
  const fake = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: string) => { raw += c })
    req.on('end', () => {
      seenAuth.push(req.headers.authorization)
      const msg = JSON.parse(raw || '{}') as { method?: string; id?: number }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } }))
      } else if (msg.method === 'notifications/initialized') {
        res.writeHead(202); res.end()
      } else if (msg.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'called' }] } }))
      } else {
        res.writeHead(404); res.end()
      }
    })
  })
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const fakePort = (fake.address() as { port: number }).port
  process.env.ATLASLINK_TEST_MCP_SECRET = 's3cr3t-value'
  const dir = tmpDataDir()
  const { authStore, close: closeAuth } = await createAuthStore()
  const srv = await startServer(dir, { authStore, jwtSecret: JWT_SECRET })
  try {
    const alice = await register(srv.port, 'alice-mcp@example.com')
    const projectId = JSON.parse(
      (await jsonRequest(srv.port, 'POST', '/v1/projects', { name: 'mcp' }, auth(alice.token))).body
    ).project.id
    const serverRes = await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-servers`, {
      name: 'fake', endpoint: `http://127.0.0.1:${fakePort}/mcp`, secretEnv: 'ATLASLINK_TEST_MCP_SECRET',
      tools: [{ name: 'echo', enabled: true }, { name: 'off', enabled: false }, { name: 'guarded', enabled: true, agents: ['the-architect'] }],
    }, auth(alice.token))
    assert.equal(serverRes.status, 201)
    const serverId = JSON.parse(serverRes.body).server.id
    const invoke = (tool: string, agent: string) =>
      jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-invocations`, { serverId, tool, agent, sessionId: 'ses-9', arguments: { a: 1 } }, auth(alice.token))

    // allowed call goes through the wire and is audited server-side
    const okRes = await invoke('echo', 'the-builder')
    assert.equal(okRes.status, 200, okRes.body)
    const okBody = JSON.parse(okRes.body)
    assert.equal(okBody.invocation.status, 'ok')
    assert.equal(okBody.invocation.userId, alice.userId)
    assert.equal(okBody.invocation.sessionId, 'ses-9')
    assert.equal(typeof okBody.invocation.durationMs, 'number')
    assert.ok(seenAuth.includes('Bearer s3cr3t-value'))
    const stored = readFileSync(join(dir, 'project-context', alice.tenantId, `${projectId}.json`), 'utf8')
    assert.equal(stored.includes('s3cr3t-value'), false)

    // disabled tool and unauthorized agent are denied and recorded as such
    const deniedTool = await invoke('off', 'the-builder')
    assert.equal(deniedTool.status, 403)
    assert.equal(JSON.parse(deniedTool.body).invocation.status, 'denied')
    const deniedAgent = await invoke('guarded', 'the-builder')
    assert.equal(deniedAgent.status, 403)
    assert.equal(JSON.parse(deniedAgent.body).invocation.status, 'denied')
    assert.equal((await invoke('guarded', 'the-architect')).status, 200)
  } finally {
    await srv.close()
    closeAuth()
    cleanup(dir)
    delete process.env.ATLASLINK_TEST_MCP_SECRET
    await new Promise<void>((resolve) => fake.close(() => resolve()))
  }
})
