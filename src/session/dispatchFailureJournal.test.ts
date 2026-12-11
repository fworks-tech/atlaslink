import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DispatchFailureJournal } from './dispatchFailureJournal'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlaslink-dispatch-failures-'))
}

test('journal records, lists, and survives a restart; first record wins', () => {
  const dataDir = tempDir()
  try {
    const journal = new DispatchFailureJournal(dataDir)
    journal.record({
      sessionId: 'ses-1',
      tenantId: 'default',
      correlationId: 'cor-1',
      error: 'aggregate read failed',
      recordedAt: '2026-01-01T00:00:00.000Z',
    })
    journal.record({
      sessionId: 'ses-1',
      tenantId: 'default',
      correlationId: 'cor-1',
      error: 'second error must not win',
      recordedAt: '2026-01-01T00:01:00.000Z',
    })

    const revived = new DispatchFailureJournal(dataDir)
    const entries = revived.list()
    assert.equal(entries.length, 1)
    assert.deepEqual(entries[0], {
      version: 1,
      sessionId: 'ses-1',
      tenantId: 'default',
      correlationId: 'cor-1',
      error: 'aggregate read failed',
      recordedAt: '2026-01-01T00:00:00.000Z',
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('journal remove deletes the entry and tolerates a missing one', () => {
  const dataDir = tempDir()
  try {
    const journal = new DispatchFailureJournal(dataDir)
    journal.record({ sessionId: 'ses-2', tenantId: 'default', correlationId: 'cor-2', error: 'boom' })
    assert.equal(journal.list().length, 1)

    journal.remove('ses-2')
    journal.remove('ses-2')
    assert.equal(journal.list().length, 0)
    assert.equal(existsSync(join(dataDir, 'dispatch-failures', 'ses-2.json')), false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('journal list skips corrupt entries instead of failing the drain', () => {
  const dataDir = tempDir()
  try {
    const journal = new DispatchFailureJournal(dataDir)
    journal.record({ sessionId: 'ses-3', tenantId: 'default', correlationId: 'cor-3', error: 'boom' })

    const dir = join(dataDir, 'dispatch-failures')
    writeFileSync(join(dir, 'ses-corrupt.json'), '{not-json')
    writeFileSync(join(dir, 'ses-wrong-shape.json'), JSON.stringify({ version: 2 }))

    const entries = journal.list()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].sessionId, 'ses-3')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('journal list rejects payloads that do not match their filename', () => {
  const dataDir = tempDir()
  try {
    const journal = new DispatchFailureJournal(dataDir)
    journal.record({ sessionId: 'ses-a', tenantId: 'default', correlationId: 'cor-a', error: 'real error' })

    const dir = join(dataDir, 'dispatch-failures')
    writeFileSync(
      join(dir, 'ses-b.json'),
      JSON.stringify({
        version: 1,
        sessionId: 'ses-a',
        tenantId: 'default',
        correlationId: 'cor-a',
        error: 'copied error',
        recordedAt: '2026-01-01T00:00:00.000Z',
      })
    )

    const entries = journal.list()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].sessionId, 'ses-a')
    assert.equal(entries[0].error, 'real error')
    // the mismatched file is left in place for inspection
    assert.equal(existsSync(join(dir, 'ses-b.json')), true)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('journal rejects session ids that would escape the journal directory', () => {
  const dataDir = tempDir()
  try {
    const journal = new DispatchFailureJournal(dataDir)
    assert.throws(() => journal.record({ sessionId: '../evil', tenantId: 'default', correlationId: 'cor-4', error: 'boom' }))
    assert.equal(journal.list().length, 0)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
