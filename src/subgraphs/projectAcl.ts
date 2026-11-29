import { createRequire } from 'node:module'
import type { SessionBackend, SessionFilter, SessionList } from '../session/sessionBackend'
import type { Session } from '../session/types'
import { canReadProject, canWriteProject, listVisibleSessions } from '../api/projectAcl'

const require = createRequire(import.meta.url)
const { GraphQLError } = require('graphql') as typeof import('graphql')

export interface ProjectAclContext {
  backend: SessionBackend
  userId?: string
}

function unknownProject(): InstanceType<typeof GraphQLError> {
  return new GraphQLError('unknown project', { extensions: { code: '404' } })
}

function unknownSession(): InstanceType<typeof GraphQLError> {
  return new GraphQLError('unknown session', { extensions: { code: '404' } })
}

function viewerDenied(message: string): InstanceType<typeof GraphQLError> {
  return new GraphQLError(message, { extensions: { code: '403' } })
}

export async function requireReadableProject(ctx: ProjectAclContext, projectId: string, requireExists = false): Promise<void> {
  if (requireExists && ctx.userId && !(await ctx.backend.getProject(projectId))) throw unknownProject()
  if (!(await canReadProject(ctx.backend, projectId, ctx.userId))) throw unknownProject()
}

export async function requireWritableProject(
  ctx: ProjectAclContext,
  projectId: string,
  message: string,
  requireExists = false
): Promise<void> {
  await requireReadableProject(ctx, projectId, requireExists)
  if (!(await canWriteProject(ctx.backend, projectId, ctx.userId))) throw viewerDenied(message)
}

export async function readableSession(ctx: ProjectAclContext, sessionId: string): Promise<Session | null> {
  const session = await ctx.backend.get(sessionId)
  if (!session) return null
  if (session.projectId && !(await canReadProject(ctx.backend, session.projectId, ctx.userId))) return null
  return session
}

export async function requireReadableSession(ctx: ProjectAclContext, sessionId: string): Promise<Session> {
  const session = await readableSession(ctx, sessionId)
  if (!session) throw unknownSession()
  return session
}

export async function requireWritableSession(ctx: ProjectAclContext, sessionId: string, message: string): Promise<Session> {
  const session = await requireReadableSession(ctx, sessionId)
  if (session.projectId && !(await canWriteProject(ctx.backend, session.projectId, ctx.userId))) throw viewerDenied(message)
  return session
}

export async function listReadableSessions(ctx: ProjectAclContext, filter: SessionFilter): Promise<SessionList> {
  if (filter.projectId) await requireReadableProject(ctx, filter.projectId)
  return listVisibleSessions(ctx.backend, ctx.userId, filter)
}
