import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { SQLiteDb } from './sqliteDb'
import { runMigrations } from './migrations'
import { sqliteMigrations } from './sqliteMigrations'

const script = fileURLToPath(new URL('./migrateTenants.ts', import.meta.url))
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href

function hasExactEntry(path: string): boolean {
  const parent = join(path, '..')
  return existsSync(parent) && readdirSync(parent).includes(path.split(/[\\/]/).pop()!)
}

interface CliFixture {
  root: string
  dataDir: string
  dbPath: string
  env: NodeJS.ProcessEnv
}

function createFixture(): CliFixture {
  const root = mkdtempSync(join(tmpdir(), 'atlaslink-tenant-cli-'))
  const dataDir = join(root, 'data')
  const dbPath = join(root, 'atlaslink.sqlite')
  mkdirSync(join(dataDir, 'workspaces', 'Tenant', 'proj-1'), { recursive: true })
  writeFileSync(join(root, '.env'), [
    'ATLASLINK_DATABASE_URL=',
    'ATLASLINK_DURABILITY=',
    `ATLASLINK_SQLITE_DIR=${dbPath}`,
    `ATLASLINK_DATA_DIR=${dataDir}`,
    '',
  ].join('\n'))
  return {
    root,
    dataDir,
    dbPath,
    env: {
      ...process.env,
      ATLASLINK_DATABASE_URL: '',
      ATLASLINK_DURABILITY: '',
      ATLASLINK_SQLITE_DIR: '',
      ATLASLINK_DATA_DIR: '',
    },
  }
}

async function seed(context: CliFixture): Promise<void> {
  const sqlite = new SQLiteDb(new Database(context.dbPath))
  try {
    await runMigrations(sqlite, sqliteMigrations)
    await sqlite.query(
      `INSERT INTO users (id, email, password_hash, tenant_id, created_at, updated_at)
       VALUES ('user-1', 'legacy@example.com', 'hash', 'Tenant', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`
    )
  } finally {
    sqlite.close()
  }
}

function runCli(context: CliFixture, args: string[], preload?: string): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [
    '--import', tsxLoader,
    ...(preload ? ['--import', preload] : []),
    script,
    ...args,
  ], {
    cwd: context.root,
    env: context.env,
    encoding: 'utf8',
  })
}

function closeFailurePreload(context: CliFixture): string {
  const path = join(context.root, 'fail-close.mjs')
  const databaseModule = createRequire(import.meta.url).resolve('better-sqlite3')
  writeFileSync(path, `
    import { createRequire } from 'node:module'
    const Database = createRequire(import.meta.url)(${JSON.stringify(databaseModule)})
    const close = Database.prototype.close
    Database.prototype.close = function (...args) {
      close.apply(this, args)
      throw new Error('injected close failure')
    }
  `)
  return pathToFileURL(path).href
}

test('tenant migration CLI defaults to a read-only dry-run', async () => {
  const context = createFixture()
  try {
    await seed(context)
    const result = runCli(context, ['--json'])
    assert.equal(result.status, 0, result.stderr)
    const plan = JSON.parse(result.stdout) as { mode: string; mappings: Array<{ from: string; to: string }> }
    assert.equal(plan.mode, 'dry-run')
    assert.deepEqual(plan.mappings, [{ from: 'Tenant', to: 'tenant' }])

    const sqlite = new SQLiteDb(new Database(context.dbPath))
    try {
      const { rows } = await sqlite.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
      assert.equal(rows[0]?.tenant_id, 'Tenant')
    } finally {
      sqlite.close()
    }
    assert.equal(hasExactEntry(join(context.dataDir, 'workspaces', 'Tenant')), true)
  } finally {
    rmSync(context.root, { recursive: true, force: true })
  }
})

