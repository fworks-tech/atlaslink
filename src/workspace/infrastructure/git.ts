import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { withWorkspaceLock } from './lock'
import { isReservedRepoPath } from '../domain/policy'

const execFileAsync = promisify(execFile)
const MAX_BUFFER = 10 * 1024 * 1024
const EMPTY_GIT_CONFIG = join(mkdtempSync(join(tmpdir(), 'atlaslink-git-config-')), 'config')
writeFileSync(EMPTY_GIT_CONFIG, '')

const IDENTITY_FLAGS = ['-c', 'user.name=atlaslink', '-c', 'user.email=atlaslink@localhost']
const COMMIT_REV = /^(HEAD|[0-9a-f]{7,40})$/i

interface GitOptions {
  /** Append fixed committer identity flags so commits never depend on ambient git config. */
  identity?: boolean
  /** Return stdout verbatim (needed for file content and diffs) instead of trimmed. */
  raw?: boolean
}

/**
 * Runs one git subcommand against a repository via argv array — never a
 * shell — so no argument can be reinterpreted as a shell metacharacter.
 *
 * @param repo - repository path passed to `git -C`
 * @param args - subcommand and its arguments, e.g. `['commit', '-m', msg]`
 * @param opts - see {@link GitOptions}
 * @returns stdout, trimmed unless `opts.raw` is set
 * @throws {Error} carrying git's stderr on any non-zero exit, or when the
 * `git` binary is not installed (ENOENT)
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key]
  }
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = EMPTY_GIT_CONFIG
  return env
}

async function git(repo: string, args: string[], opts: GitOptions = {}): Promise<string> {
  const flags = opts.identity ? IDENTITY_FLAGS : []
  const scoped = args[0] === 'init' ? [] : [`--git-dir=${join(repo, '.git')}`, `--work-tree=${repo}`]
  const { stdout } = await execFileAsync('git', ['-C', repo, ...scoped, ...flags, ...args], {
    maxBuffer: MAX_BUFFER,
    env: gitEnv(),
  })
  return opts.raw ? stdout : stdout.trim()
}

function unsafeConfigKey(key: string): boolean {
  return new Set([
    'core.fsmonitor', 'core.attributesFile', 'core.worktree', 'core.bare',
    'core.sshCommand', 'credential.helper', 'diff.external', 'gpg.program',
    'commit.gpgsign', 'tag.gpgsign', 'interactive.diffFilter', 'extensions.worktreeConfig',
  ]).has(key)
    || /^include(if\..*)?\.path$/.test(key)
    || /^filter\..*\.(clean|smudge|process|required)$/.test(key)
    || /^diff\..*\.(command|textconv)$/.test(key)
}

async function sanitizeRepoConfig(repo: string): Promise<void> {
  rmSync(join(repo, '.git', 'config.worktree'), { force: true })
  const hooksPath = join(repo, '.git', 'atlaslink-no-hooks')
  rmSync(hooksPath, { recursive: true, force: true })
  mkdirSync(hooksPath, { recursive: true })
  const configKeys = async (): Promise<Set<string>> => new Set(
    (await git(repo, ['config', '--local', '--name-only', '--list']))
      .split('\n').map((line) => line.trim()).filter(Boolean)
  )
  for (const key of await configKeys()) {
    if (/^include(if\..*)?\.path$/.test(key)) await git(repo, ['config', '--local', '--unset-all', key])
  }
  for (const key of await configKeys()) {
    if (unsafeConfigKey(key)) await git(repo, ['config', '--local', '--unset-all', key])
  }
  await git(repo, ['config', '--local', 'core.hooksPath', '.git/atlaslink-no-hooks'])
}

/**
 * Reports whether a path is a safe repository-relative file path — the rule
 * shared by read/revision validation and by the executor's parse of untrusted
 * session output before any write reaches the workspace.
 *
 * @param path - candidate path inside the workspace
 * @returns true when the path is non-empty, relative, and free of
 * `.`/`..`/empty segments, backslashes, or `.git` segments (writing git
 * metadata would let untrusted output register hooks)
 */
