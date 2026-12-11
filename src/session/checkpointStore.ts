import { RunCheckpoint } from 'agenthood/dist/checkpoint/RunCheckpoint.js'
import type { CheckpointData, CheckpointStore } from 'agenthood/dist/checkpoint/RunCheckpoint.js'
import type { SessionBackend } from './sessionBackend'
import { DeltaChannel, DEFAULT_SNAPSHOT_EVERY, type CheckpointRow } from './deltaChannel'

/** Snapshot cadence for the delta channel — re-anchor every N persisted rows. */
export function snapshotEveryFromEnv(): number {
  const raw = Number(process.env.ATLASLINK_CHECKPOINT_SNAPSHOT_EVERY)
  return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_SNAPSHOT_EVERY
}

/** Checkpoint row key for a session — deterministic, so the resume link needs no schema. */
export function checkpointIdFor(correlationId: string): string {
  return RunCheckpoint.generateId(correlationId)
}

export const SANDBOX_POLICY = 'read-only-v1'

type SandboxedCheckpoint = CheckpointData & { atlaslinkSandbox?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function isUsage(value: unknown): boolean {
  if (!isRecord(value)) return false
  return ['promptTokens', 'completionTokens', 'totalTokens'].every((key) => {
    const amount = value[key]
    return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0
  })
}

function isMessage(value: unknown): boolean {
  if (!isRecord(value) || typeof value.content !== 'string') return false
  if (typeof value.role !== 'string' || !['system', 'user', 'assistant', 'tool'].includes(value.role)) return false
  if (value.toolCallId !== undefined && typeof value.toolCallId !== 'string') return false
  if (value.toolCalls !== undefined) {
    return Array.isArray(value.toolCalls) && value.toolCalls.every((call) =>
      isRecord(call) && typeof call.id === 'string' && typeof call.name === 'string' && Object.hasOwn(call, 'args')
    )
  }
  return true
}

function isCheckpoint(value: unknown, expectedId?: string): value is SandboxedCheckpoint {
  if (!isRecord(value) || value.atlaslinkSandbox !== SANDBOX_POLICY) return false
  if (typeof value.id !== 'string' || !value.id || (expectedId !== undefined && value.id !== expectedId)) return false
  if (typeof value.member !== 'string' || !value.member || typeof value.task !== 'string') return false
  if (typeof value.step !== 'number' || !Number.isInteger(value.step) || value.step < 0) return false
  if (!Array.isArray(value.messages) || !value.messages.every(isMessage)) return false
  if (!isUsage(value.usage) || typeof value.model !== 'string') return false
  if (!Array.isArray(value.activatedSkills) || !value.activatedSkills.every((skill) => typeof skill === 'string')) return false
  if (typeof value.status !== 'string' || !['running', 'completed', 'failed', 'interrupted'].includes(value.status)) return false
  return isTimestamp(value.createdAt) && isTimestamp(value.updatedAt)
}

export function isCompatibleCheckpoint(data: string, expectedId?: string): boolean {
  try {
    return isCheckpoint(JSON.parse(data), expectedId)
  } catch {
    return false
  }
}

/**
 * The CheckpointStore the daemon injects into the agenthood runner. The
 * runner's surface is synchronous, so this keeps a live in-memory mirror of
 * every checkpoint the loop touches; `persist`/`hydrate`/`drop` move rows
 * across the async backend boundary at lifecycle points (park, resume, prune).
 * The runner mutates its checkpoint object in place — the mirror intentionally
 * holds the same reference, and the JSON round-trip on persist/hydrate is the
 * isolation boundary.
 */
export class AtlasCheckpointStore implements CheckpointStore {
  #live = new Map<string, CheckpointData>()
  readonly channel: DeltaChannel

  constructor(private readonly backend: SessionBackend, snapshotEvery: number = snapshotEveryFromEnv()) {
    this.channel = new DeltaChannel(snapshotEvery)
  }

  load(id: string): CheckpointData | undefined {
    return this.#live.get(id)
  }

  save(data: CheckpointData): void {
    const sandboxed = data as SandboxedCheckpoint
    sandboxed.atlaslinkSandbox = SANDBOX_POLICY
    sandboxed.activatedSkills = []
    this.#live.set(data.id, sandboxed)
  }

  updateStatus(id: string, status: CheckpointData['status']): void {
    const current = this.#live.get(id)
    if (!current) return
    current.status = status
    current.updatedAt = new Date().toISOString()
  }

  async persist(id: string, sessionId: string): Promise<void> {
    const current = this.#live.get(id)
    if (!current) return
    const row = this.channel.plan(id, current)
    if (!row) return
    const persisted: CheckpointRow = { ...row, step: 0 }
    if (row.kind === 'delta') await this.backend.saveCheckpointDelta(id, sessionId, row.data)
    else await this.backend.saveCheckpoint(id, sessionId, row.data)
    this.channel.push(id, persisted)
  }

  async hydrate(id: string): Promise<boolean> {
    if (this.#live.has(id)) return true
    const row = await this.backend.loadCheckpoint(id).catch(() => null)
    if (!row || !isCompatibleCheckpoint(row.data, id)) return false
    const hydrated = JSON.parse(row.data) as SandboxedCheckpoint
    hydrated.activatedSkills = []
    this.#live.set(id, hydrated)
    return true
  }

  /**
   * Consume the durable row for an already-hydrated checkpoint: the live
   * mirror stays for the runner, the row goes away so the same resume can
   * never replay. Split from hydrate so callers can finish workspace setup
   * first — consuming before setup succeeds would lose the checkpoint with
   * no replay possible (#429). On delete failure the live mirror is kept
   * and false is returned.
   */
  async consume(id: string): Promise<boolean> {
    if (!this.#live.has(id)) return false
    this.channel.forget(id)
    try {
      await this.backend.deleteCheckpoint(id)
      return true
    } catch {
      return false
    }
  }

  async hydrateForResume(id: string): Promise<boolean> {
    if (!(await this.hydrate(id))) return false
    const consumed = await this.consume(id)
    if (!consumed) this.#live.delete(id)
    return consumed
  }

  async drop(id: string): Promise<void> {
    this.#live.delete(id)
    this.channel.forget(id)
    await this.backend.deleteCheckpoint(id)
  }
}
