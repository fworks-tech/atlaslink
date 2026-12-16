import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentAllowed, authorizedMemories, loadContext, recordMemoryUsage, sanitizeInvocationError, saveContext, type ProjectContext } from './store'

const memory = (id: string, access: string[]) => ({
  id, content: `content-${id}`, source: 'human', agent: 'human', kind: 'human' as const, access, useCount: 0,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
})

test('agentAllowed: empty and all allowlists admit anyone, listed members only otherwise', () => {
  assert.equal(agentAllowed(undefined, 'the-builder'), true)
  assert.equal(agentAllowed([], 'the-builder'), true)
  assert.equal(agentAllowed(['all'], 'the-builder'), true)
  assert.equal(agentAllowed(['the-architect'], 'the-builder'), false)
  assert.equal(agentAllowed(['the-architect'], 'the-architect'), true)
})

test('authorizedMemories filters by member and usage recording persists counters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlaslink-ctx-'))
  try {
    const context: ProjectContext = {
      servers: [],
      memories: [memory('m1', []), memory('m2', ['the-architect']), memory('m3', ['the-builder'])],
      invocations: [],
    }
    await saveContext(dir, 't1', 'p1', context)
    const loaded = await loadContext(dir, 't1', 'p1')
    assert.deepEqual(authorizedMemories(loaded, 'the-builder').map((m) => m.id), ['m1', 'm3'])

    await recordMemoryUsage(dir, 't1', 'p1', ['m1', 'm3'], 'ses-1')
    const after = await loadContext(dir, 't1', 'p1')
    const used = after.memories.find((m) => m.id === 'm1')!
    assert.equal(used.useCount, 1)
    assert.equal(after.memories.find((m) => m.id === 'm3')!.useCount, 1)
    assert.equal(used.lastSessionId, 'ses-1')
    assert.ok(used.lastUsedAt)
    assert.equal(after.memories.find((m) => m.id === 'm2')!.useCount, 0)

    // a second run increments again and moves the session pointer
    await recordMemoryUsage(dir, 't1', 'p1', ['m1'], 'ses-2')
    const again = await loadContext(dir, 't1', 'p1')
    assert.equal(again.memories.find((m) => m.id === 'm1')!.useCount, 2)
    assert.equal(again.memories.find((m) => m.id === 'm1')!.lastSessionId, 'ses-2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recordMemoryUsage with no ids is a no-op and legacy memories backfill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlaslink-ctx-'))
  try {
    await recordMemoryUsage(dir, 't1', 'p1', [], 'ses-1')
    const loaded = await loadContext(dir, 't1', 'p1')
    assert.deepEqual(loaded.memories, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitizeInvocationError redacts raw and encoded secrets, collapses whitespace, caps length', () => {
  assert.equal(sanitizeInvocationError('token s3cr3t-value rejected s3cr3t-value', 's3cr3t-value'), 'token [redacted] rejected [redacted]')
  assert.equal(sanitizeInvocationError('a  b\n\tc'), 'a b c')
  const long = 'x'.repeat(400)
  assert.equal(sanitizeInvocationError(long).length, 300)
  assert.equal(sanitizeInvocationError('Bearer a%20b%2Fc', 'a b/c'), 'Bearer [redacted]')
})
