import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventLogStore } from '../bridge/EventLogStore'
import { EventBroadcaster } from '../bridge/EventBroadcaster'
import { SessionQueue } from '../bridge/SessionQueue'
import { SseHandler } from '../bridge/sseEndpoint'
import { createAppServer } from '../server'
import { TaskRegistry } from '../tasks/taskRegistry'
import { SessionStore } from '../session/sessionStore'
import { AuthStore } from '../session/authStore'
import { SQLiteDb } from '../session/sqliteDb'
import { runMigrations } from '../session/migrations'
import { sqliteMigrations } from '../session/sqliteMigrations'
import { collectStream, jsonRequest } from '../test/serverHarness'

async function createTestServer(): Promise<{
  port: number
  authStore: AuthStore
  close: () => Promise<void>
}> {
  const file = join(tmpdir(), `atlaslink-authroutes-${Date.now()}.sqlite`)
  const sqlite = new Database(file)
  const db = new SQLiteDb(sqlite)
  await runMigrations(db, sqliteMigrations)
  const authStore = new AuthStore(db)

  const previousJwtSecret = process.env.ATLASLINK_JWT_SECRET
  const previousToken = process.env.ATLASLINK_API_TOKEN
  process.env.ATLASLINK_JWT_SECRET = 'test-secret-key-that-is-32-bytes!!'
  delete process.env.ATLASLINK_API_TOKEN

  const log = await EventLogStore.open(mkdtempSync(join(tmpdir(), 'atlaslink-log-')))
  const broadcaster = new EventBroadcaster(log)
  const sse = new SseHandler(log, broadcaster)
  const registry = new TaskRegistry()
  const queue = new SessionQueue({ broadcaster, registry, runner: async () => {} })
  const backend = new SessionStore()
  const inboxProjects: Array<{ id: string; name: string; tenant: string }> = []
  const app = await createAppServer({
    log, registry, queue, sse, backend, authStore,
    authDeps: {
      createInbox: async (user) => {
        const project = await backend.createProject(`proj-inbox-${user.id}`, 'inbox')
        inboxProjects.push({ id: project.id, name: project.name, tenant: user.tenant_id })
      },
    },
  })
  const httpServer = app.server
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const port = (httpServer.address() as AddressInfo).port

  return {
    port,
    authStore,
    close: async () => {
      httpServer.closeAllConnections?.()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
      if (previousJwtSecret === undefined) delete process.env.ATLASLINK_JWT_SECRET
      else process.env.ATLASLINK_JWT_SECRET = previousJwtSecret
      if (previousToken === undefined) delete process.env.ATLASLINK_API_TOKEN
      else process.env.ATLASLINK_API_TOKEN = previousToken
      sqlite.close()
      rmSync(file, { force: true })
    },
  }
}

test('POST /auth/register — stores the new user in the default tenant', async () => {
  const { port, authStore, close } = await createTestServer()
  try {
    const res = await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'newuser@example.com',
      password: 'password123',
    })
    assert.equal(res.status, 201)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.ok(body.token)
    assert.equal(body.user.email, 'newuser@example.com')
    assert.equal(body.user.tenant_id, 'default')
    const stored = await authStore.findUserByEmail('newuser@example.com')
    assert.equal(stored?.tenant_id, 'default')
  } finally {
    await close()
  }
})

test('POST /auth/register — rejects a client-supplied tenantId', async () => {
  const { port, authStore, close } = await createTestServer()
  try {
    const res = await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'tenant-escape@example.com',
      password: 'password123',
      tenantId: 'someone-else',
    })
    assert.equal(res.status, 400)
    assert.equal(JSON.parse(res.body).error, 'tenantId is not accepted; accounts use the server tenant')
    assert.equal(await authStore.findUserByEmail('tenant-escape@example.com'), null)
  } finally {
    await close()
  }
})

test('POST /auth/register — returns 403 when signup is closed', async () => {
  const { port, authStore, close } = await createTestServer()
  const previous = process.env.ATLASLINK_ALLOW_SIGNUP
  process.env.ATLASLINK_ALLOW_SIGNUP = 'false'
  try {
    const res = await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'closed@example.com',
      password: 'password123',
    })
    assert.equal(res.status, 403)
    assert.equal(JSON.parse(res.body).error, 'registration is closed')
    assert.equal(await authStore.findUserByEmail('closed@example.com'), null)
  } finally {
    if (previous === undefined) delete process.env.ATLASLINK_ALLOW_SIGNUP
    else process.env.ATLASLINK_ALLOW_SIGNUP = previous
    await close()
  }
})

test('POST /auth/register — rejects duplicate email', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'duplicate@example.com',
      password: 'password123',
    })
    const res = await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'duplicate@example.com',
      password: 'password123',
    })
    assert.equal(res.status, 409)
    const body = JSON.parse(res.body)
    assert.equal(body.error, 'email already registered')
  } finally {
    await close()
  }
})