export function isSafeRepoPath(path: string): boolean {
  const segments = path.split('/')
  return (
    Boolean(path) &&
    !path.startsWith('/') &&
    !/^[A-Za-z]:/.test(path) &&
    !path.includes('\\') &&
    !segments.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git')
  )
}

function canonicalTarget(root: string, target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    // Resolve the nearest existing ancestor so Windows short aliases and
    // symlinked parents are visible before any directory is created.
  }
  const missing: string[] = []
  let current = dirname(target)
  for (;;) {
    try {
      return resolve(realpathSync.native(current), ...missing.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) throw new Error(`cannot resolve workspace target: ${target}`)
      missing.push(basename(current))
      current = parent
    }
  }
}

function assertAllowedTarget(root: string, target: string, rawPath: string): void {
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new Error(`refusing to write outside the workspace: ${JSON.stringify(rawPath)}`)
  }
  if (isReservedRepoPath(rel) || isReservedRepoPath(rawPath)) {
    throw new Error(`refusing reserved workspace path: ${JSON.stringify(rawPath)}`)
  }
  if (isSecretShapedPath(rel) || isSecretShapedPath(rawPath)) {
    throw new Error(`refusing credential-shaped path: ${JSON.stringify(rawPath)}`)
  }
}

export function resolveAllowedRepoPath(root: string, rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/')
  if (!isSafeRepoPath(normalized)) throw new Error(`Path traversal denied: ${JSON.stringify(rawPath)}`)
  const canonicalRoot = realpathSync.native(root)
  const target = canonicalTarget(canonicalRoot, join(canonicalRoot, normalized))
  assertAllowedTarget(canonicalRoot, target, rawPath)
  return target
}

export function assertNoMetadataLinks(root: string): void {
  const canonicalRoot = realpathSync.native(root)
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      const stat = lstatSync(fullPath, { throwIfNoEntry: false })
      if (!stat) continue
      if (stat.isSymbolicLink()) throw new Error(`workspace metadata contains a symlink: ${fullPath}`)
      if (stat.isDirectory()) walk(fullPath)
    }
  }
  for (const name of ['.git', '.agenthood']) {
    const dir = join(root, name)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`workspace metadata must be a real directory: ${dir}`)
    const rel = relative(canonicalRoot, realpathSync.native(dir))
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`workspace metadata escapes the root: ${dir}`)
    walk(dir)
  }
}

/**
 * Credential shapes the write path refuses and every commit path ignores —
 * one block so the regex and the gitignore globs cannot drift apart.
 * Refusing keeps secrets out of the workspace's immutable history, where
 * ADR-012 forbids the destructive scrub a leak would otherwise need.
 */
const SECRET_GLOBS = ['.env', '.env.*', '*.pem', 'id_*', '.ssh/']
const SECRET_BASE_RE = /^(\.env(\..*)?|.*\.pem|id_.*)$/

/**
 * Reports whether a path looks like credentials (see {@link SECRET_GLOBS}).
 *
 * @param path - candidate workspace-relative path
 * @returns true for dotenv files, private keys, and ssh material
 */
export function isSecretShapedPath(path: string): boolean {
  const segments = path.split(/[\\/]/)
  const base = segments[segments.length - 1].toLowerCase()
  return SECRET_BASE_RE.test(base) || segments.some((s) => s.toLowerCase() === '.ssh')
}

/**
 * Validates a repository-relative path before it is interpolated into a
 * `git show <rev>:<path>` revision string.
 *
 * @param path - candidate path inside the workspace
 * @returns the path unchanged when it cannot escape the repository
 * @throws {Error} when the path is empty, absolute, Windows-qualified, or
 * contains `.`/`..`/empty segments
 */
function safeRepoPath(path: string): string {
  if (!isSafeRepoPath(path)) throw new Error(`unsafe repo path: ${JSON.stringify(path)}`)
  return path
}

