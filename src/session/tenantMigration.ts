import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { Db } from './db'
import { isValidTenantId } from './tenant'

const TENANT_TABLES = [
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

const ROW_KEYS: Record<string, string[][]> = {
  session_events: [['session_id', 'seq'], ['session_id', 'version']],
  projects: [['id']],
  sessions: [['session_id']],
  run_checkpoints: [['id', 'step']],
  daily_cost_buckets: [['day', 'agent', 'model']],
  project_members: [['project_id', 'user_id']],
  project_invites: [['id']],
  notifications: [['id']],
  agents: [['name']],
}

export interface TenantMapping {
  from: string
  to: string
}

export interface TenantMigrationCollision {
  kind: 'identity' | 'row' | 'directory'
  canonical: string
  table?: string
  key?: Record<string, unknown>
  path?: string
  variants?: string[]
  sources?: string[]
}

export interface TenantMigrationPlan {
  mappings: TenantMapping[]
  collisions: TenantMigrationCollision[]
  directoryMoves: Array<{ from: string; to: string }>
}

type DirectoryRoot = 'workspaces' | 'agent-sessions'

interface DirectoryIdentity {
  root: DirectoryRoot
  name: string
  from: string
  to: string
  dev: number
  ino: number
}

interface JournalDirectory {
  root: DirectoryRoot
  name: string
  to: string
  dev: number
  ino: number
}

interface MigrationJournal {
  version: 1
  mappings: TenantMapping[]
  directories: JournalDirectory[]
}

interface DirectoryInspection extends Pick<TenantMigrationPlan, 'collisions' | 'directoryMoves'> {
  identities: DirectoryIdentity[]
}

function journalPath(dataDir: string): string {
  return resolve(dataDir, '.tenant-migration-journal.json')
}

function readJournal(dataDir: string): MigrationJournal | null {
  const path = journalPath(dataDir)
  let stat
  try {
    stat = lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid tenant migration journal')

  const journal = JSON.parse(readFileSync(path, 'utf8')) as MigrationJournal
  if (
    journal.version !== 1 ||
    !Array.isArray(journal.mappings) ||
    !Array.isArray(journal.directories) ||
    journal.mappings.some(({ from, to }) =>
      typeof from !== 'string' || typeof to !== 'string' || from.toLowerCase() !== to || !isValidTenantId(to)
    ) ||
    journal.directories.some(({ root, name, to, dev, ino }) =>
      (root !== 'workspaces' && root !== 'agent-sessions') ||
      typeof name !== 'string' ||
      typeof to !== 'string' ||
      name.toLowerCase() !== to ||
      !isValidTenantId(to) ||
      typeof dev !== 'number' ||
      typeof ino !== 'number'
    )
  ) {
    throw new Error('invalid tenant migration journal')
  }
  return journal
}

function isJournalResume(
  journal: MigrationJournal | null,
  identity: DirectoryIdentity,
  tenants: Map<string, Set<string>>
): boolean {
  const canonical = identity.name.toLowerCase()
  if (!journal || !tenants.has(canonical) || tenants.has(identity.name)) return false
  if (!journal.mappings.some(({ from, to }) => from === identity.name && to === canonical)) return false
  return journal.directories.some((move) =>
    move.root === identity.root &&
    move.name === identity.name &&
    move.to === canonical &&
    move.dev === identity.dev &&
    move.ino === identity.ino
  )
}

async function listTenantIds(db: Db): Promise<Map<string, Set<string>>> {
  const tenants = new Map<string, Set<string>>()
  for (const table of TENANT_TABLES) {
    const { rows } = await db.query<{ tenant_id: string }>(`SELECT DISTINCT tenant_id FROM ${table}`)
    for (const row of rows) {
      const sources = tenants.get(row.tenant_id) ?? new Set<string>()
      sources.add(table)
      tenants.set(row.tenant_id, sources)
    }
  }
  return tenants
}

function inspectDirectories(dataDir: string): DirectoryInspection {
  const collisions: TenantMigrationCollision[] = []
  const directoryMoves: Array<{ from: string; to: string }> = []
  const identities: DirectoryIdentity[] = []
  for (const root of ['workspaces', 'agent-sessions'] as const) {
    const base = resolve(dataDir, root)
    if (!existsSync(base)) continue
    const entries = readdirSync(base)
    const names = new Set(entries)
    const grouped = new Map<string, DirectoryIdentity[]>()
    for (const name of entries) {
      const canonical = name.toLowerCase()
      const from = join(base, name)
      const stat = lstatSync(from)
      if (!stat.isDirectory() || stat.isSymbolicLink() || !isValidTenantId(canonical)) {
        collisions.push({ kind: 'directory', canonical, path: from })
        continue
      }
      const identity = {
        root,
        name,
        from,
        to: join(base, canonical),
        dev: stat.dev,
        ino: stat.ino,
      }
      identities.push(identity)
      const group = grouped.get(canonical) ?? []
      group.push(identity)
      grouped.set(canonical, group)
    }
    for (const [canonical, group] of grouped) {
      const mixed = group.filter((identity) => identity.name !== canonical)
      if (mixed.length === 0) continue
      if (group.length > 1 || names.has(canonical)) {
        collisions.push({
          kind: 'directory',
          canonical,
          path: mixed[0].from,
          sources: group.map((identity) => identity.name).sort(),
        })
      } else {
        directoryMoves.push({ from: mixed[0].from, to: mixed[0].to })
      }
    }
  }
  return {
    collisions,
    directoryMoves: directoryMoves.sort((a, b) => a.from.localeCompare(b.from)),
    identities,
  }
}

async function inspectRowCollisions(db: Db, tenants: Map<string, Set<string>>): Promise<TenantMigrationCollision[]> {
  const collisions: TenantMigrationCollision[] = []
  const mixedCase = [...tenants.keys()].filter((tenant) => tenant !== tenant.toLowerCase())
  if (mixedCase.length === 0) return collisions
  const candidates = [...new Set([...mixedCase, ...mixedCase.map((tenant) => tenant.toLowerCase())])]
  const placeholders = candidates.map((_, index) => `$${index + 1}`).join(', ')

  for (const [table, keySets] of Object.entries(ROW_KEYS)) {
    for (const keys of keySets) {
      const selectedKeys = keys.map((key, index) => `${key} AS key_${index}`).join(', ')
      const groupedKeys = keys.join(', ')
      const { rows } = await db.query<{ canonical: string; variants: number } & Record<string, unknown>>(
        `SELECT lower(tenant_id) AS canonical, ${selectedKeys}, count(DISTINCT tenant_id) AS variants
         FROM ${table}
         WHERE tenant_id IN (${placeholders})
         GROUP BY lower(tenant_id), ${groupedKeys}
         HAVING count(DISTINCT tenant_id) > 1`,
        candidates
      )
      for (const row of rows) {
        const key = Object.fromEntries(keys.map((name, index) => [name, row[`key_${index}`]]))
        collisions.push({ kind: 'row', table, canonical: row.canonical, key })
      }
    }
  }
  return collisions
}

export async function inspectTenantMigration(db: Db, dataDir: string): Promise<TenantMigrationPlan> {
  const tenants = await listTenantIds(db)
  const journal = readJournal(dataDir)
  const directories = inspectDirectories(dataDir)

  const byCanonical = new Map<string, Set<string>>()
  for (const tenant of tenants.keys()) {
    const canonical = tenant.toLowerCase()
    const group = byCanonical.get(canonical) ?? new Set<string>()
    group.add(tenant)
    byCanonical.set(canonical, group)
  }
  const authorizedMoves = new Set<string>()
  for (const identity of directories.identities) {
    const canonical = identity.name.toLowerCase()
    const group = byCanonical.get(canonical) ?? new Set<string>()
    const resumed = isJournalResume(journal, identity, tenants)
    if (resumed) {
      group.add(canonical)
      authorizedMoves.add(identity.from)
    } else {
      group.add(identity.name)
    }
    byCanonical.set(canonical, group)
  }

  const mappings: TenantMapping[] = []
  const collisions: TenantMigrationCollision[] = [...directories.collisions]
  for (const [canonical, identitySet] of byCanonical) {
    const unique = [...identitySet].sort()
    const directoryVariants = directories.identities
      .filter((identity) => identity.name.toLowerCase() === canonical)
    const unownedDirectories = directoryVariants.filter((identity) =>
      identity.name !== canonical &&
      !tenants.has(identity.name) &&
      !authorizedMoves.has(identity.from)
    )
    if (
      !isValidTenantId(canonical) ||
      unique.some((tenant) => !isValidTenantId(tenant.toLowerCase())) ||
      unique.length > 1 ||
      unownedDirectories.length > 0
    ) {
      collisions.push({
        kind: 'identity',
        canonical,
        variants: unique,
        sources: [
          ...new Set(unique.flatMap((tenant) => [...(tenants.get(tenant) ?? [])])),
          ...directoryVariants.map(({ root, name }) => `${root}:${name}`),
        ].sort(),
      })
    } else if (unique[0] !== canonical) {
      mappings.push({ from: unique[0], to: canonical })
    }
  }

  const directoryMoves = directories.directoryMoves.filter((move) => {
    const identity = directories.identities.find((entry) => entry.from === move.from)
    return identity && (tenants.has(identity.name) || authorizedMoves.has(identity.from))
  })
  collisions.push(...await inspectRowCollisions(db, tenants))
  mappings.sort((a, b) => a.from.localeCompare(b.from))
  collisions.sort((a, b) => `${a.kind}:${a.canonical}:${a.table ?? ''}:${a.path ?? ''}`.localeCompare(
    `${b.kind}:${b.canonical}:${b.table ?? ''}:${b.path ?? ''}`
  ))
  return { mappings, collisions, directoryMoves }
}

function hasExactEntry(path: string): boolean {
  const parent = dirname(path)
  return existsSync(parent) && readdirSync(parent).includes(basename(path))
}

function assertMappingsMatch(expected: TenantMapping[], current: TenantMapping[]): void {
  const normalize = (mappings: TenantMapping[]) => mappings.map((mapping) => `${mapping.from}->${mapping.to}`).sort()
  if (JSON.stringify(normalize(expected)) !== JSON.stringify(normalize(current))) {
    throw new Error('tenant migration plan changed; rerun the dry-run')
  }
}

function assertDirectoryMovesMatch(
  expected: TenantMigrationPlan['directoryMoves'],
  current: TenantMigrationPlan['directoryMoves']
): void {
  const normalize = (moves: TenantMigrationPlan['directoryMoves']) => moves.map(({ from, to }) => `${from}->${to}`).sort()
  if (JSON.stringify(normalize(expected)) !== JSON.stringify(normalize(current))) {
    throw new Error('tenant directory plan changed; rerun the dry-run')
  }
}

function assertNoCollisions(plan: TenantMigrationPlan): void {
  if (plan.collisions.length === 0) return
  const details = plan.collisions.map((collision) => {
    const location = collision.table ?? collision.path ?? collision.canonical
    return `${collision.kind} collision at ${location}`
  }).join('; ')
  throw new Error(`tenant migration collision: ${details}`)
}

function persistJournal(dataDir: string, plan: TenantMigrationPlan): void {
  if (plan.directoryMoves.length === 0) return
  const existing = readJournal(dataDir)
  if (existing) {
    const mappings = new Set(existing.mappings.map(({ from, to }) => `${from}->${to}`))
    const directories = new Map(existing.directories.map((identity) => [
      `${identity.root}:${identity.name}->${identity.to}`,
      identity,
    ]))
    if (
      plan.mappings.some(({ from, to }) => !mappings.has(`${from}->${to}`)) ||
      plan.directoryMoves.some(({ from, to }) => {
        const root = basename(dirname(from))
        const identity = directories.get(`${root}:${basename(from)}->${basename(to)}`)
        if (!identity) return true
        const stat = lstatSync(from)
        return identity.dev !== stat.dev || identity.ino !== stat.ino
      })
    ) {
      throw new Error('tenant migration journal does not match the current plan')
    }
    return
  }

  const directories: JournalDirectory[] = plan.directoryMoves.map(({ from, to }) => {
    const root = basename(dirname(from))
    if (root !== 'workspaces' && root !== 'agent-sessions') {
      throw new Error('invalid tenant directory migration path')
    }
    const name = basename(from)
    const canonical = basename(to)
    if (!plan.mappings.some((mapping) => mapping.from === name && mapping.to === canonical)) {
      throw new Error('tenant directory has no matching database identity')
    }
    const stat = lstatSync(from)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`invalid tenant directory: ${from}`)
    return { root, name, to: canonical, dev: stat.dev, ino: stat.ino }
  })
  const journal: MigrationJournal = { version: 1, mappings: plan.mappings, directories }
  const path = journalPath(dataDir)
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(journal))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  if (process.platform !== 'win32') {
    const directoryFd = openSync(dirname(path), 'r')
    try {
      fsyncSync(directoryFd)
    } finally {
      closeSync(directoryFd)
    }
  }
}