test('POST /auth/register — rejects invalid email', async () => {
  const { port, close } = await createTestServer()
  try {
    const res = await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'not-an-email',
      password: 'password123',
    })
    assert.equal(res.status, 400)
    const body = JSON.parse(res.body)
    assert.equal(body.error, 'invalid email')
  } finally {
    await close()
  }
})

test('POST /auth/login — returns JWT for valid credentials', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'login@example.com',
      password: 'password123',
    })
    const res = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'login@example.com',
      password: 'password123',
    })
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.ok(body.token)
    assert.equal(body.user.email, 'login@example.com')
  } finally {
    await close()
  }
})

test('POST /auth/login — rejects wrong password', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'wrongpass@example.com',
      password: 'password123',
    })
    const res = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'wrongpass@example.com',
      password: 'wrongpassword',
    })
    assert.equal(res.status, 401)
    const body = JSON.parse(res.body)
    assert.equal(body.error, 'invalid credentials')
  } finally {
    await close()
  }
})

test('POST /auth/login — rejects unknown email', async () => {
  const { port, close } = await createTestServer()
  try {
    const res = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'unknown@example.com',
      password: 'password123',
    })
    assert.equal(res.status, 401)
    const body = JSON.parse(res.body)
    assert.equal(body.error, 'invalid credentials')
  } finally {
    await close()
  }
})

test('POST /auth/keys — creates API key when authenticated', async () => {
  const { port, close } = await createTestServer()
  try {
    // Register first
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'keycreator@example.com',
      password: 'password123',
    })
    const loginRes = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'keycreator@example.com',
      password: 'password123',
    })
    const login = JSON.parse(loginRes.body)

    const res = await jsonRequest(port, 'POST', '/v1/auth/keys', { name: 'my-app-key' }, {
      authorization: `Bearer ${login.token}`,
    })
    assert.equal(res.status, 201)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.ok(body.key.startsWith('ak_'))
    assert.equal(body.name, 'my-app-key')
  } finally {
    await close()
  }
})

test('POST /auth/keys — rejects unauthenticated request', async () => {
  const { port, close } = await createTestServer()
  try {
    const res = await jsonRequest(port, 'POST', '/v1/auth/keys', { name: 'no-auth' })
    assert.equal(res.status, 401)
  } finally {
    await close()
  }
})

test('GET /auth/keys — lists user keys', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'listkeys@example.com',
      password: 'password123',
    })
    const loginRes = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'listkeys@example.com',
      password: 'password123',
    })
    const login = JSON.parse(loginRes.body)

    await jsonRequest(port, 'POST', '/v1/auth/keys', { name: 'key-1' }, {
      authorization: `Bearer ${login.token}`,
    })
    await jsonRequest(port, 'POST', '/v1/auth/keys', { name: 'key-2' }, {
      authorization: `Bearer ${login.token}`,
    })

    const res = await jsonRequest(port, 'GET', '/v1/auth/keys', undefined, {
      authorization: `Bearer ${login.token}`,
    })
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.equal(body.keys.length, 2)
  } finally {
    await close()
  }
})

test('DELETE /auth/keys/:keyId — revokes key', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'revoke@example.com',
      password: 'password123',
    })
    const loginRes = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'revoke@example.com',
      password: 'password123',
    })
    const login = JSON.parse(loginRes.body)

    const createRes = await jsonRequest(port, 'POST', '/v1/auth/keys', { name: 'to-revoke' }, {
      authorization: `Bearer ${login.token}`,
    })
    const created = JSON.parse(createRes.body)

    const deleteRes = await jsonRequest(port, 'DELETE', `/v1/auth/keys/${created.id}`, undefined, {
      authorization: `Bearer ${login.token}`,
    })
    assert.equal(deleteRes.status, 200)

    const listRes = await jsonRequest(port, 'GET', '/v1/auth/keys', undefined, {
      authorization: `Bearer ${login.token}`,
    })
    const list = JSON.parse(listRes.body)
    assert.equal(list.keys.length, 0)
  } finally {
    await close()
  }
})

test('GET /auth/me — returns current user', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'me@example.com',
      password: 'password123',
    })
    const loginRes = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'me@example.com',
      password: 'password123',
    })
    const login = JSON.parse(loginRes.body)

    const res = await jsonRequest(port, 'GET', '/v1/auth/me', undefined, {
      authorization: `Bearer ${login.token}`,
    })
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.equal(body.user.email, 'me@example.com')
  } finally {
    await close()
  }
})