/**
 * Validates a revision argument before it reaches git's revision parser,
 * keeping `rev` free of range/option syntax (`~`, `..`, `-`, refspecs).
 *
 * @param rev - candidate revision: `HEAD` or a 7-40 character hex sha
 * @returns the revision unchanged when safe
 * @throws {Error} when the value is not a plain commit reference
 */
function safeRev(rev: string): string {
  if (!COMMIT_REV.test(rev)) throw new Error(`unsafe commit ref: ${JSON.stringify(rev)}`)
  return rev
}

/**
 * Reports whether HEAD resolves — i.e. the repository has at least one
 * commit (false on a freshly initialized, still-unborn branch).
 *
 * @param repo - repository to probe
 * @returns `true` when `git rev-parse --verify HEAD` succeeds
 */
async function hasHead(repo: string): Promise<boolean> {
  try {
    await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    return true
  } catch {
    return false
  }
}

/** Credential patterns seeded as the workspace's .gitignore — keeps secrets out of every commit path (#301 review). */
const GITIGNORE_SEED = [...SECRET_GLOBS, '.agenthood/', ''].join('\n')

async function stagedPaths(repo: string): Promise<string[]> {
  return (await git(repo, ['diff', '--cached', '--name-only', '-z'], { raw: true })).split('\0').filter(Boolean)
}

function excludedStagedPath(path: string): boolean {
  return (isReservedRepoPath(path) && path !== '.gitignore' && path !== '.gitattributes') || isSecretShapedPath(path)
}

async function assertNoForbiddenStaged(repo: string): Promise<void> {
  const path = (await stagedPaths(repo)).find((candidate) =>
    excludedStagedPath(candidate) && !candidate.startsWith('.agenthood/')
  )
  if (path) throw new Error(`refusing to stage reserved or credential-shaped path: ${JSON.stringify(path)}`)
}

async function removeExcludedStaged(repo: string): Promise<void> {
  const paths = (await stagedPaths(repo)).filter(excludedStagedPath)
  if (paths.length > 0) await git(repo, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...paths])
}

/**
 * Idempotent: creates the directory, initializes the repository, and records
 * one empty baseline commit so HEAD is always readable. Lazy by design —
 * called on first use, not at project creation, so auto-created projects
 * (inbox) never spawn repositories they do not use.
 *
 * @param repo - absolute workspace path (derive via `workspacePathFor`)
 * @returns resolves once the repository exists with a readable HEAD
 * @throws whatever git reports if init or the baseline commit fails
 */
export async function ensureWorkspace(repo: string): Promise<void> {
  await withWorkspaceLock(repo, async () => {
    const repoStat = lstatSync(repo, { throwIfNoEntry: false })
    if (repoStat && (!repoStat.isDirectory() || repoStat.isSymbolicLink())) throw new Error('workspace root must be a real directory')
    mkdirSync(repo, { recursive: true })
    assertNoMetadataLinks(repo)
    const gitDir = lstatSync(join(repo, '.git'), { throwIfNoEntry: false })
    if (gitDir && (!gitDir.isDirectory() || gitDir.isSymbolicLink())) throw new Error('workspace .git must be a real directory')
    const configStat = lstatSync(join(repo, '.git', 'config'), { throwIfNoEntry: false })
    if (configStat && (!configStat.isFile() || configStat.isSymbolicLink())) throw new Error('workspace git config must be a regular file')
    const ignoreStat = lstatSync(join(repo, '.gitignore'), { throwIfNoEntry: false })
    if (ignoreStat && (!ignoreStat.isFile() || ignoreStat.isSymbolicLink())) throw new Error('workspace .gitignore must be a regular file')
    if (!existsSync(join(repo, '.git'))) await git(repo, ['init'])
    await sanitizeRepoConfig(repo)
    const gitignore = join(repo, '.gitignore')
    if (!existsSync(gitignore)) writeFileSync(gitignore, GITIGNORE_SEED, 'utf8')
    else {
      const current = readFileSync(gitignore, 'utf8')
      const lines = new Set(current.split(/\r?\n/))
      const missing = [...SECRET_GLOBS, '.agenthood/'].filter((pattern) => !lines.has(pattern))
      if (missing.length > 0) {
        writeFileSync(gitignore, `${current}${current.endsWith('\n') ? '' : '\n'}${missing.join('\n')}\n`, 'utf8')
      }
    }
    if (await hasHead(repo)) return
    await git(repo, ['rm', '-r', '--cached', '--ignore-unmatch', '--', '.agenthood'])
    await assertNoForbiddenStaged(repo)
    await git(repo, ['add', '.gitignore'])
    await removeExcludedStaged(repo)
    await assertNoForbiddenStaged(repo)
    await git(repo, ['commit', '--no-verify', '--allow-empty', '-m', 'chore: initialize workspace'], { identity: true })
  })
}

