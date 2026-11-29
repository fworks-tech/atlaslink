import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { PostgresBackend } from './postgresBackend'
import { workspacePathFor, workspaceRootFor } from '../workspace'
import { applyTenantMigration, inspectTenantMigration } from './tenantMigration'
import { persistJournal } from './tenantMigrationJournal'
import {
  failOnUpdate,
  hasExactEntry,
  makeDataDir,
  replaceOnTransaction,
  seedDirectories,
  seedTenant,
  tenantTables,
  withDb,
} from './tenantMigration.testUtils'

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

  test(`${dialect}: tenant migration removes a temporary journal when syncing fails`, async (t) => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)

        t.mock.method(fs, 'fsyncSync', () => {
          throw new Error('injected journal sync failure')
        })
        syncBuiltinESMExports()
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /injected journal sync failure/)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), false)
        assert.equal(readdirSync(dataDir).some((name) => name.includes('.tenant-migration-journal.json.')), false)
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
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

  test(`${dialect}: tenant migration keeps its journal when a moved directory is missing`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)

        await assert.rejects(
          applyTenantMigration(db, dataDir, plan, (from, to) => {
            if (from.startsWith(join(dataDir, 'agent-sessions'))) renameSync(from, to)
            else throw new Error('injected rename failure')
          }),
          /directory migration incomplete/
        )
        renameSync(
          join(dataDir, 'agent-sessions', 'tenant'),
          join(dataDir, 'parked-agent-sessions')
        )

        const retry = await inspectTenantMigration(db, dataDir)
        await assert.rejects(applyTenantMigration(db, dataDir, retry), /missing tenant directory/)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), true)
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

  test(`${dialect}: tenant migration rejects a directory replaced before transaction preflight`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        const workspace = join(dataDir, 'workspaces', 'Tenant')

        await assert.rejects(
          applyTenantMigration(replaceOnTransaction(db, workspace, false), dataDir, plan),
          /directory identity changed/
        )
        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration rechecks a directory before renaming it`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        const workspace = join(dataDir, 'workspaces', 'Tenant')

        await assert.rejects(
          applyTenantMigration(replaceOnTransaction(db, workspace, true), dataDir, plan),
          /directory migration incomplete/
        )
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'tenant')), false)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), true)
        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'tenant')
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

  test(`${dialect}: tenant migration stores directory identity without numeric precision loss`, async () => {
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
        const journal = JSON.parse(fs.readFileSync(join(dataDir, '.tenant-migration-journal.json'), 'utf8')) as {
          directories: Array<{ dev: unknown; ino: unknown }>
        }
        assert.ok(journal.directories.length > 0)
        for (const entry of journal.directories) {
          assert.equal(typeof entry.dev, 'string')
          assert.equal(typeof entry.ino, 'string')
        }
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration syncs the journal directory when reusing an existing journal`, async (t) => {
    if (process.platform === 'win32') {
      t.skip('directory sync is a no-op on Windows')
      return
    }
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        persistJournal(dataDir, plan)

        t.mock.method(fs, 'fsyncSync', () => {
          throw new Error('injected directory sync failure')
        })
        syncBuiltinESMExports()
        assert.throws(() => persistJournal(dataDir, plan), /injected directory sync failure/)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), true)
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration syncs journaled destinations before removing the journal`, async (t) => {
    if (process.platform === 'win32') {
      t.skip('directory sync is a no-op on Windows')
      return
    }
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
        renameSync(join(dataDir, 'workspaces', 'Tenant'), join(dataDir, 'workspaces', 'tenant'))

        const retry = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(retry.mappings, [])
        assert.deepEqual(retry.directoryMoves, [])
        const origOpen = fs.openSync
        t.mock.method(fs, 'openSync', ((path: unknown, ...args: unknown[]) => {
          if (typeof path === 'string' && (path.endsWith('workspaces') || path.endsWith('agent-sessions'))) {
            throw new Error('injected destination sync failure')
          }
          return (origOpen as (...callArgs: unknown[]) => unknown)(path, ...args)
        }) as typeof fs.openSync)
        syncBuiltinESMExports()
        await assert.rejects(applyTenantMigration(db, dataDir, retry), /final verification failed/)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), true)

        t.mock.restoreAll()
        syncBuiltinESMExports()
        await applyTenantMigration(db, dataDir, retry)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), false)
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration retries after a post-rename sync failure`, async (t) => {
    if (process.platform === 'win32') {
      t.skip('directory sync is a no-op on Windows')
      return
    }
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        const origOpen = fs.openSync
        t.mock.method(fs, 'openSync', ((path: unknown, ...args: unknown[]) => {
          if (typeof path === 'string' && (path.endsWith('workspaces') || path.endsWith('agent-sessions'))) {
            throw new Error('injected post-rename sync failure')
          }
          return (origOpen as (...callArgs: unknown[]) => unknown)(path, ...args)
        }) as typeof fs.openSync)
        syncBuiltinESMExports()
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /directory migration incomplete/)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), true)

        t.mock.restoreAll()
        syncBuiltinESMExports()
        const synced: string[] = []
        const retryOpen = fs.openSync
        t.mock.method(fs, 'openSync', ((path: unknown, ...args: unknown[]) => {
          if (typeof path === 'string' && (path.endsWith('workspaces') || path.endsWith('agent-sessions'))) {
            synced.push(path)
          }
          return (retryOpen as (...callArgs: unknown[]) => unknown)(path, ...args)
        }) as typeof fs.openSync)
        syncBuiltinESMExports()
        const retry = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(retry.mappings, [])
        await applyTenantMigration(db, dataDir, retry)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), false)
        assert.equal(hasExactEntry(join(dataDir, 'workspaces', 'tenant')), true)
        assert.equal(hasExactEntry(join(dataDir, 'agent-sessions', 'tenant')), true)
        assert.ok(synced.some((path) => path.endsWith('workspaces')))
        assert.ok(synced.some((path) => path.endsWith('agent-sessions')))
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration blocks when retained bridge events claim the destination identity`, async () => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        writeFileSync(
          join(dataDir, 'events.ndjson'),
          [
            'not json',
            JSON.stringify({ eventId: 1, type: 'session.created', tenantId: 'Tenant', sessionId: 'ses-a' }),
            JSON.stringify({ eventId: 2, type: 'session.created', tenantId: 'tenant', sessionId: 'ses-other' }),
            JSON.stringify({ eventId: 3, type: 'session.created', tenantId: 'other', sessionId: 'ses-other' }),
            '',
          ].join('\n')
        )

        const plan = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(plan.mappings, [])
        const bridge = plan.collisions.find((collision) => collision.kind === 'bridge' && collision.canonical === 'tenant')
        assert.ok(bridge)
        assert.ok(bridge.sources?.some((source) => source === 'bridge:events.ndjson'))
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /collision/)

        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })

  test(`${dialect}: tenant migration fails closed when retained bridge events cannot be read`, async (t) => {
    await withDb(dialect, async (db) => {
      const dataDir = makeDataDir()
      try {
        await seedTenant(db, 'Tenant', 'a')
        seedDirectories(dataDir, 'Tenant')
        const plan = await inspectTenantMigration(db, dataDir)
        assert.deepEqual(plan.mappings, [{ from: 'Tenant', to: 'tenant' }])

        const origRead = fs.readFileSync
        t.mock.method(fs, 'readFileSync', ((path: unknown, ...args: unknown[]) => {
          if (typeof path === 'string' && path.includes('events.ndjson')) {
            throw Object.assign(new Error('injected bridge log read failure'), { code: 'EACCES' })
          }
          return (origRead as (...callArgs: unknown[]) => unknown)(path, ...args)
        }) as typeof fs.readFileSync)
        syncBuiltinESMExports()
        await assert.rejects(applyTenantMigration(db, dataDir, plan), /cannot verify retained bridge events/)
        assert.equal(existsSync(join(dataDir, '.tenant-migration-journal.json')), false)

        const { rows } = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM users`)
        assert.equal(rows[0]?.tenant_id, 'Tenant')
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
        rmSync(dataDir, { recursive: true, force: true })
      }
    })
  })
}