test('Auth gate — JWT bearer grants access to task routes', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'authed@example.com',
      password: 'password123',
    })
    const loginRes = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'authed@example.com',
      password: 'password123',
    })
    const login = JSON.parse(loginRes.body)

    const res = await jsonRequest(port, 'GET', '/v1/tasks', undefined, {
      authorization: `Bearer ${login.token}`,
    })
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
  } finally {
    await close()
  }
})

test('Auth gate — API key bearer grants access to task routes', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'apikey@example.com',
      password: 'password123',
    })
    const loginRes = await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'apikey@example.com',
      password: 'password123',
    })
    const login = JSON.parse(loginRes.body)

    const keyRes = await jsonRequest(port, 'POST', '/v1/auth/keys', { name: 'test-key' }, {
      authorization: `Bearer ${login.token}`,
    })
    const key = JSON.parse(keyRes.body)

    const res = await jsonRequest(port, 'GET', '/v1/tasks', undefined, {
      authorization: `Bearer ${key.key}`,
    })
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
  } finally {
    await close()
  }
})

test('Auth gate — rejects invalid JWT', async () => {
  const { port, close } = await createTestServer()
  try {
    const res = await jsonRequest(port, 'GET', '/v1/tasks', undefined, {
      authorization: 'Bearer invalid.token.here',
    })
    assert.equal(res.status, 401)
  } finally {
    await close()
  }
})

test('POST /auth/register — seeds the inbox project for the new tenant', async () => {
  const { port, close } = await createTestServer()
  try {
    const res = await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'inbox@example.com',
      password: 'password123',
    })
    assert.equal(res.status, 201)
    const user = JSON.parse(res.body).user
    const list = JSON.parse((await jsonRequest(port, 'GET', '/v1/projects', undefined, {
      authorization: `Bearer ${JSON.parse(res.body).token}`,
    })).body)
    const project = (list.projects ?? []).find((p: { name: string }) => p.name === 'inbox')
    assert.equal(list.ok, true, JSON.stringify(list))
    assert.ok(project)
    assert.equal(project.id, `proj-inbox-${user.id}`)
  } finally {
    await close()
  }
})

test('POST /auth/stream-ticket — issues a short-lived ticket that opens SSE via query', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'ticket@example.com',
      password: 'password123',
    })
    const login = JSON.parse((await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'ticket@example.com',
      password: 'password123',
    })).body)

    const unauth = await jsonRequest(port, 'POST', '/v1/auth/stream-ticket', {})
    assert.equal(unauth.status, 401)

    const res = await jsonRequest(port, 'POST', '/v1/auth/stream-ticket', {}, {
      authorization: `Bearer ${login.token}`,
    })
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.ok(typeof body.ticket === 'string' && body.ticket.split('.').length === 3)
    assert.ok(typeof body.expiresAt === 'string')

    // query ticket must not work on non-SSE routes
    const forbidden = await jsonRequest(port, 'GET', `/v1/tasks?ticket=${encodeURIComponent(body.ticket)}`)
    assert.equal(forbidden.status, 401)

    // same ticket opens the SSE stream via query (EventSource has no headers)
    const stream = await collectStream(`http://127.0.0.1:${port}/v1/events?ticket=${encodeURIComponent(body.ticket)}`, {}, 800)
    assert.ok(stream.includes('keep-alive'), `expected SSE keep-alive, got: ${stream.slice(0, 200)}`)

    const notifications = await collectStream(`http://127.0.0.1:${port}/v1/notifications/stream?ticket=${encodeURIComponent(body.ticket)}`, {}, 800)
    assert.ok(notifications.includes('keep-alive'), `expected notification SSE keep-alive, got: ${notifications.slice(0, 200)}`)
  } finally {
    await close()
  }
})

test('GET /v1/members — tenant-scoped directory without credential material', async () => {
  const { port, close } = await createTestServer()
  try {
    await jsonRequest(port, 'POST', '/v1/auth/register', {
      email: 'dir@example.com',
      password: 'password123',
    })
    const login = JSON.parse((await jsonRequest(port, 'POST', '/v1/auth/login', {
      email: 'dir@example.com',
      password: 'password123',
    })).body)

    const unauth = await jsonRequest(port, 'GET', '/v1/members')
    assert.equal(unauth.status, 401)

    const res = await jsonRequest(port, 'GET', '/v1/members', undefined, {
      authorization: `Bearer ${login.token}`,
    })
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.ok(Array.isArray(body.members) && body.members.length >= 1)
    const me = body.members.find((m: { email: string }) => m.email === 'dir@example.com')
    assert.ok(me)
    assert.equal(me.displayName, 'dir')
    assert.ok(!('password_hash' in me) && !('key_hash' in me))
    assert.ok(body.members.every((m: { id: string; email: string }) => typeof m.id === 'string' && typeof m.email === 'string'))
  } finally {
    await close()
  }
})
