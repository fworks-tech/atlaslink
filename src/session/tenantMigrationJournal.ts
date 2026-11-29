import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { isValidTenantId } from './tenant'
import type { TenantMigrationPlan } from './tenantMigration'

export type DirectoryRoot = 'workspaces' | 'agent-sessions'

export interface DirectoryIdentity {
  root: DirectoryRoot
  name: string
  from: string
  to: string
  dev: string
  ino: string
}

export interface JournalDirectory {
  root: DirectoryRoot
  name: string
  to: string
  dev: string
  ino: string
}

export interface MigrationJournal {
  version: 1
  mappings: TenantMigrationPlan['mappings']
  directories: JournalDirectory[]
}

export interface DirectoryInspection extends Pick<TenantMigrationPlan, 'collisions' | 'directoryMoves'> {
  identities: DirectoryIdentity[]
}

function journalPath(dataDir: string): string {
  return resolve(dataDir, '.tenant-migration-journal.json')
}

export function readJournal(dataDir: string): MigrationJournal | null {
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
      typeof dev !== 'string' ||
      typeof ino !== 'string'
    )
  ) {
    throw new Error('invalid tenant migration journal')
  }
  return journal
}

export function isJournalResume(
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

export function hasExactEntry(path: string): boolean {
  const parent = dirname(path)
  return existsSync(parent) && readdirSync(parent).includes(basename(path))
}

export function assertDirectoryIdentity(path: string, identity: JournalDirectory): void {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev.toString() !== identity.dev || stat.ino.toString() !== identity.ino) {
    throw new Error(`tenant directory identity changed: ${path}`)
  }
}

export function assertJournalDirectories(dataDir: string, journal: MigrationJournal, requireDestinations = false): void {
  for (const identity of journal.directories) {
    const root = resolve(dataDir, identity.root)
    const source = join(root, identity.name)
    const destination = join(root, identity.to)
    const hasSource = hasExactEntry(source)
    const hasDestination = hasExactEntry(destination)
    if (requireDestinations) {
      if (!hasDestination) throw new Error(`missing migrated tenant directory: ${destination}`)
      assertDirectoryIdentity(destination, identity)
    } else if (hasSource) {
      assertDirectoryIdentity(source, identity)
    } else if (hasDestination) {
      assertDirectoryIdentity(destination, identity)
    } else {
      throw new Error(`missing tenant directory: ${source}`)
    }
  }
}

export function syncDirectory(path: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function assertExistingJournalMatches(plan: TenantMigrationPlan, existing: MigrationJournal): void {
  const mappings = new Set(existing.mappings.map(({ from, to }) => `${from}->${to}`))
  const directories = new Map(existing.directories.map((identity) => [
    `${identity.root}:${identity.name}->${identity.to}`,
    identity,
  ]))
  const mismatch = plan.mappings.some(({ from, to }) => !mappings.has(`${from}->${to}`)) ||
    plan.directoryMoves.some(({ from, to }) => {
      const root = basename(dirname(from))
      const identity = directories.get(`${root}:${basename(from)}->${basename(to)}`)
      if (!identity) return true
      const stat = lstatSync(from, { bigint: true })
      return identity.dev !== stat.dev.toString() || identity.ino !== stat.ino.toString()
    })
  if (mismatch) throw new Error('tenant migration journal does not match the current plan')
}

function journalDirectories(plan: TenantMigrationPlan): JournalDirectory[] {
  return plan.directoryMoves.map(({ from, to }) => {
    const root = basename(dirname(from))
    if (root !== 'workspaces' && root !== 'agent-sessions') {
      throw new Error('invalid tenant directory migration path')
    }
    const name = basename(from)
    const canonical = basename(to)
    if (!plan.mappings.some((mapping) => mapping.from === name && mapping.to === canonical)) {
      throw new Error('tenant directory has no matching database identity')
    }
    const stat = lstatSync(from, { bigint: true })
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`invalid tenant directory: ${from}`)
    return { root, name, to: canonical, dev: stat.dev.toString(), ino: stat.ino.toString() }
  })
}

function publishJournal(dataDir: string, journal: MigrationJournal): void {
  const path = journalPath(dataDir)
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify(journal))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    linkSync(temporary, path)
    syncDirectory(dirname(path))
  } catch (err) {
    try {
      unlinkSync(temporary)
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError([err, cleanupError], 'failed to clean up tenant migration journal', { cause: cleanupError })
      }
    }
    throw err
  }
  unlinkSync(temporary)
}

export function persistJournal(dataDir: string, plan: TenantMigrationPlan): void {
  if (plan.directoryMoves.length === 0) return
  const existing = readJournal(dataDir)
  if (existing) {
    assertExistingJournalMatches(plan, existing)
    syncDirectory(dirname(journalPath(dataDir)))
    return
  }
  publishJournal(dataDir, { version: 1, mappings: plan.mappings, directories: journalDirectories(plan) })
}

export function syncJournalDestinations(dataDir: string, journal: MigrationJournal): void {
  const parents = new Set(journal.directories.map((entry) => resolve(dataDir, entry.root)))
  for (const parent of parents) syncDirectory(parent)
}

export function removeJournal(dataDir: string): void {
  try {
    lstatSync(journalPath(dataDir))
    unlinkSync(journalPath(dataDir))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}
