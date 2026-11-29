import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
import { loadEnvFile } from '../config'
import { PgDb, type Db } from './db'
import { SQLiteDb } from './sqliteDb'
import { applyTenantMigration, inspectTenantMigration, type TenantMigrationPlan } from './tenantMigration'

interface Options {
  apply: boolean
  json: boolean
  help: boolean
}

function parseArgs(args: string[]): Options {
  const options: Options = { apply: false, json: false, help: false }
  for (const arg of args) {
    if (arg === '--apply') options.apply = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function createPlanReport(
  plan: TenantMigrationPlan,
  mode: 'apply' | 'blocked' | 'dry-run',
  applied?: TenantMigrationPlan
): Record<string, unknown> {
  return mode === 'apply' && applied
    ? { mode, applied, remaining: plan }
    : { mode, ...plan }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function openDatabase(env: NodeJS.ProcessEnv): Promise<{ db: Db; close: () => Promise<void> }> {
  const url = env.ATLASLINK_DATABASE_URL
  if (url) {
    const pool = new Pool({ connectionString: url })
    return { db: new PgDb(pool), close: () => pool.end() }
  }
  if (env.ATLASLINK_DURABILITY === 'inmemory') {
    throw new Error('tenant migration requires a persistent database')
  }
  const path = resolve(process.cwd(), env.ATLASLINK_SQLITE_DIR ?? 'data/atlaslink.sqlite')
  if (!existsSync(path)) throw new Error(`SQLite database not found: ${path}`)
  const sqlite = new SQLiteDb(new Database(path))
  return { db: sqlite, close: async () => sqlite.close() }
}

async function main(): Promise<void> {
  loadEnvFile(resolve(process.cwd(), '.env'))
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: npm run tenant:migrate -- [--apply] [--json]')
    console.log('Default is a read-only dry-run. Stop the daemon before --apply.')
    return
  }

  const dataDir = resolve(process.cwd(), process.env.ATLASLINK_DATA_DIR ?? 'data')
  const { db, close } = await openDatabase(process.env)
  let jsonReport: Record<string, unknown> | undefined
  try {
    try {
      const plan = await inspectTenantMigration(db, dataDir)
      if (options.json) {
        if (!options.apply) jsonReport = createPlanReport(plan, 'dry-run')
        else if (plan.collisions.length > 0) jsonReport = createPlanReport(plan, 'blocked')
      } else {
        console.log(`Tenant migration ${options.apply ? 'apply' : 'dry-run'}`)
        console.log(`Mappings: ${plan.mappings.length}; collisions: ${plan.collisions.length}; directory moves: ${plan.directoryMoves.length}`)
        for (const mapping of plan.mappings) console.log(`  ${mapping.from} -> ${mapping.to}`)
        for (const collision of plan.collisions) console.log(`  collision: ${collision.kind} ${collision.table ?? collision.path ?? collision.canonical}`)
        for (const move of plan.directoryMoves) console.log(`  ${move.from} -> ${move.to}`)
      }

      if (plan.collisions.length > 0) {
        process.exitCode = 2
        return
      }
      if (!options.apply) {
        if (!options.json) console.log('No changes applied. Rerun with --apply after reviewing the plan.')
        return
      }

      try {
        const result = await applyTenantMigration(db, dataDir, plan)
        if (options.json) jsonReport = createPlanReport(result, 'apply', plan)
        else console.log('Tenant migration applied.')
      } catch (err) {
        if (!options.json) throw err
        let remaining: TenantMigrationPlan | null = null
        let inspectionError: string | undefined
        try {
          remaining = await inspectTenantMigration(db, dataDir)
        } catch (inspectErr) {
          inspectionError = errorMessage(inspectErr)
        }
        jsonReport = {
          mode: 'failed',
          planned: plan,
          remaining,
          error: errorMessage(err),
          ...(inspectionError ? { inspectionError } : {}),
        }
        process.exitCode = 1
      }
    } catch (err) {
      if (!options.json) throw err
      jsonReport ??= { mode: 'failed', error: errorMessage(err) }
      process.exitCode = 1
    }
  } finally {
    try {
      await close()
    } catch (err) {
      process.exitCode = 1
      if (options.json) jsonReport = { ...(jsonReport ?? { mode: 'failed' }), closeError: errorMessage(err) }
      else console.error(errorMessage(err))
    }
    if (options.json && jsonReport) console.log(JSON.stringify(jsonReport, null, 2))
  }
}

main().catch((err: unknown) => {
  const message = errorMessage(err)
  if (process.argv.includes('--json')) console.log(JSON.stringify({ mode: 'failed', error: message }, null, 2))
  else console.error(message)
  process.exitCode = 1
})
