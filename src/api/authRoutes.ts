import type { FastifyInstance } from 'fastify'
import { randomBytes, scryptSync } from 'node:crypto'
import { log } from '../log'
import {
  AuthStore,
  generateApiKey,
  generateRandomId,
  hashApiKey,
  hashPassword,
  verifyPassword,
} from '../session/authStore'
import { isUniqueViolation } from '../session/db'
import { createStreamTicket, createToken } from '../session/jwt'
import { DEFAULT_TENANT_ID } from '../session/migrations'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MIN_PASSWORD_LENGTH = 8

// Same scrypt cost as a real verification, run on the unknown-email path so
// response latency cannot distinguish "unknown email" from "wrong password".
const TIMING_HASH = (() => {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${scryptSync('timing-equalizer', salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')}`
})()

interface RegisterBody {
  email?: string
  password?: string
  /** Rejected by the handler; declared so the validator does not strip it. */
  tenantId?: string
}

interface LoginBody {
  email?: string
  password?: string
}

interface RotateKeyBody {
  name?: string
}

/**
 * Ungated auth routes — register and login. These are mounted on the root
 * app (outside the auth gate) so unauthenticated clients can create accounts
 * and obtain JWTs.
 */
export function registerAuthRoutes(
  app: FastifyInstance,
  authStore: AuthStore,
  deps?: {
    /** Auto-provision the user's default project ("inbox") right after registration. */
    createInbox?: (user: { id: string; tenant_id: string }) => Promise<void>
  }
): void {
  app.post<{ Body: RegisterBody }>(
    '/auth/register',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', minLength: 3, maxLength: 254 },
            password: { type: 'string', minLength: MIN_PASSWORD_LENGTH, maxLength: 128 },
            // declared only so the handler can reject it: the validator strips
            // unknown keys, and a stripped tenantId would silently land in the
            // shared tenant instead of failing loudly
            tenantId: { type: 'string', maxLength: 64 },
          },
        },
      },
    },
    async (request, reply) => {
      if (process.env.ATLASLINK_ALLOW_SIGNUP === 'false') {
        return reply.code(403).send({ ok: false, error: 'registration is closed' })
      }

      if (request.body.tenantId !== undefined) {
        return reply.code(400).send({ ok: false, error: 'tenantId is not accepted; accounts use the server tenant' })
      }

      const { email, password } = request.body

      if (!email || !EMAIL_PATTERN.test(email)) {
        return reply.code(400).send({ ok: false, error: 'invalid email' })
      }

      const existing = await authStore.findUserByEmail(email)
      if (existing) {
        return reply.code(409).send({ ok: false, error: 'email already registered' })
      }

      const passwordHash = await hashPassword(password!)
      let user
      try {
        user = await authStore.createUser({
          id: generateRandomId(),
          email: email.toLowerCase(),
          passwordHash,
          // server-chosen: a client-supplied tenantId would let any signup read
          // another tenant's projects and sessions
          tenantId: DEFAULT_TENANT_ID,
        })
      } catch (err) {
        // a concurrent register for the same email lost the check-then-insert
        // race to the users.email UNIQUE — report it as the conflict it is
        if (isUniqueViolation(err)) {
          return reply.code(409).send({ ok: false, error: 'email already registered' })
        }
        throw err
      }

      const token = createToken(user.id, user.tenant_id)
      log.info('user registered', { userId: user.id, email: user.email })

      // sessions must live in a project — seed the user's default one. A
      // failure here must not fail registration: the UI lazily creates the
      // inbox on first use instead.
      try {
        await deps?.createInbox?.({ id: user.id, tenant_id: user.tenant_id })
      } catch (err) {
        log.warn('inbox project creation failed', { userId: user.id, error: err instanceof Error ? err.message : String(err) })
      }

      return reply.code(201).send({
        ok: true,
        token,
        user: { id: user.id, email: user.email, display_name: user.display_name, tenant_id: user.tenant_id },
      })
    }
  )

  app.post<{ Body: LoginBody }>(
    '/auth/login',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', minLength: 3, maxLength: 254 },
            password: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (request, reply) => {
      const { email, password } = request.body

      const user = await authStore.findUserByEmail(email!.toLowerCase())
      if (!user) {
        // burn the same scrypt cost first so timing cannot enumerate emails
        await verifyPassword(password!, TIMING_HASH)
        log.warn('login failed: unknown email', { email: email!.toLowerCase() })
        return reply.code(401).send({ ok: false, error: 'invalid credentials' })
      }

      const valid = await verifyPassword(password!, user.password_hash)
      if (!valid) {
        log.warn('login failed: wrong password', { userId: user.id })
        return reply.code(401).send({ ok: false, error: 'invalid credentials' })
      }

      const token = createToken(user.id, user.tenant_id)
      log.info('user logged in', { userId: user.id })

      return reply.send({
        ok: true,
        token,
        user: { id: user.id, email: user.email, display_name: user.display_name, tenant_id: user.tenant_id },
      })
    }
  )
}

