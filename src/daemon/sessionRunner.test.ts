import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskRegistry } from '../tasks/taskRegistry'
import { SessionStore } from '../session/sessionStore'
import { AtlasCheckpointStore } from '../session/checkpointStore'
import { DispatchFailureJournal } from '../session/dispatchFailureJournal'
import { createSessionRunner } from './sessionRunner'
import type { SessionBackend } from '../session/sessionBackend'
import type { EventBroadcaster } from '../bridge/EventBroadcaster'
import type { LLMConfig } from 'agenthood/dist/llm/types.js'
import type { CheckpointData } from 'agenthood/dist/checkpoint/RunCheckpoint.js'

/** In-memory store with an outage toggle: while `down`, reads and CAS writes throw. */
class FlakyStore extends SessionStore {
  down = false
  failDeleteCheckpoint = false

  override withTenant(): SessionBackend {
    return this
  }

  override async deleteCheckpoint(id: string): Promise<void> {
    if (this.failDeleteCheckpoint) throw new Error('checkpoint delete unavailable')
    return super.deleteCheckpoint(id)
  }

  override async get(sessionId: string) {
    if (this.down) throw new Error('storage unavailable')
    return super.get(sessionId)
  }

  override async readModifyWrite(
    sessionId: string,
    expectedVersion: number,
    mutator: Parameters<SessionBackend['readModifyWrite']>[2]
  ) {
    if (this.down) throw new Error('storage unavailable')
    return super.readModifyWrite(sessionId, expectedVersion, mutator)
  }
}

function checkpointRow(id: string): CheckpointData & { atlaslinkSandbox?: string } {
  return {
    id,
    member: 'the-builder',
    task: 'deploy',
    step: 3,
    messages: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    model: 'mock',
    activatedSkills: [],
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

interface Harness {
  dataDir: string
  backend: FlakyStore
  registry: TaskRegistry
  journal: DispatchFailureJournal
  calls: { runSession: number }
  sent: { type: string; error?: unknown }[]
  broadcaster: EventBroadcaster
  runner: ReturnType<typeof createSessionRunner>
  cleanup(): void
}

function harness(opts?: {
  prepare?: (params: { sessionId: string }) => Promise<string>
  onRun?: (sessionId: string) => void
}): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), 'atlaslink-runner-'))
  const backend = new FlakyStore()
  const registry = new TaskRegistry()
  const calls = { runSession: 0 }
  const sent: { type: string; error?: unknown }[] = []
  const broadcaster = {
    emit: (envelope: { type: string; error?: unknown }) => {
      sent.push(envelope)
    },
  } as unknown as EventBroadcaster
  const runner = createSessionRunner({
    registry,
    backend,
    broadcaster,
    dataDir,
    agenthoodConfig: {} as LLMConfig,
    prepareSessionRoot: async (params) => (opts?.prepare ? opts.prepare(params) : join(dataDir, 'root')),
    runSession: async (params) => {
      calls.runSession++
      opts?.onRun?.(params.session.id)
      params.registry.start(params.session.id)
      return params.registry.succeed(params.session.id, { output: 'done' })
    },
    finalizeWorkspace: async () => undefined,
  })
  return {
    dataDir,
    backend,
    registry,
    journal: new DispatchFailureJournal(dataDir),
    calls,
    sent,
    broadcaster,
    runner,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  }
}

async function persistedSession(
  h: Harness,
  params: { id: string; correlationId: string; resume?: { checkpointId: string; reply: string }; resumeOf?: string }
): Promise<void> {
  h.registry.create({
    member: 'the-builder',
    prompt: 'do the thing',
    tenantId: 'default',
    persisted: true,
    id: params.id,
    correlationId: params.correlationId,
    ...(params.resume ? { resume: params.resume } : {}),
  })
  await h.backend.append({
    type: 'session.created',
    sessionId: params.id,
    correlationId: params.correlationId,
    at: '2026-01-01T00:00:00.000Z',
    member: 'the-builder',
    prompt: 'do the thing',
    tenantId: 'default',
    ...(params.resumeOf ? { resumeOf: params.resumeOf } : {}),
  })
}

test('seed read outage journals the failure; a fresh runner reconciles it after recovery', async () => {
  const h = harness()
  try {
    await persistedSession(h, { id: 'ses-1', correlationId: 'cor-1' })
    h.backend.down = true
    await h.runner.run('ses-1')

    assert.equal(h.registry.get('ses-1')!.status, 'failed')
    const entries = h.journal.list()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].sessionId, 'ses-1')
    assert.match(entries[0].error, /storage unavailable/)

    // storage recovers; the durable aggregate is still queued until reconcile
    h.backend.down = false
    assert.equal((await h.backend.get('ses-1'))!.status, 'queued')

    // simulate a restart during the outage: a new runner over the same journal
    const revived = createSessionRunner({
      registry: h.registry,
      backend: h.backend,
      broadcaster: h.broadcaster,
      dataDir: h.dataDir,
      agenthoodConfig: {} as LLMConfig,
      finalizeWorkspace: async () => undefined,
    })
    await revived.reconcile()

    const aggregate = (await h.backend.get('ses-1'))!
    assert.equal(aggregate.status, 'failed')
    assert.match(aggregate.error ?? '', /storage unavailable/)
    assert.equal(aggregate.interaction.filter((turn) => turn.content.startsWith('Error:')).length, 1)
    assert.equal(h.journal.list().length, 0)
    // live clients are notified exactly when the replay changes the aggregate
    const failedNotices = h.sent.filter((e) => e.type === 'session.failed')
    assert.equal(failedNotices.length, 1)
    assert.match(String(failedNotices[0].error), /storage unavailable/)

    // replaying reconcile stays idempotent (no second notice, no second turn)
    await revived.reconcile()
    const replayed = (await h.backend.get('ses-1'))!
    assert.equal(replayed.interaction.filter((turn) => turn.content.startsWith('Error:')).length, 1)
    assert.equal(h.sent.filter((e) => e.type === 'session.failed').length, 1)
  } finally {
    h.cleanup()
  }
})

