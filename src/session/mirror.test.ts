import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionStore } from './sessionStore'
import { VersionConflictError } from './types'
import type { SessionBackend } from './sessionBackend'
import { mirrorSessionDelta } from './mirror'

async function queuedSession(backend: SessionStore) {
  await backend.append({
    type: 'session.created',
    sessionId: 'ses-1',
    correlationId: 'cor-1',
    at: '2026-01-01T00:00:00.000Z',
    member: 'the-builder',
    prompt: 'original',
    tenantId: 'default',
  })
}

test('mirror guard preserves a steer committed after fallback selection', async () => {
  const backend = new SessionStore()
  await queuedSession(backend)
  await backend.append({
    type: 'session.steer',
    sessionId: 'ses-1',
    correlationId: 'cor-1',
    at: '2026-01-01T00:00:01.000Z',
    message: 'accepted steer',
  })

  await mirrorSessionDelta({
    backend,
    sessionId: 'ses-1',
    tenantId: 'default',
    delta: { type: 'session.steer', correlationId: 'cor-1', at: '2026-01-01T00:00:02.000Z', message: 'folded fallback' },
    retry: true,
    guard: (current) => current.status === 'queued' && current.task.prompt === 'original',
  })

  assert.equal((await backend.get('ses-1'))!.task.prompt, 'accepted steer')
})

test('mirror retry re-reads the aggregate before applying a guarded fallback', async () => {
  const backend = new SessionStore()
  await queuedSession(backend)
  let attempts = 0
  const guarded = new Proxy(backend, {
    get(target, property) {
      if (property === 'readModifyWrite') {
        return async (...args: Parameters<SessionBackend['readModifyWrite']>) => {
          attempts++
          if (attempts === 1) {
            await target.append({
              type: 'session.steer',
              sessionId: 'ses-1',
              correlationId: 'cor-1',
              at: '2026-01-01T00:00:01.000Z',
              message: 'accepted steer',
            })
            throw new VersionConflictError('ses-1', 1, 2)
          }
          return target.readModifyWrite(...args)
        }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as SessionBackend

  await mirrorSessionDelta({
    backend: guarded,
    sessionId: 'ses-1',
    tenantId: 'default',
    delta: { type: 'session.steer', correlationId: 'cor-1', at: '2026-01-01T00:00:02.000Z', message: 'folded fallback' },
    retry: true,
    guard: (current) => current.status === 'queued' && current.task.prompt === 'original',
  })

  assert.equal(attempts, 1)
  assert.equal((await backend.get('ses-1'))!.task.prompt, 'accepted steer')
})

test('failure mirror replay is idempotent and does not duplicate the error turn', async () => {
  const backend = new SessionStore()
  await queuedSession(backend)

  const failed = (at: string, error: string) => ({
    backend,
    sessionId: 'ses-1',
    tenantId: 'default',
    delta: { type: 'session.failed' as const, correlationId: 'cor-1', at, error },
    retry: true,
  })
  const first = await mirrorSessionDelta(failed('2026-01-01T00:00:01.000Z', 'dispatch read failed'))
  const replay = await mirrorSessionDelta(failed('2026-01-01T00:00:02.000Z', 'dispatch read failed again'))
  assert.equal(first, true)
  assert.equal(replay, false)

  const session = (await backend.get('ses-1'))!
  assert.equal(session.status, 'failed')
  assert.equal(session.error, 'dispatch read failed')
  assert.equal(session.interaction.filter((turn) => turn.content.startsWith('Error:')).length, 1)
})

test('failure mirror never overwrites an already terminal aggregate', async () => {
  const backend = new SessionStore()
  await queuedSession(backend)
  await backend.append({
    type: 'session.succeeded',
    sessionId: 'ses-1',
    correlationId: 'cor-1',
    at: '2026-01-01T00:00:01.000Z',
    output: 'done',
  })

  await mirrorSessionDelta({
    backend,
    sessionId: 'ses-1',
    tenantId: 'default',
    delta: { type: 'session.failed', correlationId: 'cor-1', at: '2026-01-01T00:00:02.000Z', error: 'late failure' },
    retry: true,
  })

  const session = (await backend.get('ses-1'))!
  assert.equal(session.status, 'succeeded')
  assert.equal(session.error, undefined)
  assert.equal(session.interaction.filter((turn) => turn.content.startsWith('Error:')).length, 0)
})
