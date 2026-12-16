import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { chmodSync, copyFileSync, lstatSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SessionBackend } from '../session/sessionBackend'
import { applySessionWrite, blobShaAt, commitAll, diff, ensureWorkspace, headSha, isIgnoredRepoPath, isReservedRepoPath, isSafeRepoPath, isSecretShapedPath, isTrackedAtHead, listAt, logCommits, readAt, resetIndexToHead, withWorkspaceLock, workspacePathFor } from '../workspace'
import { DEFAULT_TENANT_ID } from '../session/migrations'
import { tenantBackendForRequest } from './tenant'
import { canReadProject, canWriteProject } from './projectAcl'

interface WorkspaceDeps {
  backend: SessionBackend
  workspaceRoot: string
}

const MAX_FILE_BYTES = 256 * 1024
const MAX_DIFF_BYTES = 512 * 1024

/** git's well-known empty-tree object — the only valid "beginning of history" rev. Keep in sync with EMPTY_TREE in dashboard/src/components/WorkspacePanel.tsx. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/**
 * Workspace REST surface (Phase D): the project git repo as the shared
 * human+agent canvas — file list/read, diffs, history, and attributed
 * commits. Same project ACL as sessions (read for viewers, write for
 * editors/owners); human commits carry a `user:` trailer, agent runs the
 * `session:` trailer via commitAll.
 */
/** Optimistic-concurrency precondition: `baseSha` must match the HEAD blob ('' = file must not exist). Throws a 409-shaped error on mismatch. */
async function assertBaseSha(repo: string, path: string, baseSha: string | undefined, action: string): Promise<void> {
  if (baseSha === undefined) return
  const current = await blobShaAt(repo, 'HEAD', path)
  const expected = baseSha === '' ? null : baseSha
  if (current !== expected) throw Object.assign(new Error(`file changed since it was read; reload before ${action}`), { statusCode: 409 })
  // Creation-only ('' = must not exist) also means absent on disk: an
  // uncommitted working-tree file would otherwise be overwritten and lost.
  if (expected === null && lstatSync(join(repo, ...path.split('/')), { throwIfNoEntry: false })) {
    throw Object.assign(new Error(`file already exists in the working tree; reload before ${action}`), { statusCode: 409 })
  }
}