function removeJournal(dataDir: string): void {
  try {
    lstatSync(journalPath(dataDir))
    unlinkSync(journalPath(dataDir))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

async function updateTenantRows(db: Db, mapping: TenantMapping): Promise<void> {
  for (const table of TENANT_TABLES) {
    if (table !== 'session_events') {
      await db.query(`UPDATE ${table} SET tenant_id = $1 WHERE tenant_id = $2`, [mapping.to, mapping.from])
      continue
    }
    const eventExpression = db.dialect === 'postgres'
      ? `CASE WHEN event ? 'tenantId' THEN jsonb_set(event, '{tenantId}', to_jsonb($1::text), true) ELSE event END`
      : `CASE WHEN json_type(event, '$.tenantId') IS NOT NULL THEN json_set(event, '$.tenantId', $1) ELSE event END`
    await db.query(
      `UPDATE session_events SET tenant_id = $1, event = ${eventExpression} WHERE tenant_id = $2`,
      [mapping.to, mapping.from]
    )
  }
}

export async function applyTenantMigration(
  db: Db,
  dataDir: string,
  expected: TenantMigrationPlan,
  renameDirectory: (from: string, to: string) => void = renameSync
): Promise<TenantMigrationPlan> {
  const current = await inspectTenantMigration(db, dataDir)
  assertNoCollisions(current)
  assertMappingsMatch(expected.mappings, current.mappings)
  assertDirectoryMovesMatch(expected.directoryMoves, current.directoryMoves)
  persistJournal(dataDir, current)

  await db.transaction(async (tx) => {
    const plan = await inspectTenantMigration(tx, dataDir)
    assertNoCollisions(plan)
    assertMappingsMatch(expected.mappings, plan.mappings)
    assertDirectoryMovesMatch(expected.directoryMoves, plan.directoryMoves)
    for (const mapping of plan.mappings) await updateTenantRows(tx, mapping)
  })

  try {
    for (const move of current.directoryMoves) {
      if (!hasExactEntry(move.from)) {
        if (hasExactEntry(move.to)) continue
        throw new Error(`missing tenant directory: ${move.from}`)
      }
      if (hasExactEntry(move.to)) throw new Error(`tenant directory collision: ${move.to}`)
      renameDirectory(move.from, move.to)
    }
  } catch (err) {
    throw new Error(`tenant database migration committed but directory migration incomplete; keep the daemon stopped and rerun: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }

  try {
    const final = await inspectTenantMigration(db, dataDir)
    assertNoCollisions(final)
    if (final.mappings.length > 0 || final.directoryMoves.length > 0) {
      throw new Error('tenant state is incomplete')
    }
    removeJournal(dataDir)
    return final
  } catch (err) {
    throw new Error(
      `tenant database migration committed but final verification failed; keep the daemon stopped and rerun or resolve: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    )
  }
}
