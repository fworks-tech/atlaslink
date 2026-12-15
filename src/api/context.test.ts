import { test } from 'node:test'
import assert from 'node:assert/strict'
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
