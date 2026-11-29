import type { SessionBackend } from './sessionBackend'
import { VersionConflictError, type Session as AggregateSession, type SessionDelta } from './types'

export async function mirrorSessionDelta(params: {
  backend: SessionBackend
  sessionId: string
  tenantId: string
  delta: SessionDelta
  retry?: boolean
  guard?: (current: AggregateSession) => boolean
}): Promise<void> {
  const { backend, sessionId, tenantId, delta } = params
  for (let attempt = 0; ; attempt++) {
    const current = await backend.get(sessionId)
    if (!current || current.status === 'cancelled') return
    if (params.guard && !params.guard(current)) return
    try {
      await backend.readModifyWrite(sessionId, current.version, () => [{ ...delta, tenantId }])
      return
    } catch (err) {
      if (!(err instanceof VersionConflictError)) throw err
      if (params.retry) {
        if (attempt < 2) continue
        throw err
      }
      return
    }
  }
}