/**
 * Commits everything currently written in the workspace as one change,
 * attributed via a `session: <id>` trailer so git history and the session
 * event log join on the same id (ADR-012). Runs under the per-workspace
 * lock and initializes the repository first if needed.
 *
 * @param repo - absolute workspace path (derive via `workspacePathFor`)
 * @param opts - commit intent: `message` (subject/body) and optional
 * `sessionId` attribution trailer
 * @returns the new commit sha; the current HEAD sha when nothing changed
 * @throws {Error} when the message is blank or `sessionId` contains a
 * newline (trailer injection); git errors propagate for init/commit failures
 */
export async function commitAll(repo: string, opts: { message: string; sessionId?: string }): Promise<string> {
  if (!opts.message.trim()) throw new Error('commit message must not be empty')
  if (opts.sessionId && /[\r\n]/.test(opts.sessionId)) throw new Error('sessionId must be a single line')
  return await withWorkspaceLock(repo, async () => {
    await ensureWorkspace(repo)
    await git(repo, ['rm', '-r', '--cached', '--ignore-unmatch', '--', '.agenthood'])
    await assertNoForbiddenStaged(repo)
    await git(repo, ['add', '-A', '--', '.'])
    await removeExcludedStaged(repo)
    await assertNoForbiddenStaged(repo)
    if (!(await git(repo, ['status', '--porcelain']))) return await git(repo, ['rev-parse', 'HEAD'])
    const message = opts.sessionId ? `${opts.message}\n\nsession: ${opts.sessionId}` : opts.message
    await git(repo, ['commit', '--no-verify', '-m', message], { identity: true })
    return await git(repo, ['rev-parse', 'HEAD'])
  })
}

/**
 * Applies a session's file writes as one locked batch: every file lands in
 * the working tree and the whole batch becomes a single commit carrying the
 * `session: <id>` attribution trailer, so git history and the session event
 * log join on the same id (ADR-012). Reentrant over {@link commitAll}'s own
 * lock acquisition.
 *
 * @param repo - absolute workspace path (derive via `workspacePathFor`)
 * @param writes - files to create or overwrite; repository-relative paths
 * @param opts - commit `message` and optional `sessionId` attribution trailer
 * @returns the new commit sha; the current HEAD sha when nothing changed
 * @throws {Error} when the batch is empty, a path fails `safeRepoPath`, or
 * git fails (message/sessionId rules are {@link commitAll}'s)
 */