test('tenant migration CLI applies the plan and emits one final json document', async () => {
  const context = createFixture()
  try {
    await seed(context)
    const result = runCli(context, ['--apply', '--json'])
    assert.equal(result.status, 0, result.stderr)
    const plan = JSON.parse(result.stdout) as {
      mode: string
      applied: { mappings: Array<{ from: string; to: string }> }
      remaining: { mappings: unknown[]; collisions: unknown[] }
    }
    assert.equal(plan.mode, 'apply')
    assert.deepEqual(plan.applied.mappings, [{ from: 'Tenant', to: 'tenant' }])
    assert.deepEqual(plan.remaining.mappings, [])
    assert.deepEqual(plan.remaining.collisions, [])

    const sqlite = new SQLiteDb(new Database(context.dbPath))
    try {
      const { rows } = await sqlite.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
      assert.equal(rows[0]?.tenant_id, 'tenant')
    } finally {
      sqlite.close()
    }
    assert.equal(hasExactEntry(join(context.dataDir, 'workspaces', 'Tenant')), false)
    assert.equal(hasExactEntry(join(context.dataDir, 'workspaces', 'tenant')), true)
  } finally {
    rmSync(context.root, { recursive: true, force: true })
  }
})

test('tenant migration CLI emits a JSON report when apply fails', async () => {
  const context = createFixture()
  try {
    await seed(context)
    const sqlite = new SQLiteDb(new Database(context.dbPath))
    try {
      await sqlite.execRawDdl(`
        CREATE TRIGGER reject_tenant_migration
        BEFORE UPDATE OF tenant_id ON users
        BEGIN
          SELECT RAISE(ABORT, 'injected migration failure');
        END;
      `)
    } finally {
      sqlite.close()
    }

    const result = runCli(context, ['--apply', '--json'])
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(result.stdout) as {
      mode: string
      planned: { mappings: Array<{ from: string; to: string }> }
      remaining: { mappings: Array<{ from: string; to: string }> } | null
      error: string
    }
    assert.equal(report.mode, 'failed')
    assert.deepEqual(report.planned.mappings, [{ from: 'Tenant', to: 'tenant' }])
    assert.deepEqual(report.remaining?.mappings, [{ from: 'Tenant', to: 'tenant' }])
    assert.match(report.error, /injected migration failure/)
  } finally {
    rmSync(context.root, { recursive: true, force: true })
  }
})

test('tenant migration CLI preserves one JSON report when closing the database fails', async () => {
  const context = createFixture()
  try {
    await seed(context)
    const result = runCli(context, ['--apply', '--json'], closeFailurePreload(context))
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(result.stdout) as {
      mode: string
      applied: { mappings: Array<{ from: string; to: string }> }
      remaining: { mappings: unknown[] }
      closeError: string
    }
    assert.equal(report.mode, 'apply')
    assert.deepEqual(report.applied.mappings, [{ from: 'Tenant', to: 'tenant' }])
    assert.deepEqual(report.remaining.mappings, [])
    assert.match(report.closeError, /injected close failure/)
  } finally {
    rmSync(context.root, { recursive: true, force: true })
  }
})

test('tenant migration CLI reports collisions as blocked without changing state', async () => {
  const context = createFixture()
  try {
    await seed(context)
    const sqlite = new SQLiteDb(new Database(context.dbPath))
    try {
      await sqlite.query(
        `INSERT INTO users (id, email, password_hash, tenant_id, created_at, updated_at)
         VALUES ('user-2', 'canonical@example.com', 'hash', 'tenant', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`
      )
    } finally {
      sqlite.close()
    }

    const result = runCli(context, ['--apply', '--json'])
    assert.equal(result.status, 2, result.stderr)
    const plan = JSON.parse(result.stdout) as { mode: string; collisions: Array<{ kind: string; variants?: string[] }> }
    assert.equal(plan.mode, 'blocked')
    assert.ok(plan.collisions.some((collision) => collision.kind === 'identity' && collision.variants?.includes('Tenant')))

    const verify = new SQLiteDb(new Database(context.dbPath))
    try {
      const { rows } = await verify.query<{ tenant_id: string }>(`SELECT tenant_id FROM users ORDER BY id`)
      assert.deepEqual(rows.map((row) => row.tenant_id), ['Tenant', 'tenant'])
    } finally {
      verify.close()
    }
  } finally {
    rmSync(context.root, { recursive: true, force: true })
  }
})