test('the next successful dispatch drains journaled failures from the outage', async () => {
  const h = harness()
  try {
    await persistedSession(h, { id: 'ses-1', correlationId: 'cor-1' })
    h.backend.down = true
    await h.runner.run('ses-1')
    assert.equal(h.journal.list().length, 1)

    h.backend.down = false
    await persistedSession(h, { id: 'ses-2', correlationId: 'cor-2' })
    await h.runner.run('ses-2')

    assert.equal(h.registry.get('ses-2')!.status, 'succeeded')
    // dispatch triggers the drain without awaiting it (a stuck replay must
    // never block the serial queue), so poll until it lands
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if ((await h.backend.get('ses-1'))?.status === 'failed' && h.journal.list().length === 0) break
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal((await h.backend.get('ses-1'))!.status, 'failed')
    assert.equal(h.journal.list().length, 0)
  } finally {
    h.cleanup()
  }
})

test('a failure mirror that throws during the outage is journaled, not lost', async () => {
  const h = harness({
    prepare: async () => {
      h.backend.down = true
      throw new Error('sandbox unavailable')
    },
  })
  try {
    await persistedSession(h, { id: 'ses-1', correlationId: 'cor-1' })
    await h.runner.run('ses-1')

    assert.equal(h.registry.get('ses-1')!.status, 'failed')
    assert.equal(h.journal.list().length, 1)
    assert.match(h.journal.list()[0].error, /sandbox unavailable/)

    h.backend.down = false
    // the running mirror committed before setup failed; without reconcile
    // the aggregate would strand at running after the queue item was consumed
    assert.equal((await h.backend.get('ses-1'))!.status, 'running')
    await h.runner.reconcile()
    assert.equal((await h.backend.get('ses-1'))!.status, 'failed')
    assert.equal(h.journal.list().length, 0)
  } finally {
    h.cleanup()
  }
})

async function resumeFixture(h: Harness): Promise<void> {
  await persistedSession(h, { id: 'ses-orig', correlationId: 'cor-orig' })
  await persistedSession(h, {
    id: 'ses-fol',
    correlationId: 'cor-fol',
    resumeOf: 'ses-orig',
    resume: { checkpointId: 'cor-orig', reply: 'yes, ship it' },
  })
  const parked = new AtlasCheckpointStore(h.backend)
  parked.save(checkpointRow('cor-orig'))
  await parked.persist('cor-orig', 'ses-orig')
}

test('checkpoint is not consumed when workspace setup fails', async () => {
  const h = harness({
    prepare: async () => {
      throw new Error('workspace hardening failed')
    },
  })
  try {
    await resumeFixture(h)
    await h.runner.run('ses-fol')

    assert.equal(h.calls.runSession, 0)
    assert.equal(h.registry.get('ses-fol')!.status, 'failed')
    assert.equal((await h.backend.get('ses-fol'))!.status, 'failed')
    // the durable checkpoint row survives for a later follow-up
    assert.notEqual(await h.backend.loadCheckpoint('cor-orig'), null)
  } finally {
    h.cleanup()
  }
})

test('a reconcile trigger received during an active drain queues a follow-up pass', async () => {
  const h = harness()
  try {
    await persistedSession(h, { id: 'ses-1', correlationId: 'cor-1' })
    await persistedSession(h, { id: 'ses-2', correlationId: 'cor-2' })
    h.journal.record({ sessionId: 'ses-1', tenantId: 'default', correlationId: 'cor-1', error: 'first failure' })

    const pass = h.runner.reconcile()
    // journaled after the in-flight pass took its journal snapshot: joining
    // the same promise must not lose this entry
    h.journal.record({ sessionId: 'ses-2', tenantId: 'default', correlationId: 'cor-2', error: 'second failure' })
    await h.runner.reconcile()
    await pass

    assert.equal((await h.backend.get('ses-1'))!.status, 'failed')
    assert.equal((await h.backend.get('ses-2'))!.status, 'failed')
    assert.equal(h.journal.list().length, 0)
  } finally {
    h.cleanup()
  }
})

test('a checkpoint whose row cannot be consumed fails setup instead of starting the run', async () => {
  const h = harness()
  try {
    await resumeFixture(h)
    h.backend.failDeleteCheckpoint = true
    await h.runner.run('ses-fol')

    assert.equal(h.calls.runSession, 0)
    assert.equal(h.registry.get('ses-fol')!.status, 'failed')
    assert.equal((await h.backend.get('ses-fol'))!.status, 'failed')
    // the row was never consumed, so it stays replayable
    assert.notEqual(await h.backend.loadCheckpoint('cor-orig'), null)
  } finally {
    h.cleanup()
  }
})

test('checkpoint is consumed once workspace setup succeeds', async () => {
  const h = harness()
  try {
    await resumeFixture(h)
    await h.runner.run('ses-fol')

    assert.equal(h.calls.runSession, 1)
    assert.equal(h.registry.get('ses-fol')!.status, 'succeeded')
    assert.equal((await h.backend.get('ses-fol'))!.status, 'succeeded')
    assert.equal(await h.backend.loadCheckpoint('cor-orig'), null)
  } finally {
    h.cleanup()
  }
})
