import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { syncDirectory } from './tenantMigrationJournal'

export interface DispatchFailure {
  version: 1
  sessionId: string
  tenantId: string
  correlationId: string
  error: string
  recordedAt: string
}

const SESSION_ID = /^[A-Za-z0-9_-]+$/

function isDispatchFailure(value: unknown): value is DispatchFailure {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    entry.version === 1 &&
    typeof entry.sessionId === 'string' &&
    SESSION_ID.test(entry.sessionId) &&
    typeof entry.tenantId === 'string' &&
    entry.tenantId.length > 0 &&
    typeof entry.correlationId === 'string' &&
    entry.correlationId.length > 0 &&
    typeof entry.error === 'string' &&
    typeof entry.recordedAt === 'string' &&
    !Number.isNaN(Date.parse(entry.recordedAt))
  )
}

/**
 * Durable pending-failure journal for dispatch/setup failures that could
 * not be mirrored into the store because the store itself was failing
 * (#429). One fsynced file per session under `dataDir/dispatch-failures/`,
 * published temp+fskync+link like the tenant migration journal so a
 * record is atomic and the first record wins; the runner drains entries
 * (guarded failure mirror, then remove) at boot and after storage
 * recovers instead of leaving the public task queued forever.
 */
export class DispatchFailureJournal {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = resolve(dataDir, 'dispatch-failures')
  }

  record(entry: Omit<DispatchFailure, 'version' | 'recordedAt'> & { recordedAt?: string }): void {
    if (!SESSION_ID.test(entry.sessionId)) throw new Error(`invalid session id for dispatch failure journal: ${entry.sessionId}`)
    // create the journal dir and sync the parent of every newly created
    // ancestor (topmost first): a new directory entry is only durable
    // once its parent is synced, and a host crash must not lose
    // dispatch-failures/ itself after record() returned success
    const missing: string[] = []
    for (let dir = this.dir; !existsSync(dir); dir = dirname(dir)) missing.push(dir)
    mkdirSync(this.dir, { recursive: true })
    for (const dir of missing.reverse()) syncDirectory(dirname(dir))
    const path = join(this.dir, `${entry.sessionId}.json`)
    const failure: DispatchFailure = {
      version: 1,
      sessionId: entry.sessionId,
      tenantId: entry.tenantId,
      correlationId: entry.correlationId,
      error: entry.error,
      recordedAt: entry.recordedAt ?? new Date().toISOString(),
    }
    const temporary = `${path}.${randomUUID()}.tmp`
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, JSON.stringify(failure))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      // link publishes atomically and fails when the entry already
      // exists: the first recorded failure wins, replays are no-ops
      try {
        linkSync(temporary, path)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      syncDirectory(this.dir)
    } catch (err) {
      try {
        unlinkSync(temporary)
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new AggregateError([err, cleanupError], 'failed to clean up dispatch failure journal entry', { cause: cleanupError })
        }
      }
      throw err
    }
    unlinkSync(temporary)
  }

  list(): DispatchFailure[] {
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const failures: DispatchFailure[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.dir, name), 'utf8'))
        // the payload must name the file it lives in: a mismatch (copied
        // or renamed entry) could apply one session's error to another
        // and delete the intact record, so it stays for inspection
        if (isDispatchFailure(parsed) && parsed.sessionId === name.slice(0, -'.json'.length)) failures.push(parsed)
      } catch {
        // a corrupt entry must not block draining the valid ones; the
        // file stays on disk for forensics
      }
    }
    return failures.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.sessionId.localeCompare(b.sessionId))
  }

  remove(sessionId: string): void {
    if (!SESSION_ID.test(sessionId)) return
    try {
      unlinkSync(join(this.dir, `${sessionId}.json`))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
}
