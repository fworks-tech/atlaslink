import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { PGlite } from '@electric-sql/pglite'
import { PgliteDb, type Db } from './db'
import { migrations, runMigrations } from './migrations'
import { SQLiteDb } from './sqliteDb'
import { sqliteMigrations } from './sqliteMigrations'

export const tenantTables = [
  'session_events',
  'projects',
  'sessions',
  'users',
  'api_keys',
  'run_checkpoints',
  'daily_cost_buckets',
  'project_members',
  'project_invites',
  'notifications',
  'agents',
] as const

export async function withDb(dialect: 'sqlite' | 'postgres', run: (db: Db) => Promise<void>): Promise<void> {
  if (dialect === 'sqlite') {
    const sqlite = new SQLiteDb(new Database(':memory:'))
    try {
      await runMigrations(sqlite, sqliteMigrations)
      await run(sqlite)
    } finally {
      sqlite.close()
    }
    return
  }

  const pglite = new PGlite()
  const db = new PgliteDb(pglite)
  try {
    await runMigrations(db, migrations)
    await run(db)
  } finally {
    await pglite.close()
  }
}

export async function seedTenant(db: Db, tenantId: string, suffix: string, sameKeys = false): Promise<void> {
  const sessionId = sameKeys ? 'ses-shared' : `ses-${suffix}`
  const projectId = sameKeys ? 'proj-shared' : `proj-${suffix}`
  const userId = `user-${suffix}`
  const at = '2026-11-29T00:00:00.000Z'
  const event = JSON.stringify({
    type: 'session.created',
    sessionId,
    correlationId: `cor-${suffix}`,
    at,
    member: 'the-builder',
    prompt: 'migrate me',
    projectId,
    tenantId,
  })

  await db.query(
    `INSERT INTO session_events (tenant_id, session_id, version, correlation_id, at, event)
     VALUES ($1, $2, 1, $3, $4, $5)`,
    [tenantId, sessionId, `cor-${suffix}`, at, event]
  )
  await db.query(
    `INSERT INTO projects (tenant_id, id, name, created_at) VALUES ($1, $2, $3, $4)`,
    [tenantId, projectId, `Project ${suffix}`, at]
  )
  await db.query(
    `INSERT INTO sessions (tenant_id, session_id, project_id, title, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'queued', $5, $5)`,
    [tenantId, sessionId, projectId, `Session ${suffix}`, at]
  )
  await db.query(
    `INSERT INTO users (id, email, password_hash, tenant_id, created_at, updated_at)
     VALUES ($1, $2, 'hash', $3, $4, $4)`,
    [userId, `${suffix}@example.com`, tenantId, at]
  )
  await db.query(
    `INSERT INTO api_keys (id, user_id, key_hash, name, tenant_id, created_at)
     VALUES ($1, $2, $3, 'key', $4, $5)`,
    [`key-${suffix}`, userId, `key-hash-${suffix}`, tenantId, at]
  )
  await db.query(
    `INSERT INTO run_checkpoints (tenant_id, id, session_id, kind, step, data, updated_at)
     VALUES ($1, $2, $3, 'full', 0, '{}', $4)`,
    [tenantId, `cor-${suffix}`, sessionId, at]
  )
  await db.query(
    `INSERT INTO daily_cost_buckets (tenant_id, day, agent, model, prompt_tokens, completion_tokens, step_cost)
     VALUES ($1, '2026-11-29', 'the-builder', 'model', 10, 5, 0.01)`,
    [tenantId]
  )
  await db.query(
    `INSERT INTO project_members (tenant_id, project_id, user_id, role, created_at)
     VALUES ($1, $2, $3, 'owner', $4)`,
    [tenantId, projectId, userId, at]
  )
  await db.query(
    `INSERT INTO project_invites (tenant_id, id, project_id, role, token_hash, expires_at, created_by, created_at)
     VALUES ($1, $2, $3, 'member', $4, $5, $6, $5)`,
    [tenantId, `invite-${suffix}`, projectId, `invite-hash-${suffix}`, '2026-12-01T00:00:00.000Z', userId]
  )
  await db.query(
    `INSERT INTO notifications (tenant_id, id, user_id, session_id, kind, excerpt, created_at)
     VALUES ($1, $2, $3, $4, 'run.finished', 'done', $5)`,
    [tenantId, `notification-${suffix}`, userId, sessionId, at]
  )
  await db.query(
    `INSERT INTO agents (tenant_id, name, display_name, persona, base_member, created_at, updated_at)
     VALUES ($1, $2, 'Agent', 'Persona', 'the-builder', $3, $3)`,
    [tenantId, `agent-${suffix}`, at]
  )
}

export function makeDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlaslink-tenant-migration-'))
}

export function hasExactEntry(path: string): boolean {
  const parent = dirname(path)
  return existsSync(parent) && readdirSync(parent).includes(basename(path))
}

export function seedDirectories(dataDir: string, tenantId: string): void {
  const workspace = join(dataDir, 'workspaces', tenantId, 'proj-shared')
  const session = join(dataDir, 'agent-sessions', tenantId, 'ses-shared')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(session, { recursive: true })
  writeFileSync(join(workspace, 'README.md'), 'workspace\n')
  writeFileSync(join(session, 'trace.ndjson'), '{}\n')
}

export function failOnUpdate(db: Db, prefix: string): Db {
  const query: Db['query'] = (sql, params) => {
    if (sql.startsWith(prefix)) return Promise.reject(new Error('injected update failure'))
    return db.query(sql, params)
  }
  return {
    dialect: db.dialect,
    query,
    execRawDdl: (sql) => db.execRawDdl(sql),
    transaction: (run) => db.transaction((tx) => run(failOnUpdate(tx, prefix))),
  }
}

export function replaceOnTransaction(db: Db, path: string, after: boolean): Db {
  const replace = () => {
    renameSync(path, join(dirname(dirname(path)), `parked-${basename(path)}`))
    mkdirSync(path)
  }
  return {
    dialect: db.dialect,
    query: (sql, params) => db.query(sql, params),
    execRawDdl: (sql) => db.execRawDdl(sql),
    transaction: async (run) => {
      if (!after) replace()
      const result = await db.transaction(run)
      if (after) replace()
      return result
    },
  }
}
