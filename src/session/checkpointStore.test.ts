import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AtlasCheckpointStore, checkpointIdFor, isCompatibleCheckpoint, SANDBOX_POLICY } from './checkpointStore'
import { SessionStore } from './sessionStore'
import type { CheckpointData } from 'agenthood/dist/checkpoint/RunCheckpoint.js'

function checkpoint(id: string, step: number): CheckpointData & { atlaslinkSandbox?: string } {
  return {
    id,
    member: 'the-builder',
    task: 'deploy',
    step,
    messages: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    model: 'mock',
    activatedSkills: [],
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

test('checkpointIdFor delegates to the runner generateId', () => {
  assert.equal(checkpointIdFor('cor-1'), 'cor-1')
})

test('sync mirror: save/load/updateStatus without touching the backend', async () => {
  const backend = new SessionStore()
  const store = new AtlasCheckpointStore(backend)
  assert.equal(store.load('cor-1'), undefined)

  store.save(checkpoint('cor-1', 2))
  assert.equal(store.load('cor-1')?.step, 2)

  store.updateStatus('cor-1', 'completed')
  assert.equal(store.load('cor-1')?.status, 'completed')

  // unknown id is a no-op, and nothing reached the backend
  store.updateStatus('cor-missing', 'failed')
  assert.equal(await backend.loadCheckpoint('cor-1'), null)
})

test('persist/hydrate round-trips through the backend', async () => {
  const backend = new SessionStore()
  const store = new AtlasCheckpointStore(backend)
  const row = checkpoint('cor-1', 4)
  store.save(row)

  await store.persist('cor-1', 'ses-1')
  assert.deepEqual(await backend.loadCheckpoint('cor-1'), {
    sessionId: 'ses-1',
    data: JSON.stringify(row),
  })
  assert.equal(row.atlaslinkSandbox, SANDBOX_POLICY)

  // a fresh mirror hydrates from the row
  const revived = new AtlasCheckpointStore(backend)
  assert.equal(await revived.hydrate('cor-1'), true)
  assert.equal(revived.load('cor-1')?.step, 4)

  assert.equal(await revived.hydrate('cor-missing'), false)
})

test('persist of an unmirrored id is a no-op', async () => {
  const backend = new SessionStore()
  const store = new AtlasCheckpointStore(backend)
  await store.persist('cor-missing', 'ses-1')
  assert.equal(await backend.loadCheckpoint('cor-missing'), null)
})

test('save stamps the containment policy and clears activated skills', () => {
  const store = new AtlasCheckpointStore(new SessionStore())
  const row = checkpoint('cor-1', 1)
  row.activatedSkills = ['old-skill']
  store.save(row)
  assert.equal(row.atlaslinkSandbox, SANDBOX_POLICY)
  assert.deepEqual(row.activatedSkills, [])
})

test('hydrate rejects legacy or malformed checkpoints', async () => {
  const backend = new SessionStore()
  await backend.saveCheckpoint('cor-legacy', 'ses-old', JSON.stringify(checkpoint('cor-legacy', 1)))
  await backend.saveCheckpoint('cor-bad', 'ses-bad', '{not-json')
  await backend.saveCheckpoint('cor-incomplete', 'ses-bad', JSON.stringify({ atlaslinkSandbox: SANDBOX_POLICY }))
  const store = new AtlasCheckpointStore(backend)
  assert.equal(await store.hydrate('cor-legacy'), false)
  assert.equal(await store.hydrate('cor-bad'), false)
  assert.equal(await store.hydrate('cor-incomplete'), false)
  assert.equal(store.load('cor-legacy'), undefined)
  assert.equal(isCompatibleCheckpoint(JSON.stringify(checkpoint('cor-new', 1))), false)
})

test('hydrateForResume consumes the row but keeps the live checkpoint for the runner', async () => {
  const backend = new SessionStore()
  const parked = new AtlasCheckpointStore(backend)
  parked.save(checkpoint('cor-1', 3))
  await parked.persist('cor-1', 'ses-1')

  const resumed = new AtlasCheckpointStore(backend)
  assert.equal(await resumed.hydrateForResume('cor-1'), true)
  assert.equal(await backend.loadCheckpoint('cor-1'), null)
  assert.equal(resumed.load('cor-1')?.step, 3)
})

test('hydrate loads the checkpoint without consuming the durable row', async () => {
  const backend = new SessionStore()
  const parked = new AtlasCheckpointStore(backend)
  parked.save(checkpoint('cor-1', 3))
  await parked.persist('cor-1', 'ses-1')

  const store = new AtlasCheckpointStore(backend)
  assert.equal(await store.hydrate('cor-1'), true)
  assert.equal(store.load('cor-1')?.step, 3)
  assert.notEqual(await backend.loadCheckpoint('cor-1'), null)
})

test('consume deletes the durable row but keeps the live checkpoint', async () => {
  const backend = new SessionStore()
  const parked = new AtlasCheckpointStore(backend)
  parked.save(checkpoint('cor-1', 3))
  await parked.persist('cor-1', 'ses-1')

  const store = new AtlasCheckpointStore(backend)
  assert.equal(await store.hydrate('cor-1'), true)
  assert.equal(await store.consume('cor-1'), true)
  assert.equal(await backend.loadCheckpoint('cor-1'), null)
  assert.equal(store.load('cor-1')?.step, 3)
})

test('consume keeps the live checkpoint when the row delete fails', async () => {
  class FlakyDeleteStore extends SessionStore {
    failDelete = false
    override async deleteCheckpoint(id: string): Promise<void> {
      if (this.failDelete) throw new Error('delete failed')
      return super.deleteCheckpoint(id)
    }
  }
  const backend = new FlakyDeleteStore()
  const parked = new AtlasCheckpointStore(backend)
  parked.save(checkpoint('cor-1', 3))
  await parked.persist('cor-1', 'ses-1')

  const store = new AtlasCheckpointStore(backend)
  assert.equal(await store.hydrate('cor-1'), true)
  backend.failDelete = true
  assert.equal(await store.consume('cor-1'), false)
  assert.equal(store.load('cor-1')?.step, 3)
  assert.notEqual(await backend.loadCheckpoint('cor-1'), null)
})

test('drop clears the mirror and the row', async () => {
  const backend = new SessionStore()
  const store = new AtlasCheckpointStore(backend)
  store.save(checkpoint('cor-1', 1))
  await store.persist('cor-1', 'ses-1')

  await store.drop('cor-1')
  assert.equal(store.load('cor-1'), undefined)
  assert.equal(await backend.loadCheckpoint('cor-1'), null)
})

test('checkpoint compatibility validates the full runner schema', () => {
  const valid = JSON.stringify({ ...checkpoint('cor-1', 0), atlaslinkSandbox: SANDBOX_POLICY })
  assert.equal(isCompatibleCheckpoint(valid, 'cor-1'), true)

  const malformed = [
    { ...checkpoint('cor-1', 0), model: undefined },
    { ...checkpoint('cor-1', -1) },
    { ...checkpoint('cor-1', 0), status: 'paused' },
    { ...checkpoint('cor-1', 0), status: ['running'] },
    { ...checkpoint('cor-1', 0), createdAt: 'not-a-date' },
    { ...checkpoint('cor-1', 0), activatedSkills: [1] },
    { ...checkpoint('cor-1', 0), usage: {} },
    { ...checkpoint('cor-1', 0), messages: [{ role: 'user', content: 1 }] },
    { ...checkpoint('cor-1', 0), messages: [{ role: ['user'], content: 'x' }] },
    { ...checkpoint('cor-1', 0), messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file' }] }] },
  ]
  for (const row of malformed) {
    assert.equal(isCompatibleCheckpoint(JSON.stringify({ ...row, atlaslinkSandbox: SANDBOX_POLICY }), 'cor-1'), false)
  }
})