/**
 * Gated auth routes — API key management and current user. These must be
 * mounted inside the auth gate (where `request.auth` is set by the
 * preHandler hook).
 */
export function registerAuthKeyRoutes(
  app: FastifyInstance,
  authStore: AuthStore
): void {
  app.post<{ Body: RotateKeyBody }>(
    '/auth/keys',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      const auth = request.auth
      if (!auth) {
        return reply.code(401).send({ ok: false, error: 'unauthorized' })
      }

      const plaintext = generateApiKey()
      const keyHash = hashApiKey(plaintext)
      const apiKey = await authStore.createApiKey({
        id: generateRandomId(),
        userId: auth.userId,
        keyHash,
        name: request.body.name ?? 'API key',
        tenantId: auth.tenantId,
      })

      log.info('api key created', { userId: auth.userId, keyId: apiKey.id })

      return reply.code(201).send({
        ok: true,
        key: plaintext,
        id: apiKey.id,
        name: apiKey.name,
        created_at: apiKey.created_at,
      })
    }
  )

  app.get(
    '/auth/keys',
    async (request, reply) => {
      const auth = request.auth
      if (!auth) {
        return reply.code(401).send({ ok: false, error: 'unauthorized' })
      }

      const keys = await authStore.listApiKeysForUser(auth.userId)
      return reply.send({
        ok: true,
        keys: keys.map((k) => ({
          id: k.id,
          name: k.name,
          created_at: k.created_at,
          last_used_at: k.last_used_at,
        })),
      })
    }
  )

  app.delete<{ Params: { keyId: string } }>(
    '/auth/keys/:keyId',
    async (request, reply) => {
      const auth = request.auth
      if (!auth) {
        return reply.code(401).send({ ok: false, error: 'unauthorized' })
      }

      const deleted = await authStore.deleteApiKey(request.params.keyId, auth.userId)
      if (!deleted) {
        return reply.code(404).send({ ok: false, error: 'key not found' })
      }

      log.info('api key revoked', { userId: auth.userId, keyId: request.params.keyId })
      return reply.send({ ok: true })
    }
  )

  app.get(
    '/auth/me',
    async (request, reply) => {
      const auth = request.auth
      if (!auth) {
        return reply.code(401).send({ ok: false, error: 'unauthorized' })
      }

      const user = await authStore.findUserById(auth.userId)
      if (!user) {
        return reply.code(404).send({ ok: false, error: 'user not found' })
      }

      return reply.send({
        ok: true,
        user: { id: user.id, email: user.email, display_name: user.display_name, tenant_id: user.tenant_id },
      })
    }
  )

  app.patch<{ Body: { displayName?: string } }>(
    '/auth/me',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['displayName'],
          properties: { displayName: { type: 'string', minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (request, reply) => {
      const auth = request.auth
      if (!auth) return reply.code(401).send({ ok: false, error: 'unauthorized' })
      const displayName = request.body.displayName?.trim()
      if (!displayName) return reply.code(400).send({ ok: false, error: 'display name is required' })
      const user = await authStore.updateProfile(auth.userId, { displayName })
      if (!user) return reply.code(404).send({ ok: false, error: 'user not found' })
      return reply.send({ ok: true, user: { id: user.id, email: user.email, display_name: user.display_name, tenant_id: user.tenant_id } })
    }
  )

  app.post(
    '/auth/stream-ticket',
    async (request, reply) => {
      const auth = request.auth
      if (!auth) {
        return reply.code(401).send({ ok: false, error: 'unauthorized' })
      }
      // short-lived JWT for direct browser SSE/WS (A3) — same secret, 60s TTL,
      // tenant-bound; issuance requires the JWT secret, fail closed without it
      if (!process.env.ATLASLINK_JWT_SECRET) {
        return reply.code(503).send({ ok: false, error: 'stream tickets require ATLASLINK_JWT_SECRET' })
      }
      try {
        const { ticket, expiresAt } = createStreamTicket(auth.userId, auth.tenantId)
        return reply.send({ ok: true, ticket, expiresAt })
      } catch {
        return reply.code(503).send({ ok: false, error: 'stream tickets unavailable' })
      }
    }
  )

  app.get(
    '/members',
    async (request, reply) => {
      const auth = request.auth
      if (!auth) {
        return reply.code(401).send({ ok: false, error: 'unauthorized' })
      }
      // tenant-scoped display directory for @mention autocomplete —
      // ids/emails only, never password hashes or other tenants
      const users = await authStore.listUsersByTenant(auth.tenantId)
      return reply.send({
        ok: true,
        members: users.map((u) => ({
          id: u.id,
          email: u.email,
          displayName: u.display_name || u.email.split('@')[0] || u.email,
        })),
      })
    }
  )
}