export function registerWorkspaceRoutes(app: FastifyInstance, deps: WorkspaceDeps): void {
  async function repoForProject(
    projectId: string,
    backend: SessionBackend
  ): Promise<{ repo: string } | { code: 404; error: string }> {
    const project = await backend.getProject(projectId)
    if (!project) return { code: 404, error: 'unknown project' }
    // lazy init: auto-created projects (inbox) get a repo on first workspace use
    const repo = workspacePathFor(deps.workspaceRoot, project.tenantId ?? DEFAULT_TENANT_ID, project.id)
    await ensureWorkspace(repo)
    return { repo }
  }

  // Shared opening for every workspace route: tenant scope, read permission,
  // then repo resolution. Returns null once the error reply is sent, so a
  // future route cannot forget one of the three checks.
  async function readableRepo(
    request: FastifyRequest<{ Params: { projectId: string } }>,
    reply: FastifyReply
  ): Promise<{ backend: SessionBackend; repo: string } | null> {
    const tenantCtx = tenantBackendForRequest(request, deps.backend)
    if (tenantCtx.error) {
      await reply.code(400).send({ ok: false, error: tenantCtx.error })
      return null
    }
    if (!(await canReadProject(tenantCtx.backend, request.params.projectId, request.auth?.userId))) {
      await reply.code(404).send({ ok: false, error: 'unknown project' })
      return null
    }
    const resolved = await repoForProject(request.params.projectId, tenantCtx.backend)
    if ('code' in resolved) {
      await reply.code(resolved.code).send({ ok: false, error: resolved.error })
      return null
    }
    return { backend: tenantCtx.backend, repo: resolved.repo }
  }

  app.get<{ Params: { projectId: string }; Querystring: { commit?: string } }>(
    '/projects/:projectId/workspace/files',
    async (request, reply) => {
      const ctx = await readableRepo(request, reply)
      if (!ctx) return reply
      try {
        const files = await listAt(ctx.repo, request.query.commit ?? 'HEAD')
        return reply.send({ ok: true, files })
      } catch (err) {
        return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'workspace read failed' })
      }
    }
  )

  app.get<{ Params: { projectId: string }; Querystring: { path?: string; commit?: string } }>(
    '/projects/:projectId/workspace/file',
    async (request, reply) => {
      const ctx = await readableRepo(request, reply)
      if (!ctx) return reply
      if (!request.query.path) return reply.code(400).send({ ok: false, error: 'path is required' })
      try {
        // Pin HEAD once so content and blob sha describe the same commit;
        // two unpinned git calls could pair old content with a new sha and
        // defeat the baseSha precondition on the next save.
        const requested = request.query.commit ?? 'HEAD'
        const pinned = requested === 'HEAD' ? (await headSha(ctx.repo)) ?? 'HEAD' : requested
        const content = await readAt(ctx.repo, pinned, request.query.path)
        if (content === null) return reply.code(404).send({ ok: false, error: 'unknown file' })
        if (content.length > MAX_FILE_BYTES) return reply.code(413).send({ ok: false, error: 'file too large for inline view' })
        const sha = await blobShaAt(ctx.repo, pinned, request.query.path)
        return reply.send({ ok: true, content, sha })
      } catch (err) {
        return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'workspace read failed' })
      }
    }
  )

  app.get<{ Params: { projectId: string }; Querystring: { from?: string; to?: string } }>(
    '/projects/:projectId/workspace/diff',
    async (request, reply) => {
      const ctx = await readableRepo(request, reply)
      if (!ctx) return reply
      try {
        // No params diffs the whole tree (EMPTY_TREE..HEAD): HEAD~1-style
        // revs never reach git — safeRev only allows HEAD or plain hex shas.
        const text = await diff(ctx.repo, request.query.from ?? EMPTY_TREE, request.query.to ?? 'HEAD')
        if (text.length > MAX_DIFF_BYTES) return reply.code(413).send({ ok: false, error: 'diff too large for inline view' })
        return reply.send({ ok: true, diff: text })
      } catch (err) {
        return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'workspace diff failed' })
      }
    }
  )

  app.get<{ Params: { projectId: string }; Querystring: { limit?: string } }>(
    '/projects/:projectId/workspace/log',
    async (request, reply) => {
      const ctx = await readableRepo(request, reply)
      if (!ctx) return reply
      try {
        const commits = await logCommits(ctx.repo, parseInt(request.query.limit ?? '20', 10) || 20)
        return reply.send({ ok: true, commits })
      } catch (err) {
        return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'workspace log failed' })
      }
    }
  )

  app.put<{ Params: { projectId: string }; Body: { path?: string; content?: string; message?: string; sessionId?: string; baseSha?: string } }>(
    '/projects/:projectId/workspace/file',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['path', 'content', 'message'], properties: { path: { type: 'string', minLength: 1, maxLength: 500 }, content: { type: 'string', maxLength: MAX_FILE_BYTES }, message: { type: 'string', minLength: 1, maxLength: 2000 }, sessionId: { type: 'string', minLength: 1, maxLength: 200 }, baseSha: { type: 'string', maxLength: 64 } } } } },
    async (request, reply) => {
      const ctx = await readableRepo(request, reply)
      if (!ctx) return reply
      if (!(await canWriteProject(ctx.backend, request.params.projectId, request.auth?.userId))) return reply.code(403).send({ ok: false, error: 'viewer cannot edit workspace' })
      if (!isSafeRepoPath(request.body.path ?? '')) return reply.code(400).send({ ok: false, error: 'unsafe file path' })
      try {
        const userId = request.auth?.userId
        const message = userId ? `${request.body.message!}\n\nuser: ${userId}` : request.body.message!
        // The ignore check must hold at write time: a concurrent DELETE
        // could untrack the file between the check and the write, leaving
        // a recreated ignored-untracked file that commitAll silently skips
        // while returning the deletion's SHA. The lock is reentrant.
        const sha = await withWorkspaceLock(ctx.repo, async () => {
          if (await isIgnoredRepoPath(ctx.repo, request.body.path!)) throw new Error('path is ignored by the workspace')
          await assertBaseSha(ctx.repo, request.body.path!, request.body.baseSha, 'saving')
          const committed = await applySessionWrite(ctx.repo, [{ path: request.body.path!, content: request.body.content ?? '' }], { message, ...(request.body.sessionId ? { sessionId: request.body.sessionId } : {}) })
          return { committed, blobSha: await blobShaAt(ctx.repo, 'HEAD', request.body.path!) }
        })
        return reply.code(201).send({ ok: true, sha: sha.committed, blobSha: sha.blobSha })
      } catch (err) { return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ ok: false, error: err instanceof Error ? err.message : 'workspace write failed' }) }
    }
  )

  app.delete<{ Params: { projectId: string }; Body: { path?: string; message?: string; sessionId?: string; baseSha?: string } }>(
    '/projects/:projectId/workspace/file',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['path', 'message'], properties: { path: { type: 'string', minLength: 1, maxLength: 500 }, message: { type: 'string', minLength: 1, maxLength: 2000 }, sessionId: { type: 'string', minLength: 1, maxLength: 200 }, baseSha: { type: 'string', maxLength: 64 } } } } },
    async (request, reply) => {
      const ctx = await readableRepo(request, reply)
      if (!ctx) return reply
      if (!(await canWriteProject(ctx.backend, request.params.projectId, request.auth?.userId))) return reply.code(403).send({ ok: false, error: 'viewer cannot edit workspace' })
      if (!isSafeRepoPath(request.body.path ?? '')) return reply.code(400).send({ ok: false, error: 'unsafe file path' })
      const message = request.body.message!
      const sessionId = request.body.sessionId
      // Validate commit options before touching disk (mirrors commitAll): a
      // blank message or trailer-injecting sessionId must leave the file intact
      if (!message.trim()) return reply.code(400).send({ ok: false, error: 'message must not be blank' })
      if (sessionId && /[\r\n]/.test(sessionId)) return reply.code(400).send({ ok: false, error: 'sessionId must be a single line' })
      try {
        // Hold the workspace lock across the path checks, removal, commit and
        // rollback: commitAll takes the same (reentrant) lock, and without
        // this an unlocked removal can race a locked PUT's commit.
        const sha = await withWorkspaceLock(ctx.repo, async () => {
          // Reject symlink segments anywhere in the requested path: resolving
          // first would canonicalize a link to its target and delete that
          // file instead of the requested entry
          let target = realpathSync.native(ctx.repo)
          for (const segment of request.body.path!.split('/')) {
            target = join(target, segment)
            if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
              throw new Error(`refusing to delete through symlink: ${JSON.stringify(request.body.path)}`)
            }
          }
          if (isReservedRepoPath(request.body.path!) || isSecretShapedPath(request.body.path!)) {
            throw new Error(`refusing reserved or credential path: ${JSON.stringify(request.body.path)}`)
          }
          // Snapshot outside the repo so a failed commit can restore the file
          // without the backup ever being seen (and staged) by git add -A
          const stat = lstatSync(target, { throwIfNoEntry: false })
          // A file that exists only in the working tree has no recoverable
          // history: deleting it would return success while git silently
          // discards content no commit can restore. Refuse instead.
          if (stat && !(await isTrackedAtHead(ctx.repo, request.body.path!))) {
            throw new Error(`refusing to delete a file that is not committed: ${JSON.stringify(request.body.path)}`)
          }
          await assertBaseSha(ctx.repo, request.body.path!, request.body.baseSha, 'deleting')
          const backup = join(tmpdir(), `atlaslink-delete-${randomUUID()}.bak`)
          if (stat) copyFileSync(target, backup)
          const userId = request.auth?.userId
          const attributed = userId ? `${message}\n\nuser: ${userId}` : message
          let committed: string
          try {
            rmSync(target, { force: true })
            committed = await commitAll(ctx.repo, { message: attributed, ...(sessionId ? { sessionId } : {}) })
          } catch (err) {
            // restoring content alone leaves the staged deletion in the
            // index; drop the transaction's index state back to HEAD first
            await resetIndexToHead(ctx.repo)
            if (stat) {
              copyFileSync(backup, target)
              chmodSync(target, stat.mode)
              rmSync(backup, { force: true })
            }
            throw err
          }
          // post-commit cleanup is best effort: the deletion is history
          try { if (stat) rmSync(backup, { force: true }) } catch { /* orphaned tmp backup */ }
          return committed
        })
        return reply.send({ ok: true, sha })
      } catch (err) { return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ ok: false, error: err instanceof Error ? err.message : 'workspace delete failed' }) }
    }
  )

  app.post<{ Params: { projectId: string }; Body: { message?: string; sessionId?: string } }>(
    '/projects/:projectId/workspace/commit',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['message'],
          properties: {
            message: { type: 'string', minLength: 1, maxLength: 2000 },
            sessionId: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const ctx = await readableRepo(request, reply)
      if (!ctx) return reply
      if (!(await canWriteProject(ctx.backend, request.params.projectId, request.auth?.userId))) {
        return reply.code(403).send({ ok: false, error: 'viewer cannot commit' })
      }
      try {
        // human commits carry the user trailer; agent runs pass sessionId
        const userId = request.auth?.userId
        const text = request.body.message ?? ''
        if (!text.trim()) return reply.code(400).send({ ok: false, error: 'message must not be blank' })
        const message = userId ? `${text}\n\nuser: ${userId}` : text
        const sha = await commitAll(ctx.repo, {
          message,
          ...(request.body.sessionId !== undefined ? { sessionId: request.body.sessionId } : {}),
        })
        return reply.code(201).send({ ok: true, sha })
      } catch (err) {
        return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'workspace commit failed' })
      }
    }
  )
}
