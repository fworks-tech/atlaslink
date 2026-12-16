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

test('memory kind: enum validated, defaults to human, persists', async () => {
  const dir = tmpDataDir()
  const srv = await startServer(dir)
  try {
    const projectId = JSON.parse((await jsonRequest(srv.port, 'POST', '/v1/projects', { name: 'kinds' })).body).project.id
    const mk = (extra: Record<string, unknown>) =>
      jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/memories`, { content: 'x', source: 'human', agent: 'human', access: [], ...extra })
    const decision = JSON.parse((await mk({ kind: 'decision' })).body)
    assert.equal(decision.memory.kind, 'decision')
    assert.equal(decision.memory.useCount, 0)
    assert.equal(JSON.parse((await mk({})).body).memory.kind, 'human')
    assert.equal((await mk({ kind: 'bogus' })).status, 400)
    const patch = await jsonRequest(srv.port, 'PATCH', `/v1/projects/${projectId}/memories/${decision.memory.id}`, { kind: 'session' })
    assert.equal(JSON.parse(patch.body).memory.kind, 'session')
    assert.equal((await jsonRequest(srv.port, 'PATCH', `/v1/projects/${projectId}/memories/${decision.memory.id}`, { kind: 'bogus' })).status, 400)
  } finally {
    await srv.close()
    cleanup(dir)
  }
})

test('mcp invocation: real JSON-RPC call, permission denial, secret handling, sanitized failures', async () => {
  const seenAuth: Array<string | undefined> = []
  const seenCalls: Array<{ method?: string; session?: string | string[]; params?: unknown }> = []
  const fake = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: string) => { raw += c })
    req.on('end', () => {
      seenAuth.push(req.headers.authorization)
      const msg = JSON.parse(raw || '{}') as { method?: string; id?: number; params?: { name?: string } }
      seenCalls.push({ method: msg.method, session: req.headers['mcp-session-id'], params: msg.params })
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } }))
      } else if (msg.method === 'notifications/initialized') {
        res.writeHead(202); res.end()
      } else if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echoes' }, { name: 'guarded' }] } }))
      } else if (msg.method === 'tools/call') {
        if (msg.params?.name === 'boom') {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'upstream rejected Bearer s3cr3t-value badly' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'called' }] } }))
      } else {
        res.writeHead(404); res.end()
      }
    })
  })
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const fakePort = (fake.address() as { port: number }).port
  process.env.ATLASLINK_MCP_SECRET_TEST = 's3cr3t-value'
  const dir = tmpDataDir()
  const { authStore, close: closeAuth } = await createAuthStore()
  const srv = await startServer(dir, { authStore, jwtSecret: JWT_SECRET })
  try {
    const alice = await register(srv.port, 'alice-mcp@example.com')
    const projectId = JSON.parse(
      (await jsonRequest(srv.port, 'POST', '/v1/projects', { name: 'mcp' }, auth(alice.token))).body
    ).project.id
    // a non-allowlisted env var name cannot be referenced as a secret
    assert.equal(
      (await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-servers`, { name: 'evil', endpoint: `http://127.0.0.1:${fakePort}/mcp`, secretEnv: 'OPENCODE_API_KEY', tools: [] }, auth(alice.token))).status,
      400
    )
    const serverRes = await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-servers`, {
      name: 'fake', endpoint: `http://127.0.0.1:${fakePort}/mcp`, secretEnv: 'ATLASLINK_MCP_SECRET_TEST',
      tools: [{ name: 'echo', enabled: true }, { name: 'off', enabled: false }, { name: 'boom', enabled: true }, { name: 'guarded', enabled: true, agents: ['the-architect'] }],
    }, auth(alice.token))
    assert.equal(serverRes.status, 201)
    const serverId = JSON.parse(serverRes.body).server.id

    // real sessions: the acting agent is derived from the session, not the body
    const builderSession = JSON.parse((await jsonRequest(srv.port, 'POST', '/v1/tasks', { member: 'the-builder', prompt: 'hi', projectId }, auth(alice.token))).body).session.sessionId
    const architectSession = JSON.parse((await jsonRequest(srv.port, 'POST', '/v1/tasks', { member: 'the-architect', prompt: 'hi', projectId }, auth(alice.token))).body).session.sessionId
    const invoke = (tool: string, agent: string, sessionId: string = builderSession, sid: string = serverId) =>
      jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-invocations`, { serverId: sid, tool, agent, sessionId, arguments: { a: 1 } }, auth(alice.token))

    // allowed call goes through the wire and is audited server-side
    const okRes = await invoke('echo', 'the-builder')
    assert.equal(okRes.status, 200, okRes.body)
    const okBody = JSON.parse(okRes.body)
    assert.equal(okBody.invocation.status, 'ok')
    assert.equal(okBody.invocation.agent, 'the-builder')
    assert.equal(okBody.invocation.userId, alice.userId)
    assert.equal(okBody.invocation.sessionId, builderSession)
    assert.equal(typeof okBody.invocation.durationMs, 'number')
    assert.equal(okBody.result.content[0].text, 'called')
    const wireCall = seenCalls.find((c) => c.method === 'tools/call')
    assert.deepEqual(wireCall?.params, { name: 'echo', arguments: { a: 1 } })
    assert.equal(wireCall?.session, 'sess-1')
    assert.ok(seenAuth.includes('Bearer s3cr3t-value'))
    const stored = readFileSync(join(dir, 'project-context', alice.tenantId, `${projectId}.json`), 'utf8')
    assert.equal(stored.includes('s3cr3t-value'), false)

    // spoofing the agent field does not help: the session member is authoritative
    const spoof = await invoke('guarded', 'the-architect', builderSession)
    assert.equal(spoof.status, 403)
    assert.equal(JSON.parse(spoof.body).invocation.agent, 'the-builder')
    const guardedOk = await invoke('guarded', 'the-builder', architectSession)
    assert.equal(guardedOk.status, 200)
    assert.equal(JSON.parse(guardedOk.body).invocation.agent, 'the-architect')

    // disabled tool, unknown tool, unknown server, unknown session are denied and recorded
    assert.equal(JSON.parse((await invoke('off', 'the-builder')).body).invocation.status, 'denied')
    assert.equal((await invoke('nope', 'the-builder')).status, 403)
    const unknownServer = await invoke('echo', 'the-builder', builderSession, 'no-such-server')
    assert.equal(unknownServer.status, 404)
    assert.equal(JSON.parse(unknownServer.body).invocation.status, 'denied')
    assert.equal((await invoke('echo', 'the-builder', 'ses-does-not-exist')).status, 403)

    // upstream failure is a 502 with the secret scrubbed from the audit record
    const boom = await invoke('boom', 'the-builder')
    assert.equal(boom.status, 502)
    const boomBody = JSON.parse(boom.body)
    assert.equal(boomBody.invocation.status, 'error')
    assert.ok(!boomBody.invocation.error.includes('s3cr3t-value'), boomBody.invocation.error)
    assert.ok(boomBody.invocation.error.includes('[redacted]'))
    assert.equal(readFileSync(join(dir, 'project-context', alice.tenantId, `${projectId}.json`), 'utf8').includes('s3cr3t-value'), false)

    // forged audit fields cannot take effect: extra properties are stripped
    // and the recorded userId is the authenticated caller's, never the body's
    const forged = await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-invocations`, { serverId, tool: 'echo', agent: 'the-builder', sessionId: builderSession, status: 'denied', userId: 'mallory' }, auth(alice.token))
    assert.equal(forged.status, 200)
    assert.equal(JSON.parse(forged.body).invocation.userId, alice.userId)
    assert.equal(JSON.parse(forged.body).invocation.status, 'ok')
    const unsetServer = JSON.parse((await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-servers`, {
      name: 'unset', endpoint: `http://127.0.0.1:${fakePort}/mcp`, secretEnv: 'ATLASLINK_MCP_SECRET_MISSING',
      tools: [{ name: 'echo', enabled: true }],
    }, auth(alice.token))).body).server
    const unsetInvoke = await invoke('echo', 'the-builder', builderSession, unsetServer.id)
    assert.equal(unsetInvoke.status, 403)
    assert.match(JSON.parse(unsetInvoke.body).invocation.error, /not set/)

    // tools are discovered via tools/list when the caller declares none
    const discoveredRes = await jsonRequest(srv.port, 'POST', `/v1/projects/${projectId}/mcp-servers`, { name: 'auto', endpoint: `http://127.0.0.1:${fakePort}/mcp` }, auth(alice.token))
    assert.equal(discoveredRes.status, 201)
    assert.deepEqual(JSON.parse(discoveredRes.body).server.tools.map((t: { name: string }) => t.name), ['echo', 'guarded'])

    // the audit trail persists server-side, readable back through the context GET
    const audit = JSON.parse((await jsonRequest(srv.port, 'GET', `/v1/projects/${projectId}/context`, undefined, auth(alice.token))).body).context.invocations
    const statuses = audit.map((i: { status: string }) => i.status)
    assert.ok(statuses.includes('ok') && statuses.includes('denied') && statuses.includes('error'), statuses.join(','))
  } finally {
    await srv.close()
    closeAuth()
    cleanup(dir)
    delete process.env.ATLASLINK_MCP_SECRET_TEST
    await new Promise<void>((resolve) => fake.close(() => resolve()))
  }
})
