import { createHash, randomBytes } from 'node:crypto'
import type { SessionBackend, SessionFilter, SessionList } from '../session/sessionBackend'
import type { ProjectRole, Session } from '../session/types'

export function isProjectRole(value: unknown): value is ProjectRole {
  return value === 'owner' || value === 'editor' || value === 'viewer'
}

/** Read access: legacy (zero members) is tenant-wide; else membership required. */
export async function canReadProject(backend: SessionBackend, projectId: string, userId?: string): Promise<boolean> {
  if (!userId) return true
  if (await backend.getProjectMember(projectId, userId)) return true
  // Single-row miss: legacy project (zero members) or non-member. One list
  // distinguishes them; empty means tenant-wide legacy.
  return (await backend.listProjectMembers(projectId)).length === 0
}

/** Write access: legacy is tenant-wide; else owner/editor only (viewer read-only). */
export async function canWriteProject(backend: SessionBackend, projectId: string, userId?: string): Promise<boolean> {
  if (!userId) return true
  const self = await backend.getProjectMember(projectId, userId)
  if (self) return self.role === 'owner' || self.role === 'editor'
  return (await backend.listProjectMembers(projectId)).length === 0
}

/** Owner-only member management, with legacy claim: zero members → self-claim allowed. */
export async function canManageMembers(backend: SessionBackend, projectId: string, userId?: string): Promise<boolean> {
  if (!userId) return true
  const self = await backend.getProjectMember(projectId, userId)
  if (self) return self.role === 'owner'
  return (await backend.listProjectMembers(projectId)).length === 0
}

/** Filter before slicing so hidden sessions neither consume page slots nor leak through totals. */
export async function listVisibleSessions(
  backend: SessionBackend,
  userId: string | undefined,
  filter: SessionFilter
): Promise<SessionList> {
  if (!userId) return backend.list(filter)
  const base = { projectId: filter.projectId, tenantId: filter.tenantId, status: filter.status, since: filter.since }
  const candidates: Session[] = []
  for (let offset = 0; ; offset += 500) {
    const { sessions } = await backend.list({ ...base, limit: 500, offset })
    candidates.push(...sessions)
    if (sessions.length < 500) break
  }
  const access = new Map<string, boolean>()
  const visible: Session[] = []
  for (const session of candidates) {
    const projectId = session.projectId ?? ''
    if (!access.has(projectId)) access.set(projectId, await canReadProject(backend, projectId, userId))
    if (access.get(projectId)) visible.push(session)
  }
  return { sessions: visible.slice(filter.offset, filter.offset + filter.limit), total: visible.length }
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url')
}
