import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as workspace from './index'

test('workspace module exposes only the safe surface', () => {
  assert.deepEqual(Object.keys(workspace).sort(), [
    'applySessionWrite',
    'assertNoMetadataLinks',
    'blobShaAt',
    'commitAll',
    'diff',
    'ensureWorkspace',
    'headSha',
    'isIgnoredRepoPath',
    'isReservedRepoPath',
    'isSafeRepoPath',
    'isSecretShapedPath',
    'isTrackedAtHead',
    'listAt',
    'logCommits',
    'readAt',
    'resetIndexToHead',
    'resolveAllowedRepoPath',
    'withWorkspaceLock',
    'workspacePathFor',
    'workspaceRootFor',
  ])
})
