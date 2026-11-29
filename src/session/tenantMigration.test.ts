import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { PGlite } from '@electric-sql/pglite'
import { PgliteDb, type Db } from './db'
import { SQLiteDb } from './sqliteDb'
import { migrations, runMigrations } from './migrations'
import { sqliteMigrations } from './sqliteMigrations'
import { PostgresBackend } from './postgresBackend'
import { workspacePathFor, workspaceRootFor } from '../workspace'
import { applyTenantMigration, inspectTenantMigration } from './tenantMigration'

const tenantTables = [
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

async function withDb(dialect: 'sqlite' | 'postgres', run: (db: Db) => Promise<void>): Promise<void> {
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

async function seedTenant(db: Db, tenantId: string, suffix: string, sameKeys = false): Promise<void> {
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

function makeDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlaslink-tenant-migration-'))
}

function hasExactEntry(path: string): boolean {
  return existsSync(join(path, '..')) && readdirSync(join(path, '..')).includes(path.split(/[\\/]/).pop()!)
}

function seedDirectories(dataDir: string, tenantId: string): void {
  const workspace = join(dataDir, 'workspaces', tenantId, 'proj-shared')
  const session = join(dataDir, 'agent-sessions', tenantId, 'ses-shared')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(session, { recursive: true })
  writeFileSync(join(workspace, 'README.md'), 'workspace\n')
  writeFileSync(join(session, 'trace.ndjson'), '{}\n')
}

function failOnUpdate(db: Db, prefix: string): Db {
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

for (const dialect of ['sqlite', 'postgres'] as const) {
  test(`${dialect}: tenant migration dry-run reports state without writing`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')

        const plan = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(plan.mappings, [{ from: 'Tenant', to: 'tenant' }])
        assert.deepEqual(plan.collisions, [])
        assert.equal(plan.directoryMoves.length, 2)
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'Tenant')), true)
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'tenant')), false)

        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration rejects a stale directory plan before committing`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        rmSync(join(dataDir, 'workspaces', 'Tenant'), { recursive: true })

        await assert.rejects(applyTenantMigration(db, dataDir, plan), /directory plan changed/)
        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration preflight refuses identity and row collisions`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a', true)
        await seedTenant(db, 'tenant', 'b', true)
        mkdirSync(join(dataDir, 'workspaces'), { recursive: true })
        writeFileSync(join(dataDir, 'workspaces', 'Tenant'), 'not a directory')

        const plan = await inspectTenantMigration(db, dataDir)
        assert.equal(plan.mappings.length, 0)
        const identity = plan.collisions.find((collision) => collision.kind === 'identity' && collision.canonical === 'tenant')
        assert.deepEqual(identity?.variants, ['Tenant', 'tenant'])
        assert.ok(identity?.sources?.includes('users'))
        assert.ok(plan.collisions.some((collision) => collision.kind === 'row' && collision.table === 'session_events'))
        assert.ok(plan.collisions.some((collision) => collision.kind === 'row' && collision.table === 'projects'))
        assert.ok(plan.collisions.some((collision) => collision.kind === 'directory' && collision.path?.endsWith('Tenant')))
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /collision/)
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration refuses duplicate directory destinations before updating rows`, async (t) => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        mkdirSync(join(dataDir, 'workspaces', 'Tenant'), { recursive: true })
        mkdirSync(join(dataDir, 'workspaces', 'TENANT'), { recursive: true })
        const entries = readdirSync(join(dataDir, 'workspaces'))
        if (!entries.includes('Tenant') || !entries.includes('TENANT')) {
          t.skip('requires a case-sensitive filesystem')
          return
        }

        const plan = await inspectTenantMigration(db, dataDir)
        assert.ok(plan.collisions.some((collision) => collision.kind === 'directory' && collision.canonical === 'tenant'))
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /collision/)

        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration refuses a directory identity that differs from its database identity`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        mkdirSync(join(dataDir, 'workspaces', 'TENANT'), { recursive: true })

        const plan = await inspectTenantMigration(db, dataDir)
        assert.ok(plan.collisions.some((collision =>
          collision.kind === 'identity' &&
          collision.canonical === 'tenant' &&
          collision.variants?.includes('Tenant') &&
          collision.variants?.includes('TENANT')
        )))
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /collision/)

        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration refuses an unowned mixed-case directory`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        mkdirSync(join(dataDir, 'workspaces', 'Tenant'), { recursive: true })

        const plan = await inspectTenantMigration(db, dataDir)
        assert.ok(plan.collisions.some((collision =>
          collision.kind === 'identity' &&
          collision.canonical === 'tenant' &&
          collision.variants?.includes('Tenant')
        )))
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /collision/)
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration updates all state and directories idempotently`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')

        const plan = await inspectTenantMigration(db, dataDir)
        await applyTenantMigration(db, dataDir, plan)

        for (const table of tenantTables) {
          const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${table} WHERE tenant_id = $1`, ['tenant'])
          assert.equal(rows.length, 1, `${table} should contain the canonical tenant`)
          const old = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${table} WHERE tenant_id = $1`, ['Tenant'])
          assert.equal(old.rows.length, 0, `${table} should not retain the mixed-case tenant`)
        }

        const { rows } = await db.query<{ event: unknown }>(`SELECT event FROM session_events WHERE tenant_id = $1`, ['tenant'])
        const event = typeof rows[0]?.event === 'string' ? JSON.parse(rows[0].event) : rows[0]?.event
        assert.equal((event as { tenantId?: string }).tenantId, 'tenant')
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'Tenant')), false)
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'tenant')), true)
        assert.equal(existsSync(join(workspacePathFor(workspaceRootFor(dataDir), 'tenant', 'proj-shared'), 'README.md')), true)
        assert.equal(existsSync(join(dataDir, 'agent-sessions', 'tenant', 'ses-shared', 'trace.ndjson')), true)

        const backend = new PostgresBackend(db).withTenant('tenant')
        assert.equal((await backend.get('ses-a'))?.tenantId, 'tenant')
        assert.deepEqual((await backend.list({ limit: 10, offset: 0 })).sessions.map((session) => session.sessionId), ['ses-a'])

        const repeated = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(repeated.mappings, [])
        assert.deepEqual(repeated.collisions, [])
        assert.deepEqual(repeated.directoryMoves, [])
        await applyTenantMigration(db, dataDir, repeated)
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration resumes directory moves after a post-commit failure`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        let renames = 0

        await assert.rejects(
          applyTenantMigration(db, dataDir, plan, (from, to) => {
            renames += 1
            if (renames === 2) throw new Error('injected rename failure')
            renameSync(from, to)
          }),
          /directory migration incomplete/
        )
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), true)

        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'tenant')
        const retry = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(retry.mappings, [])
        assert.deepEqual(retry.collisions, [])
        assert.equal(retry.directoryMoves.length, 1)

        await applyTenantMigration(db, dataDir, retry)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), false)
        const final = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(final.mappings, [])
        assert.deepEqual(final.collisions, [])
        assert.deepEqual(final.directoryMoves, [])
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration refuses a replacement directory during recovery`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        const workspace = join(dataDir, 'workspaces', 'Tenant')

        await assert.rejects(
          applyTenantMigration(db, dataDir, plan, (from, to) => {
            if (from === workspace) {
              renameSync(from, join(dataDir, 'parked-workspace'))
              mkdirSync(from, { recursive: true })
              throw new Error('injected replacement')
            }
            renameSync(from, to)
          }),
          /directory migration incomplete/
        )

        const retry = await inspectTenantMigration(db, dataDir)
        assert.ok(retry.collisions.some((collision =>
          collision.kind === 'identity' && collision.canonical === 'tenant'
        )))
        assert.deepEqual(retry.directoryMoves, [])
        await assert.rejects(applyTenantMigration(db, dataDir, retry), /collision/)
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration refuses a directory replaced before database commit`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)

        await assert.rejects(
          applyTenantMigration(failOnUpdate(db, 'UPDATE agents'), dataDir, plan),
          /injected update failure/
        )
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), true)

        const workspace = join(dataDir, 'workspaces', 'Tenant')
        renameSync(workspace, join(dataDir, 'parked-workspace'))
        mkdirSync(workspace, { recursive: true })
        const retry = await inspectTenantMigration(db, dataDir)
        await assert.rejects(applyTenantMigration(db, dataDir, retry), /journal does not match/)

        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration rejects an incomplete final directory state`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)

        await assert.rejects(
          applyTenantMigration(db, dataDir, plan, () => {}),
          /final verification failed/
        )
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration rolls back every table when an update fails`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)

        await assert.rejects(applyTenantMigration(failOnUpdate(db, 'UPDATE agents'), dataDir, plan), /injected update failure/)

        for (const table of tenantTables) {
          const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${table} WHERE tenant_id = $1`, ['Tenant'])
          assert.equal(rows.length, 1, `${table} should retain the original tenant after rollback`)
          const canonical = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${table} WHERE tenant_id = $1`, ['tenant'])
          assert.equal(canonical.rows.length, 0, `${table} should not contain a partial migration`)
        }
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'Tenant')), true)
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'tenant')), false)
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })
}
