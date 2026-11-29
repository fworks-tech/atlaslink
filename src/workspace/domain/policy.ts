const RESERVED_PATHS = new Set([
  '.git',
  '.agenthood',
  '.agents',
  '.claude',
  '.githooks',
  'skills',
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
])

export function isReservedRepoPath(path: string): boolean {
  const first = path.split(/[\\/]/)[0].replace(/[. ]+$/g, '').toLowerCase()
  return RESERVED_PATHS.has(first)
}
