import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentAllowed, authorizedMemories, loadContext, recordMemoryUsage, saveContext, type ProjectContext } from './store'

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
    assert.equal(used.lastSessionId, 'ses-1')
    assert.ok(used.lastUsedAt)
    assert.equal(after.memories.find((m) => m.id === 'm2')!.useCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
