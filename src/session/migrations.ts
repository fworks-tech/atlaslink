import type { Db } from './db'

export const DEFAULT_TENANT_ID = 'default'

export interface Migration {
  version: number
  name: string
  up: string
  // inverse of up: drops exactly the objects up creates. Rollback is
  // destructive by nature — the boot gate keeps it out of production
  // unless explicitly allowed (see SESSION_MIGRATE_DOWN_TO).
  down: string
}

/**
 * Migration history — standard SQL by design so the same statements run on
 * pglite (hermetic CI) and managed Postgres (ADR-006 Decisions 4–5). Keep the
 * dialect portable: no extensions, no vendor types, no `IF NOT EXISTS` beyond
 * the runner's own guard rails.
 */
export const migrations: Migration[] = [
  {
    version: 1,
    name: 'session_events',
    up: `
      CREATE TABLE session_events (
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq BIGSERIAL,
        version INTEGER NOT NULL,
        correlation_id TEXT NOT NULL,
        at TIMESTAMPTZ NOT NULL,
        event JSONB NOT NULL,
        PRIMARY KEY (tenant_id, session_id, seq),
        UNIQUE (tenant_id, session_id, version)
      );
      CREATE INDEX session_events_correlation ON session_events (tenant_id, correlation_id);
    `,
    down: `DROP TABLE session_events;`,
  },
  {
    version: 2,
    name: 'projects',
    up: `
      CREATE TABLE projects (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, id)
      );
    `,
    down: `DROP TABLE projects;`,
  },
  {
    version: 3,
    name: 'sessions_directory',
    up: `
      CREATE TABLE sessions (
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, session_id)
      );
      CREATE INDEX sessions_project_idx ON sessions (tenant_id, project_id, created_at DESC);
    `,
    down: `DROP TABLE sessions;`,
  },
  {
    version: 4,
    name: 'users_and_api_keys',
    up: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX users_tenant_idx ON users (tenant_id);
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        key_hash TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        last_used_at TIMESTAMPTZ
      );
      CREATE INDEX api_keys_user_idx ON api_keys (user_id);
      CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id);
    `,
    // child before parent: api_keys references users(id)
    down: `DROP TABLE api_keys; DROP TABLE users;`,
  },
  {
    version: 5,
    name: 'run_checkpoints',
    up: `
      CREATE TABLE run_checkpoints (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, id)
      );
      CREATE INDEX run_checkpoints_session_idx ON run_checkpoints (tenant_id, session_id);
    `,
    down: `DROP TABLE run_checkpoints;`,
  },
  {
    version: 6,
    name: 'daily_cost_buckets',
    up: `
      CREATE TABLE daily_cost_buckets (
        tenant_id TEXT NOT NULL,
        day TEXT NOT NULL,
        agent TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        prompt_tokens BIGINT NOT NULL DEFAULT 0,
        completion_tokens BIGINT NOT NULL DEFAULT 0,
        step_cost DOUBLE PRECISION NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, day, agent, model)
      );
    `,
    down: `DROP TABLE daily_cost_buckets;`,
  },
  {
    version: 7,
    name: 'run_checkpoint_deltas',
    up: `
      CREATE TABLE run_checkpoints_deltas (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'full',
        step INTEGER NOT NULL,
        data TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, id, step)
      );
      INSERT INTO run_checkpoints_deltas (tenant_id, id, session_id, kind, step, data, updated_at)
        SELECT tenant_id, id, session_id, 'full', 0, data, updated_at FROM run_checkpoints;
      DROP TABLE run_checkpoints;
      ALTER TABLE run_checkpoints_deltas RENAME TO run_checkpoints;
      CREATE INDEX run_checkpoints_session_idx ON run_checkpoints (tenant_id, session_id);
    `,
    down: `
      -- folding back to the legacy single-row shape loses delta rows by
      -- construction (they have no legacy equivalent); the latest full
      -- snapshot per channel wins
      CREATE TABLE run_checkpoints_legacy (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, id)
      );
      INSERT INTO run_checkpoints_legacy (tenant_id, id, session_id, data, updated_at)
        SELECT DISTINCT ON (tenant_id, id) tenant_id, id, session_id, data, updated_at
        FROM run_checkpoints WHERE kind = 'full'
        ORDER BY tenant_id, id, step DESC;
      DROP TABLE run_checkpoints;
      ALTER TABLE run_checkpoints_legacy RENAME TO run_checkpoints;
      CREATE INDEX run_checkpoints_session_idx ON run_checkpoints (tenant_id, session_id);
    `,
  },
  {
    version: 8,
    name: 'project_acl',
    up: `
      CREATE TABLE project_members (
        tenant_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, project_id, user_id)
      );
      CREATE INDEX project_members_user_idx ON project_members (tenant_id, user_id);
      CREATE TABLE project_invites (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        role TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_by TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, id)
      );
      CREATE INDEX project_invites_project_idx ON project_invites (tenant_id, project_id);
    `,
    down: `DROP TABLE project_invites; DROP TABLE project_members;`,
  },
  {
    version: 9,
    name: 'notifications',
    up: `
      CREATE TABLE notifications (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        excerpt TEXT NOT NULL DEFAULT '',
        read_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, id)
      );
      CREATE INDEX notifications_user_idx ON notifications (tenant_id, user_id, created_at DESC);
    `,
    down: `DROP TABLE notifications;`,
  },
  {
    version: 11,
    name: 'user_profiles',
    up: `
      ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
    `,
    down: `ALTER TABLE users DROP COLUMN display_name;`,
  },
  {
    version: 10,
    name: 'agents',
    up: `
      CREATE TABLE agents (
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        persona TEXT NOT NULL DEFAULT '',
        base_member TEXT NOT NULL DEFAULT '',
        provider TEXT NULL,
        model TEXT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, name)
      );
    `,
    down: `DROP TABLE agents;`,
  },
]

// Advisory lock key serializing the migrate loop across processes; two daemons
// booting against a fresh database cannot both apply migration 1 (postgres
// 23505 would crash the loser). pg_advisory_xact_lock releases at commit.
const MIGRATION_LOCK_KEY = 715228429

/**
 * Applies pending migrations in version order inside one transaction. For
 * Postgres, the transaction is guarded by an advisory xact lock; SQLite uses
 * file-level locking so the guard is skipped. The runner table makes the set
 * idempotent across restarts.
 */
export async function runMigrations(db: Db, migrationList: Migration[] = migrations): Promise<void> {
  await db.transaction(async (tx) => {
    if (db.dialect === 'postgres') {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [MIGRATION_LOCK_KEY])
    }

    await tx.execRawDdl(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL
      )
    `)

    const { rows } = await tx.query<{ version: number }>(`SELECT version FROM schema_migrations`)
    const applied = new Set(rows.map((r) => r.version))

    for (const migration of migrationList) {
      if (applied.has(migration.version)) continue
      await tx.execRawDdl(migration.up)
      await tx.query(`INSERT INTO schema_migrations (version, name) VALUES ($1, $2)`, [
        migration.version,
        migration.name,
      ])
    }
  })
}

/**
 * Rolls applied migrations back to `targetVersion` in reverse version order,
 * inside the same transaction as the up path. Rolling back drops tables —
 * callers must gate this out of production. A target at or above the applied
 * head is a no-op; a negative target throws.
 */
export async function rollbackMigrations(db: Db, targetVersion: number, migrationList: Migration[] = migrations): Promise<void> {
  if (!Number.isInteger(targetVersion) || targetVersion < 0) {
    throw new Error(`rollback target must be a non-negative integer, got ${targetVersion}`)
  }
  await db.transaction(async (tx) => {
    if (db.dialect === 'postgres') {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [MIGRATION_LOCK_KEY])
    }

    await tx.execRawDdl(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL
      )
    `)

    const { rows } = await tx.query<{ version: number }>(`SELECT version FROM schema_migrations`)
    const applied = new Set(rows.map((r) => r.version))

    for (const migration of [...migrationList].reverse()) {
      if (migration.version <= targetVersion || !applied.has(migration.version)) continue
      await tx.execRawDdl(migration.down)
      await tx.query(`DELETE FROM schema_migrations WHERE version = $1`, [migration.version])
    }
  })
}