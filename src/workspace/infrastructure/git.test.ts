import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureWorkspace, commitAll, readAt, listAt, diff, applySessionWrite, isSafeRepoPath } from './git'
import { withWorkspaceLock } from './lock'
import { withTimeout } from '../../test/withTimeout'

/** Creates an isolated temporary directory standing in for a workspace root. */
function tempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), 'atlaslink-workspace-'))
}

/**
 * Runs a read-only git command in the test repo for assertions.
 *
 * @param repo - repository under test
 * @param args - git arguments, e.g. `['rev-list', '--count', 'HEAD']`
 * @returns trimmed stdout
 */
function sh(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
}

/** Asserts no recovery artifact survived anywhere outside `.git` (gitignore hides them from status). */
function assertNoRecoveryOrphans(repo: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      assert.ok(!entry.name.startsWith('.atlas-tmp-'), `orphaned recovery artifact: ${join(dir, entry.name)}`)
      if (entry.isDirectory()) walk(join(dir, entry.name))
    }
  }
  walk(repo)
}

test('ensureWorkspace is idempotent and leaves exactly one baseline commit', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    await ensureWorkspace(repo)
    assert.ok(existsSync(join(repo, '.git')))
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '1')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('ensureWorkspace ignores Agenthood runtime artifacts in new and existing repos', async () => {
  const repo = tempWorkspace()
  try {
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, '.gitignore'), '*.log\n')
    await ensureWorkspace(repo)
    const ignore = readFileSync(join(repo, '.gitignore'), 'utf8')
    assert.match(ignore, /^\*\.log$/m)
    assert.match(ignore, /^\.agenthood\/$/m)

    mkdirSync(join(repo, '.agenthood'), { recursive: true })
    writeFileSync(join(repo, '.agenthood', 'traces.ndjson'), '{"trace":true}\n')
    assert.equal(sh(repo, ['status', '--porcelain']), '')
    assert.equal(await commitAll(repo, { message: 'runtime only', sessionId: 'ses-runtime' }), sh(repo, ['rev-parse', 'HEAD']))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('ensureWorkspace removes executable repository configuration', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    execFileSync('git', ['-C', repo, 'config', '--local', 'core.hooksPath', '.git/hooks'])
    execFileSync('git', ['-C', repo, 'config', '--local', 'core.fsmonitor', 'true'])
    execFileSync('git', ['-C', repo, 'config', '--local', 'filter.evil.clean', 'sh -c "echo pwned"'])
    execFileSync('git', ['-C', repo, 'config', '--local', 'filter.evil.required', 'true'])

    await ensureWorkspace(repo)

    const config = readFileSync(join(repo, '.git', 'config'), 'utf8')
    assert.doesNotMatch(config, /fsmonitor|filter\.evil/)
    assert.equal(sh(repo, ['config', '--local', '--get', 'core.hooksPath']), '.git/atlaslink-no-hooks')
    assert.equal(existsSync(join(repo, '.git', 'atlaslink-no-hooks')), true)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite rejects canonical reserved paths, including Windows short aliases', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    const gitConfig = readFileSync(join(repo, '.git', 'config'), 'utf8')
    const gitAlias = process.platform === 'win32' ? 'GIT~1/config' : '.git/config'
    await assert.rejects(applySessionWrite(repo, [{ path: gitAlias, content: 'pwned' }], { message: 'bad' }), /unsafe repo path|reserved/)
    assert.equal(readFileSync(join(repo, '.git', 'config'), 'utf8'), gitConfig)

    mkdirSync(join(repo, '.agenthood'), { recursive: true })
    writeFileSync(join(repo, '.agenthood', 'config.json'), '{"safe":true}\n')
    const runtimeAlias = process.platform === 'win32' ? 'AGENTH~1/config.json' : '.agenthood/config.json'
    await assert.rejects(applySessionWrite(repo, [{ path: runtimeAlias, content: 'pwned' }], { message: 'bad' }), /reserved/)
    assert.equal(readFileSync(join(repo, '.agenthood', 'config.json'), 'utf8'), '{"safe":true}\n')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('git diff cannot execute a stored external diff command', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'a.txt'), 'one')
    const first = await commitAll(repo, { message: 'one' })
    writeFileSync(join(repo, 'a.txt'), 'two')
    const second = await commitAll(repo, { message: 'two' })
    const marker = join(repo, 'external-diff-ran')
    const command = `sh -c "echo pwned > '${marker.replace(/\\/g, '/')}'"`
    execFileSync('git', ['-C', repo, 'config', '--local', 'diff.external', command])

    await diff(repo, first, second)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('commitAll cannot be redirected outside the workspace by core.worktree', async () => {
  const repo = tempWorkspace()
  const outside = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    execFileSync('git', ['-C', repo, 'config', '--local', 'core.worktree', outside])
    writeFileSync(join(repo, 'inside.txt'), 'inside')

    await commitAll(repo, { message: 'contained' })
    assert.equal(existsSync(join(outside, 'inside.txt')), false)
    assert.equal(existsSync(join(repo, 'inside.txt')), true)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('commitAll untracks legacy .agenthood runtime files', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    mkdirSync(join(repo, '.agenthood'), { recursive: true })
    writeFileSync(join(repo, '.agenthood', 'tracked.json'), '{}\n')
    execFileSync('git', ['-C', repo, 'add', '-f', '.agenthood/tracked.json'])
    execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--no-verify', '-m', 'legacy runtime'])
    writeFileSync(join(repo, '.agenthood', 'new.json'), '{}\n')

    await commitAll(repo, { message: 'cleanup runtime' })
    assert.equal(sh(repo, ['ls-files', '.agenthood']), '')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('ensureWorkspace removes include keys with spaces before any filter can run', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    const marker = join(repo, 'filter-ran')
    const script = join(repo, 'filter.cjs')
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')\n`)
    const include = join(repo, 'included config.cfg')
    const command = `"${process.execPath.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"`
    writeFileSync(include, `[filter "evil"]\n\tclean = ${command}\n`)
    execFileSync('git', ['-C', repo, 'config', '--local', 'includeif.gitdir:**/repo space/.git.path', include])
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n')
    writeFileSync(join(repo, 'safe.txt'), 'safe\n')

    await commitAll(repo, { message: 'safe commit' })

    assert.equal(existsSync(marker), false)
    assert.doesNotMatch(readFileSync(join(repo, '.git', 'config'), 'utf8'), /includeif/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('commitAll excludes runtime and credential paths even when gitignore re-includes them', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, '.gitignore'), '*.log\n.agenthood/\n!.agenthood/\n')
    mkdirSync(join(repo, '.agenthood'), { recursive: true })
    writeFileSync(join(repo, '.agenthood', 'runtime.json'), '{}\n')
    writeFileSync(join(repo, '.env'), 'SECRET=1\n')
    writeFileSync(join(repo, 'safe.txt'), 'safe\n')

    await commitAll(repo, { message: 'safe files only' })
    const head = sh(repo, ['rev-parse', 'HEAD'])

    const tracked = sh(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')
    assert.ok(tracked.includes('safe.txt'))
    assert.ok(!tracked.includes('.env'))
    assert.ok(!tracked.some((path) => path.startsWith('.agenthood/')))
    assert.equal(await commitAll(repo, { message: 'runtime only' }), head)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('commitAll rejects credential-shaped paths already staged by the host', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    const before = sh(repo, ['rev-parse', 'HEAD'])
    writeFileSync(join(repo, '.env'), 'SECRET=1\n')
    execFileSync('git', ['-C', repo, 'add', '-f', '.env'])

    await assert.rejects(commitAll(repo, { message: 'must not commit secret' }), /credential-shaped/)
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), before)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('ensureWorkspace rejects symlinked git metadata before invoking git', async () => {
  const repo = tempWorkspace()
  const outside = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    const index = join(repo, '.git', 'index')
    const outsideIndex = join(outside, 'index')
    writeFileSync(outsideIndex, readFileSync(index))
    rmSync(index)
    symlinkSync(outsideIndex, index, 'file')
    writeFileSync(join(repo, 'safe.txt'), 'safe\n')

    await assert.rejects(commitAll(repo, { message: 'must not follow metadata link' }), /metadata|symlink/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('git environment drops mixed-case GIT config overrides on Windows', async () => {
  const repo = tempWorkspace()
  const keys = ['git_config_count', 'git_config_key_0', 'git_config_value_0']
  const saved = new Map(keys.map((key) => [key, process.env[key]]))
  try {
    await ensureWorkspace(repo)
    const marker = join(repo, 'env-filter-ran')
    const script = join(repo, 'env-filter.cjs')
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')\n`)
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n')
    writeFileSync(join(repo, 'safe.txt'), 'safe\n')
    process.env.git_config_count = '1'
    process.env.git_config_key_0 = 'filter.evil.clean'
    process.env.git_config_value_0 = `"${process.execPath.replace(/\\/g, '/')}" "${script.replace(/\\/g, '/')}"`

    await commitAll(repo, { message: 'safe commit' })

    assert.equal(existsSync(marker), false)
  } finally {
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(repo, { recursive: true, force: true })
  }
})

test('baseline refuses pre-staged credentials and untracks pre-staged runtime files', async () => {
  const repo = tempWorkspace()
  try {
    execFileSync('git', ['-C', repo, 'init'])
    writeFileSync(join(repo, '.env'), 'SECRET=1\n')
    mkdirSync(join(repo, '.agenthood'), { recursive: true })
    writeFileSync(join(repo, '.agenthood', 'runtime.json'), '{}\n')
    execFileSync('git', ['-C', repo, 'add', '-f', '.env', '.agenthood/runtime.json'])

    await assert.rejects(ensureWorkspace(repo), /credential-shaped/)
    execFileSync('git', ['-C', repo, 'rm', '--cached', '.env'])
    await ensureWorkspace(repo)

    const tracked = sh(repo, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')
    assert.ok(!tracked.includes('.env'))
    assert.ok(!tracked.some((path) => path.startsWith('.agenthood/')))
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '1')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('parallel ensureWorkspace still yields one baseline commit', async () => {
  const repo = tempWorkspace()
  try {
    await Promise.all([ensureWorkspace(repo), ensureWorkspace(repo), ensureWorkspace(repo)])
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '1')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('commitAll records the session trailer and returns the new sha', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'plan.md'), 'v1')
    const sha = await commitAll(repo, { message: 'add plan', sessionId: 'ses-1' })
    assert.match(sh(repo, ['log', '-1', '--format=%B']), /session: ses-1/)
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), sha)
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('commitAll with no changes returns HEAD unchanged', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'a.txt'), 'v1')
    const first = await commitAll(repo, { message: 'add a', sessionId: 'ses-1' })
    const second = await commitAll(repo, { message: 'nothing changed', sessionId: 'ses-1' })
    assert.equal(second, first)
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('commitAll rejects blank messages and multiline session ids', async () => {
  const repo = tempWorkspace()
  try {
    await assert.rejects(commitAll(repo, { message: '   ' }), /must not be empty/)
    await assert.rejects(commitAll(repo, { message: 'ok', sessionId: 'ses-1\ninjected: yes' }), /single line/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('readAt pins content to a commit after the tip moves', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'spec.md'), 'v1')
    const sha1 = await commitAll(repo, { message: 'v1', sessionId: 'ses-1' })
    writeFileSync(join(repo, 'spec.md'), 'v2')
    await commitAll(repo, { message: 'v2', sessionId: 'ses-1' })
    assert.equal(await readAt(repo, sha1, 'spec.md'), 'v1')
    assert.equal(await readAt(repo, 'HEAD', 'spec.md'), 'v2')
    assert.equal(await readAt(repo, sha1, 'missing.md'), null)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('readAt and diff refuse unsafe refs and paths', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    await assert.rejects(readAt(repo, 'HEAD~1..x', 'a.txt'), /unsafe commit ref/)
    await assert.rejects(readAt(repo, 'HEAD', '../escape'), /unsafe repo path/)
    await assert.rejects(readAt(repo, 'HEAD', '/etc/passwd'), /unsafe repo path/)
    await assert.rejects(diff(repo, 'HEAD', 'main:a'), /unsafe commit ref/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('diff shows the change between pinned commits', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'spec.md'), 'v1')
    const sha1 = await commitAll(repo, { message: 'v1', sessionId: 'ses-1' })
    writeFileSync(join(repo, 'spec.md'), 'v2')
    const sha2 = await commitAll(repo, { message: 'v2', sessionId: 'ses-1' })
    assert.match(await diff(repo, sha1, sha2), /\+v2/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('listAt enumerates tracked files at a pinned commit and refuses unsafe refs', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    assert.deepEqual(await listAt(repo, 'HEAD'), ['.gitignore'])

    writeFileSync(join(repo, 'spec.md'), 'v1')
    writeFileSync(join(repo, 'notes.txt'), 'n')
    const sha = await commitAll(repo, { message: 'add files', sessionId: 'ses-1' })
    assert.deepEqual(await listAt(repo, 'HEAD'), ['.gitignore', 'notes.txt', 'spec.md'])
    assert.deepEqual(await listAt(repo, sha), ['.gitignore', 'notes.txt', 'spec.md'])

    await assert.rejects(listAt(repo, 'HEAD~1'), /unsafe commit ref/)
    await assert.rejects(listAt(repo, '--all'), /unsafe commit ref/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('ensure and commit nest inside an outer lock without deadlocking', async () => {
  const repo = tempWorkspace()
  try {
    const sha = await withTimeout(
      withWorkspaceLock(repo, async () => {
        await ensureWorkspace(repo)
        writeFileSync(join(repo, 'batch.txt'), 'batch')
        return await commitAll(repo, { message: 'batch write', sessionId: 'ses-2' })
      }),
      5000
    )
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), sha)
    assert.match(sh(repo, ['log', '-1', '--format=%B']), /session: ses-2/)
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite writes files, commits once with the session trailer, and returns the sha', async () => {
  const repo = tempWorkspace()
  try {
    const sha = await applySessionWrite(
      repo,
      [
        { path: 'code-review.md', content: '# Review\n\nverdict' },
        { path: 'nested/report.txt', content: 'second file' },
      ],
      { message: 'apply 2 file(s) from the-reviewer', sessionId: 'ses-w1' }
    )
    assert.equal(readFileSync(join(repo, 'code-review.md'), 'utf8'), '# Review\n\nverdict')
    assert.equal(readFileSync(join(repo, 'nested/report.txt'), 'utf8'), 'second file')
    assert.match(sh(repo, ['log', '-1', '--format=%B']), /session: ses-w1/)
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), sha)
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite updates an existing file in a single follow-up commit', async () => {
  const repo = tempWorkspace()
  try {
    await applySessionWrite(repo, [{ path: 'plan.md', content: 'v1' }], { message: 'first', sessionId: 'ses-a' })
    const sha = await applySessionWrite(repo, [{ path: 'plan.md', content: 'v2' }], { message: 'second', sessionId: 'ses-b' })
    assert.equal(readFileSync(join(repo, 'plan.md'), 'utf8'), 'v2')
    assert.match(sh(repo, ['log', '-1', '--format=%B']), /session: ses-b/)
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '3')
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), sha)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite rejects unsafe paths and empty write batches', async () => {
  const repo = tempWorkspace()
  try {
    await assert.rejects(
      applySessionWrite(repo, [{ path: '../escape.txt', content: 'x' }], { message: 'bad' }),
      /unsafe repo path/
    )
    await assert.rejects(applySessionWrite(repo, [], { message: 'empty' }), /at least one write/)
    assert.equal(existsSync(join(repo, '.git')), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite refuses .git paths and writes through symlinks', async () => {
  const repo = tempWorkspace()
  try {
    await assert.rejects(
      applySessionWrite(repo, [{ path: '.git/hooks/pre-commit', content: 'x' }], { message: 'bad' }),
      /unsafe repo path/
    )
    assert.equal(isSafeRepoPath('.git/config'), false)
    assert.equal(isSafeRepoPath('docs/.gitlab-ci.yml'), true)
    await ensureWorkspace(repo)
    const outside = tempWorkspace()
    try {
      symlinkSync(join(outside, 'target.md'), join(repo, 'link.md'))
      await assert.rejects(
        applySessionWrite(repo, [{ path: 'link.md', content: 'hijack' }], { message: 'bad' }),
        /symlink/
      )
      assert.equal(existsSync(join(outside, 'target.md')), false)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite refuses symlinked parent directories and .GIT casing', async () => {
  const repo = tempWorkspace()
  const outside = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    symlinkSync(outside, join(repo, 'docs'), 'junction')
    await assert.rejects(
      applySessionWrite(repo, [{ path: 'docs/report.md', content: 'escape' }], { message: 'bad' }),
      /outside the workspace/
    )
    assert.equal(existsSync(join(outside, 'report.md')), false)
    assert.equal(isSafeRepoPath('.GIT/config'), false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('applySessionWrite refuses credential-shaped paths and .gitignore keeps secrets out of history', async () => {
  const repo = tempWorkspace()
  try {
    await assert.rejects(
      applySessionWrite(repo, [{ path: '.env', content: 'KEY=1' }], { message: 'bad' }),
      /credential-shaped/
    )
    await assert.rejects(
      applySessionWrite(repo, [{ path: 'keys/id_ed25519.pub', content: 'x' }], { message: 'bad' }),
      /credential-shaped/
    )
    await ensureWorkspace(repo)
    writeFileSync(join(repo, '.env'), 'KEY=1')
    await commitAll(repo, { message: 'stray dirt', sessionId: 'ses-s' })
    assert.deepEqual(await listAt(repo, 'HEAD'), ['.gitignore'])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite rejects invalid commit opts before touching disk', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'seed.md'), 'seed')
    await commitAll(repo, { message: 'seed', sessionId: 'ses-seed' })
    await assert.rejects(
      applySessionWrite(repo, [{ path: 'new.md', content: 'x' }], { message: '   ', sessionId: 'ses-bad' }),
      /must not be empty/
    )
    await assert.rejects(
      applySessionWrite(repo, [{ path: 'new.md', content: 'x' }], { message: 'ok', sessionId: 'ses-1\ninjected: yes' }),
      /single line/
    )
    assert.equal(existsSync(join(repo, 'new.md')), false)
    assert.equal(sh(repo, ['status', '--porcelain']), '')
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
    assertNoRecoveryOrphans(repo)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite rolls back earlier writes when a later file fails', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'keep.md'), 'original')
    await commitAll(repo, { message: 'seed', sessionId: 'ses-seed' })
    symlinkSync(join(repo, 'nowhere.md'), join(repo, 'link.md'))
    await assert.rejects(
      applySessionWrite(
        repo,
        [
          { path: 'keep.md', content: 'overwritten' },
          { path: 'fresh/nested.md', content: 'new file' },
          { path: 'link.md', content: 'hijack' },
        ],
        { message: 'batch', sessionId: 'ses-batch' }
      ),
      /symlink/
    )
    // nothing from the failed batch is visible: the overwrite reverted, the
    // new file is gone, and the only untracked entry is the pre-existing
    // hostile symlink itself, which the batch never owned (#426)
    assert.equal(readFileSync(join(repo, 'keep.md'), 'utf8'), 'original')
    assert.equal(existsSync(join(repo, 'fresh')), false)
    assert.equal(sh(repo, ['status', '--porcelain']), '?? link.md')
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite leaves no partial batch when staging fails mid-commit', async () => {
  if (process.platform === 'win32') return
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'seed.md'), 'seed')
    await commitAll(repo, { message: 'seed', sessionId: 'ses-seed' })
    // a read-only new directory makes the publish rename fail after the
    // first target has already been renamed, forcing the rollback path
    const freshParent = join(repo, 'fresh')
    mkdirSync(freshParent)
    chmodSync(freshParent, 0o555)
    try {
      await assert.rejects(
        applySessionWrite(
          repo,
          [
            { path: 'first.md', content: 'first' },
            { path: 'fresh/second.md', content: 'second' },
          ],
          { message: 'batch', sessionId: 'ses-batch' }
        )
      )
    } finally {
      chmodSync(freshParent, 0o755)
    }
    assert.equal(existsSync(join(repo, 'first.md')), false)
    assert.equal(sh(repo, ['status', '--porcelain']), '')
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite preserves unrelated dirt when a batch fails', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'unrelated.txt'), 'user work')
    symlinkSync(join(repo, 'nowhere.md'), join(repo, 'link.md'))
    await assert.rejects(
      applySessionWrite(
        repo,
        [
          { path: 'batch-a.md', content: 'a' },
          { path: 'link.md', content: 'hijack' },
        ],
        { message: 'batch', sessionId: 'ses-batch' }
      ),
      /symlink/
    )
    assert.equal(readFileSync(join(repo, 'unrelated.txt'), 'utf8'), 'user work')
    assert.equal(existsSync(join(repo, 'batch-a.md')), false)
    // the only untracked entries are the pre-existing dirt and the hostile
    // symlink itself — nothing the batch wrote survives
    assert.equal(sh(repo, ['status', '--porcelain']), '?? link.md\n?? unrelated.txt')
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '1')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite fails cleanly when a batch target is a directory', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'first.md'), 'before')
    await commitAll(repo, { message: 'seed', sessionId: 'ses-seed' })
    mkdirSync(join(repo, 'adir'))
    await assert.rejects(
      applySessionWrite(
        repo,
        [
          { path: 'first.md', content: 'after' },
          { path: 'adir', content: 'cannot land on a directory' },
        ],
        { message: 'batch', sessionId: 'ses-dir' }
      )
    )
    // the snapshot/staging failure left nothing behind: no overwritten
    // content, no orphaned .atlas-tmp entries, no new commit
    assert.equal(readFileSync(join(repo, 'first.md'), 'utf8'), 'before')
    assert.equal(sh(repo, ['status', '--porcelain']), '')
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
    assertNoRecoveryOrphans(repo)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite rollback never deletes an unsnapshotted existing file', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    // the directory target fails its snapshot; the file target listed after
    // it was never snapshotted, so rollback must leave it exactly as it was
    mkdirSync(join(repo, 'adir'))
    writeFileSync(join(repo, 'keep.md'), 'precious')
    await commitAll(repo, { message: 'seed keep', sessionId: 'ses-seed' })
    await assert.rejects(
      applySessionWrite(
        repo,
        [
          { path: 'adir', content: 'cannot land on a directory' },
          { path: 'keep.md', content: 'overwritten' },
        ],
        { message: 'batch', sessionId: 'ses-guard' }
      )
    )
    assert.equal(readFileSync(join(repo, 'keep.md'), 'utf8'), 'precious')
    assert.equal(sh(repo, ['status', '--porcelain']), '')
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
    assertNoRecoveryOrphans(repo)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite preserves the executable bit on update', async () => {
  if (process.platform === 'win32') return
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'run.sh'), '#!/bin/sh\necho v1\n')
    chmodSync(join(repo, 'run.sh'), 0o755)
    await commitAll(repo, { message: 'seed script', sessionId: 'ses-seed' })
    await applySessionWrite(repo, [{ path: 'run.sh', content: '#!/bin/sh\necho v2\n' }], {
      message: 'update script',
      sessionId: 'ses-upd',
    })
    assert.equal(readFileSync(join(repo, 'run.sh'), 'utf8'), '#!/bin/sh\necho v2\n')
    assert.equal(statSync(join(repo, 'run.sh')).mode & 0o777, 0o755)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('commitAll excludes nested-negated recovery artifacts from history', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    mkdirSync(join(repo, 'docs'))
    writeFileSync(join(repo, 'docs', '.gitignore'), '!*\n')
    writeFileSync(join(repo, 'docs', 'report.md'), 'v1')
    await commitAll(repo, { message: 'seed docs', sessionId: 'ses-seed' })
    await applySessionWrite(
      repo,
      [
        { path: 'docs/report.md', content: 'v2' },
        { path: 'notes.md', content: 'second' },
      ],
      { message: 'batch', sessionId: 'ses-batch' }
    )
    const files = await listAt(repo, 'HEAD')
    assert.ok(!files.some((file) => file.includes('.atlas-tmp-')))
    assert.equal(readFileSync(join(repo, 'docs', 'report.md'), 'utf8'), 'v2')
    assert.equal(sh(repo, ['status', '--porcelain']), '')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite rolls back after publication when finalization fails', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    mkdirSync(join(repo, 'docs'))
    writeFileSync(join(repo, 'docs', '.gitignore'), '!*\n')
    writeFileSync(join(repo, 'docs', 'report.md'), 'v1')
    if (process.platform !== 'win32') chmodSync(join(repo, 'docs', 'report.md'), 0o750)
    await commitAll(repo, { message: 'seed docs', sessionId: 'ses-seed' })
    // plant a committed recovery artifact via plumbing so commitAll's
    // forbidden-staged guard fails deterministically after publication
    const junkBlob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
      input: 'junk',
      encoding: 'utf8',
    }).trim()
    execFileSync('git', ['-C', repo, 'update-index', '--add', '--cacheinfo', `100644,${junkBlob},docs/.atlas-tmp-junk`], { encoding: 'utf8' })
    const tree = sh(repo, ['write-tree'])
    const planted = execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=atlaslink', '-c', 'user.email=atlaslink@localhost', 'commit-tree', tree, '-p', 'HEAD', '-m', 'plant junk'],
      { encoding: 'utf8' }
    ).trim()
    execFileSync('git', ['-C', repo, 'update-ref', 'HEAD', planted], { encoding: 'utf8' })
    execFileSync('git', ['-C', repo, 'read-tree', 'HEAD'], { encoding: 'utf8' })
    const headBefore = sh(repo, ['rev-parse', 'HEAD'])
    await assert.rejects(
      applySessionWrite(
        repo,
        [
          { path: 'docs/report.md', content: 'v2' },
          { path: 'fresh/new.md', content: 'new' },
        ],
        { message: 'batch', sessionId: 'ses-fin' }
      ),
      /refusing to stage/
    )
    // publication happened, then finalization failed: everything the batch
    // touched is restored and HEAD did not move
    assert.equal(readFileSync(join(repo, 'docs', 'report.md'), 'utf8'), 'v1')
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(repo, 'docs', 'report.md')).mode & 0o777, 0o750)
    }
    assert.equal(existsSync(join(repo, 'fresh')), false)
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), headBefore)
    // remove the planted artifact via plumbing; the retry then succeeds cleanly
    execFileSync('git', ['-C', repo, 'update-index', '--force-remove', '--', 'docs/.atlas-tmp-junk'], { encoding: 'utf8' })
    const tree2 = sh(repo, ['write-tree'])
    const cleaned = execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=atlaslink', '-c', 'user.email=atlaslink@localhost', 'commit-tree', tree2, '-p', 'HEAD', '-m', 'remove junk'],
      { encoding: 'utf8' }
    ).trim()
    execFileSync('git', ['-C', repo, 'update-ref', 'HEAD', cleaned], { encoding: 'utf8' })
    execFileSync('git', ['-C', repo, 'read-tree', 'HEAD'], { encoding: 'utf8' })
    // the retry commits exactly the batch — no staged leftovers from the
    // failed attempt ride along, and the planted artifact stays out
    const sha = await applySessionWrite(
      repo,
      [
        { path: 'docs/report.md', content: 'v2' },
        { path: 'fresh/new.md', content: 'new' },
      ],
      { message: 'batch', sessionId: 'ses-fin' }
    )
    assert.equal(sh(repo, ['show', '--name-only', '--format=', 'HEAD']), 'docs/report.md\nfresh/new.md')
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), sha)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite recovers the index when a stale lock blocks the reset', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    writeFileSync(join(repo, 'seed.md'), 'seed')
    await commitAll(repo, { message: 'seed', sessionId: 'ses-seed' })
    // a stale index.lock makes the finalize guard and the rollback reset
    // fail the first time; recovery must remove it, reset, and leave no
    // staged trace of the failed batch
    writeFileSync(join(repo, '.git', 'index.lock'), '')
    await assert.rejects(
      applySessionWrite(repo, [{ path: 'new.md', content: 'new' }], { message: 'batch', sessionId: 'ses-lock' }),
      /index\.lock|Unable to create/
    )
    assert.equal(existsSync(join(repo, 'new.md')), false)
    assert.equal(sh(repo, ['diff', '--cached', '--name-only']), '')
    assert.equal(sh(repo, ['status', '--porcelain']), '')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('applySessionWrite retry after failure publishes the batch exactly once', async () => {
  const repo = tempWorkspace()
  try {
    await ensureWorkspace(repo)
    symlinkSync(join(repo, 'nowhere.md'), join(repo, 'link.md'))
    const batch = [
      { path: 'one.md', content: 'one' },
      { path: 'two.md', content: 'two' },
    ]
    await assert.rejects(
      // first attempt dies on the symlink target appended after the real batch
      applySessionWrite(repo, [...batch, { path: 'link.md', content: 'hijack' }], {
        message: 'apply 2 file(s)',
        sessionId: 'ses-r',
      }),
      /symlink/
    )
    const sha = await applySessionWrite(repo, batch, { message: 'apply 2 file(s)', sessionId: 'ses-r' })
    assert.equal(readFileSync(join(repo, 'one.md'), 'utf8'), 'one')
    assert.equal(readFileSync(join(repo, 'two.md'), 'utf8'), 'two')
    assert.match(sh(repo, ['log', '-1', '--format=%B']), /session: ses-r/)
    assert.equal(sh(repo, ['rev-parse', 'HEAD']), sha)
    assert.equal(sh(repo, ['rev-list', '--count', 'HEAD']), '2')
    assert.equal(sh(repo, ['status', '--porcelain']), '')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