export async function applySessionWrite(
  repo: string,
  writes: { path: string; content: string }[],
  opts: { message: string; sessionId?: string }
): Promise<string> {
  if (writes.length === 0) throw new Error('applySessionWrite requires at least one write')
  for (const write of writes) {
    safeRepoPath(write.path)
    if (isSecretShapedPath(write.path)) {
      throw new Error(`refusing credential-shaped path: ${JSON.stringify(write.path)}`)
    }
  }
  return await withWorkspaceLock(repo, async () => {
    await ensureWorkspace(repo)
    const root = realpathSync.native(repo)
    for (const write of writes) {
      const target = join(repo, write.path)
      assertAllowedTarget(root, canonicalTarget(root, target), write.path)
      const parent = dirname(target)
      mkdirSync(parent, { recursive: true })
      // Re-resolve after mkdir and before the write; the canonical relative path
      // also catches Windows short aliases such as GIT~1 -> .git.
      const resolvedParent = realpathSync.native(parent)
      assertAllowedTarget(root, resolve(resolvedParent, basename(target)), write.path)
      // lstat, not existsSync: a broken symlink must still be detected
      const stat = lstatSync(target, { throwIfNoEntry: false })
      if (stat?.isSymbolicLink()) {
        throw new Error(`refusing to write through symlink: ${JSON.stringify(write.path)}`)
      }
      writeFileSync(target, write.content, 'utf8')
    }
    return await commitAll(repo, opts)
  })
}

/**
 * Reads file content exactly as it exists at a pinned commit, independent
 * of what later writes did to the working tree.
 *
 * @param repo - absolute workspace path
 * @param commit - `HEAD` or a plain hex sha (validated, see `safeRev`)
 * @param path - repository-relative path (validated, see `safeRepoPath`)
 * @returns the blob content verbatim, or `null` when the path is absent at
 * that commit (callers on new read surfaces run `ensureWorkspace` first, so
 * infra faults throw there instead of surfacing here)
 * @throws {Error} when `commit` or `path` fail validation before git runs
 */
export async function readAt(repo: string, commit: string, path: string): Promise<string | null> {
  safeRev(commit)
  const rel = safeRepoPath(path)
  try {
    return await git(repo, ['show', `${commit}:${rel}`], { raw: true })
  } catch {
    return null
  }
}

/**
 * Lists every tracked file at a pinned commit — the read twin of {@link readAt}
 * for the files subgraph's list surface. Paths come back verbatim (newline-
 * separated; git cannot store newlines in names).
 *
 * @param repo - absolute workspace path
 * @param commit - `HEAD` or a plain hex sha (validated, see `safeRev`)
 * @returns repository-relative paths at that commit, empty for an empty tree
 * @throws {Error} when `commit` fails validation before git runs, or git fails
 */
export async function listAt(repo: string, commit: string): Promise<string[]> {
  safeRev(commit)
  const out = await git(repo, ['ls-tree', '-r', '--name-only', commit], { raw: true })
  return out.split('\n').filter((line) => line.length > 0)
}

/**
 * Produces the text diff between two revisions — the review artifact a
 * human or harness reads to judge what a session changed.
 *
 * @param repo - absolute workspace path
 * @param from - base revision (`HEAD` or hex sha, validated)
 * @param to - target revision (`HEAD` or hex sha, validated)
 * @returns unified diff text, verbatim from git
 * @throws {Error} when either revision fails validation, or git itself fails
 * (e.g. unknown sha)
 */
export async function diff(repo: string, from: string, to: string): Promise<string> {
  safeRev(from)
  safeRev(to)
  return await git(repo, ['diff', '--no-ext-diff', '--no-textconv', from, to], { raw: true })
}

/**
 * Recent history for the workspace panel — newest first, capped at 100.
 * Returns `[]` on a fresh workspace (unborn HEAD), never throws for that.
 *
 * @param repo - absolute workspace path
 * @param limit - max entries (1..100, defaults 20)
 */
export async function logCommits(repo: string, limit: number): Promise<Array<{ sha: string; at: string; message: string }>> {
  const n = Math.max(1, Math.min(Math.floor(limit) || 20, 100))
  try {
    const out = await git(repo, ['log', `-${n}`, '--format=%H%x1f%ct%x1f%s'], { raw: true })
    return out
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => {
        const [sha = '', at = '', message = ''] = line.split('')
        const epoch = Number(at)
        return { sha, at: Number.isFinite(epoch) ? new Date(epoch * 1000).toISOString() : '', message }
      })
  } catch {
    return []
  }
}
