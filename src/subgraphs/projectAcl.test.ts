import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cleanup, createAuthStore, jsonRequest, startServer, tmpDataDir } from '../test/serverHarness'
import { DEFAULT_TENANT_ID } from '../session/tenant'
import { workspacePathFor, workspaceRootFor } from '../workspace'

const JWT_SECRET = 'graphql-acl-test-secret-32-bytes!!'

type Subgraph = 'session' | 'task' | 'files'

interface GraphResult {
  data?: Record<string, unknown> | null
  errors?: { message: string; path?: (string | number)[]; extensions?: { code?: string } }[]
}

interface Identity {
  token: string
  userId: string
  tenantId: string
}

async function gql(
  port: number,
  subgraph: Subgraph,
  query: string,
  variables?: Record<string, unknown>,
  headers?: Record<string, string>
): Promise<GraphResult> {
  const res = await jsonRequest(port, 'POST', `/v1/graphql/${subgraph}`, { query, variables }, headers)
  assert.equal(res.status, 200, `graph endpoint must answer 200: ${res.body}`)
  return JSON.parse(res.body) as GraphResult
}

async function register(port: number, email: string): Promise<Identity> {
  await jsonRequest(port, 'POST', '/v1/auth/register', { email, password: 'password123' })
  const login = JSON.parse((await jsonRequest(port, 'POST', '/v1/auth/login', { email, password: 'password123' })).body)
  return { token: login.token, userId: login.user.id, tenantId: login.user.tenant_id }
}

function auth(identity: Identity): Record<string, string> {
  return { authorization: `Bearer ${identity.token}` }
}

async function createProject(port: number, identity: Identity, name: string): Promise<string> {
  const res = await jsonRequest(port, 'POST', '/v1/projects', { name }, auth(identity))
  assert.equal(res.status, 201, res.body)
  return (JSON.parse(res.body) as { project: { id: string } }).project.id
}

async function createSession(port: number, identity: Identity, projectId: string): Promise<string> {
  const res = await jsonRequest(
    port,
    'POST',
    '/v1/tasks',
    { member: 'the-builder', prompt: 'private graphql work', projectId },
    auth(identity)
  )
  assert.equal(res.status, 201, res.body)
  return (JSON.parse(res.body) as { session: { sessionId: string } }).session.sessionId
}

async function addMember(port: number, owner: Identity, projectId: string, userId: string, role: string): Promise<void> {
  const res = await jsonRequest(port, 'PUT', `/v1/projects/${projectId}/members`, { userId, role }, auth(owner))
  assert.equal(res.status, 200, res.body)
}

async function fixture() {
  const dir = tmpDataDir()
  const { authStore, close: closeAuth } = await createAuthStore()
  const srv = await startServer(dir, { authStore, jwtSecret: JWT_SECRET })
  try {
    const owner = await register(srv.port, 'graph-owner@example.com')
    const viewer = await register(srv.port, 'graph-viewer@example.com')
    const editor = await register(srv.port, 'graph-editor@example.com')
    const outsider = await register(srv.port, 'graph-outsider@example.com')
    const projectId = await createProject(srv.port, owner, 'private graph project')
    const sessionId = await createSession(srv.port, owner, projectId)
    await addMember(srv.port, owner, projectId, viewer.userId, 'viewer')
    await addMember(srv.port, owner, projectId, editor.userId, 'editor')
    const outsiderProjectId = await createProject(srv.port, outsider, 'outsider project')
    const outsiderSessionId = await createSession(srv.port, outsider, outsiderProjectId)
    return {
      dir,
      srv,
      owner,
      viewer,
      editor,
      outsider,
      projectId,
      sessionId,
      outsiderProjectId,
      outsiderSessionId,
      close: async () => {
        await srv.close()
        closeAuth()
        cleanup(dir)
      },
    }
  } catch (error) {
    await srv.close()
    closeAuth()
    cleanup(dir)
    throw error
  }
}

function assertCode(result: GraphResult, code: string): void {
  assert.equal(result.errors?.[0]?.extensions?.code, code, JSON.stringify(result))
}

test('session GraphQL enforces project ACL on reads, collections, events, and mutations', async () => {
  const f = await fixture()
  try {
    await createSession(f.srv.port, f.owner, f.projectId)
    const ownerRead = await gql(
      f.srv.port,
      'session',
      'query ($id: ID!) { session(id: $id) { id projectId } }',
      { id: f.sessionId },
      auth(f.owner)
    )
    assert.deepEqual(ownerRead.data?.session, { id: f.sessionId, projectId: f.projectId })

    const hidden = await gql(
      f.srv.port,
      'session',
      'query ($id: ID!) { session(id: $id) { id projectId } }',
      { id: f.sessionId },
      auth(f.outsider)
    )
    assert.equal(hidden.data?.session, null)
    assert.equal(hidden.errors, undefined)

    const deniedList = await gql(
      f.srv.port,
      'session',
      'query ($projectId: ID!) { sessions(projectId: $projectId) { total sessions { id } } }',
      { projectId: f.projectId },
      auth(f.outsider)
    )
    assertCode(deniedList, '404')

    const visibleList = await gql(
      f.srv.port,
      'session',
      'query { sessions { total sessions { id projectId } } }',
      undefined,
      auth(f.outsider)
    )
    assert.deepEqual(visibleList.data?.sessions, {
      total: 1,
      sessions: [{ id: f.outsiderSessionId, projectId: f.outsiderProjectId }],
    })
    const firstVisiblePage = await gql(
      f.srv.port,
      'session',
      'query { sessions(limit: 1) { total sessions { id } } }',
      undefined,
      auth(f.outsider)
    )
    assert.deepEqual(firstVisiblePage.data?.sessions, { total: 1, sessions: [{ id: f.outsiderSessionId }] })

    for (const query of [
      `query { sessionEvents(sessionId: "${f.sessionId}") { type } }`,
      `query { roomMembers(sessionId: "${f.sessionId}") { id } }`,
    ]) {
      assertCode(await gql(f.srv.port, 'session', query, undefined, auth(f.outsider)), '404')
    }

    const outsiderMutations = [
      `mutation { cancelSession(id: "${f.sessionId}") { status } }`,
      `mutation { appendMessage(sessionId: "${f.sessionId}", content: "intruder") { status } }`,
      `mutation { askFollowup(sessionId: "${f.sessionId}", question: "intruder") { status } }`,
      `mutation { steerSession(sessionId: "${f.sessionId}", content: "intruder") { status } }`,
      `mutation { replyToParked(sessionId: "${f.sessionId}", reply: "intruder") { status } }`,
    ]
    for (const mutation of outsiderMutations) {
      assertCode(await gql(f.srv.port, 'session', mutation, undefined, auth(f.outsider)), '404')
    }

    const viewerMutations = [
      `mutation { cancelSession(id: "${f.sessionId}") { status } }`,
      `mutation { appendMessage(sessionId: "${f.sessionId}", content: "viewer") { status } }`,
      `mutation { askFollowup(sessionId: "${f.sessionId}", question: "viewer") { status } }`,
      `mutation { steerSession(sessionId: "${f.sessionId}", content: "viewer") { status } }`,
      `mutation { replyToParked(sessionId: "${f.sessionId}", reply: "viewer") { status } }`,
    ]
    for (const mutation of viewerMutations) {
      assertCode(await gql(f.srv.port, 'session', mutation, undefined, auth(f.viewer)), '403')
    }

    const viewerCreate = await gql(
      f.srv.port,
      'session',
      'mutation ($projectId: ID!) { createSession(member: "the-builder", prompt: "viewer", projectId: $projectId) { id } }',
      { projectId: f.projectId },
      auth(f.viewer)
    )
    assertCode(viewerCreate, '403')

    const outsiderCreate = await gql(
      f.srv.port,
      'session',
      'mutation ($projectId: ID!) { createSession(member: "the-builder", prompt: "outsider", projectId: $projectId) { id } }',
      { projectId: f.projectId },
      auth(f.outsider)
    )
    assertCode(outsiderCreate, '404')

    const editorWrite = await gql(
      f.srv.port,
      'session',
      `mutation { appendMessage(sessionId: "${f.sessionId}", content: "editor") { status } }`,
      undefined,
      auth(f.editor)
    )
    assert.equal(editorWrite.errors, undefined, JSON.stringify(editorWrite.errors))
  } finally {
    await f.close()
  }
})

test('task GraphQL and federation entities enforce project ACL', async () => {
  const f = await fixture()
  try {
    await createSession(f.srv.port, f.owner, f.projectId)
    const hidden = await gql(
      f.srv.port,
      'task',
      'query ($id: ID!) { task(id: $id) { id projectId } }',
      { id: f.sessionId },
      auth(f.outsider)
    )
    assert.equal(hidden.data?.task, null)
    assert.equal(hidden.errors, undefined)

    const deniedList = await gql(
      f.srv.port,
      'task',
      'query ($projectId: ID!) { tasks(projectId: $projectId) { total tasks { id } } }',
      { projectId: f.projectId },
      auth(f.outsider)
    )
    assertCode(deniedList, '404')

    const visibleList = await gql(
      f.srv.port,
      'task',
      'query { tasks { total tasks { id projectId } limit offset } }',
      undefined,
      auth(f.outsider)
    )
    assert.deepEqual(visibleList.data?.tasks, {
      total: 1,
      tasks: [{ id: f.outsiderSessionId, projectId: f.outsiderProjectId }],
      limit: 50,
      offset: 0,
    })
    const firstVisiblePage = await gql(
      f.srv.port,
      'task',
      'query { tasks(limit: 1) { total tasks { id } limit offset } }',
      undefined,
      auth(f.outsider)
    )
    assert.deepEqual(firstVisiblePage.data?.tasks, { total: 1, tasks: [{ id: f.outsiderSessionId }], limit: 1, offset: 0 })

    const viewerCreate = await gql(
      f.srv.port,
      'task',
      'mutation ($projectId: ID!) { createTask(member: "the-builder", prompt: "viewer", projectId: $projectId) { id } }',
      { projectId: f.projectId },
      auth(f.viewer)
    )
    assertCode(viewerCreate, '403')

    const outsiderCreate = await gql(
      f.srv.port,
      'task',
      'mutation ($projectId: ID!) { createTask(member: "the-builder", prompt: "outsider", projectId: $projectId) { id } }',
      { projectId: f.projectId },
      auth(f.outsider)
    )
    assertCode(outsiderCreate, '404')

    const unknownCreate = await gql(
      f.srv.port,
      'task',
      'mutation { createTask(member: "the-builder", prompt: "unknown", projectId: "proj-missing") { id } }',
      undefined,
      auth(f.outsider)
    )
    assertCode(unknownCreate, '404')

    const viewerDiagram = await gql(
      f.srv.port,
      'task',
      `mutation { saveDiagram(sessionId: "${f.sessionId}", diagram: { nodes: [], edges: [], mode: chain }) { persisted } }`,
      undefined,
      auth(f.viewer)
    )
    assert.equal(viewerDiagram.errors, undefined, JSON.stringify(viewerDiagram.errors))

    const outsiderDiagram = await gql(
      f.srv.port,
      'task',
      `mutation { saveDiagram(sessionId: "${f.sessionId}", diagram: { nodes: [], edges: [], mode: chain }) { persisted } }`,
      undefined,
      auth(f.outsider)
    )
    assertCode(outsiderDiagram, '404')

    const sessionEntity = 'query ($r: [_Any!]!) { _entities(representations: $r) { ... on Session { id projectId } } }'
    const hiddenSessionEntity = await gql(
      f.srv.port,
      'session',
      sessionEntity,
      { r: [{ __typename: 'Session', id: f.sessionId, projectId: f.outsiderProjectId }] },
      auth(f.outsider)
    )
    assert.deepEqual(hiddenSessionEntity.data?._entities, [null])

    const taskEntity = 'query ($r: [_Any!]!) { _entities(representations: $r) { ... on Task { id projectId } } }'
    const hiddenTaskEntity = await gql(
      f.srv.port,
      'task',
      taskEntity,
      { r: [{ __typename: 'Task', id: f.sessionId, projectId: f.outsiderProjectId }] },
      auth(f.outsider)
    )
    assert.deepEqual(hiddenTaskEntity.data?._entities, [null])

    const viewerTaskEntity = await gql(
      f.srv.port,
      'task',
      taskEntity,
      { r: [{ __typename: 'Task', id: f.sessionId }] },
      auth(f.viewer)
    )
    assert.deepEqual(viewerTaskEntity.data?._entities, [{ id: f.sessionId, projectId: f.projectId }])
  } finally {
    await f.close()
  }
})

test('files GraphQL authorizes before workspace initialization and git operations', async () => {
  const f = await fixture()
  try {
    const warm = await gql(f.srv.port, 'files', `query { files(projectId: "${f.projectId}") }`, undefined, auth(f.owner))
    assert.equal(warm.errors, undefined, JSON.stringify(warm.errors))

    const repo = workspacePathFor(workspaceRootFor(f.dir), DEFAULT_TENANT_ID, f.projectId)
    mkdirSync(dirname(join(repo, 'secret.txt')), { recursive: true })
    writeFileSync(join(repo, 'secret.txt'), 'private graphql content\n', 'utf8')
    const ownerCommit = await gql(
      f.srv.port,
      'files',
      'mutation ($projectId: ID!, $sessionId: ID!) { commitFiles(projectId: $projectId, sessionId: $sessionId, message: "add private file") }',
      { projectId: f.projectId, sessionId: f.sessionId },
      auth(f.owner)
    )
    assert.equal(ownerCommit.errors, undefined, JSON.stringify(ownerCommit.errors))

    const viewerFiles = await gql(
      f.srv.port,
      'files',
      `query { files(projectId: "${f.projectId}") }`,
      undefined,
      auth(f.viewer)
    )
    assert.equal(viewerFiles.errors, undefined, JSON.stringify(viewerFiles.errors))
    assert.ok((viewerFiles.data?.files as string[]).includes('secret.txt'))

    const viewerRead = await gql(
      f.srv.port,
      'files',
      `query { file(projectId: "${f.projectId}", path: "secret.txt") }`,
      undefined,
      auth(f.viewer)
    )
    assert.equal(viewerRead.data?.file, 'private graphql content\n')

    for (const query of [
      `query { files(projectId: "${f.projectId}") }`,
      `query { file(projectId: "${f.projectId}", path: "secret.txt") }`,
      `query { fileDiff(projectId: "${f.projectId}", from: "HEAD", to: "HEAD") }`,
    ]) {
      assertCode(await gql(f.srv.port, 'files', query, undefined, auth(f.outsider)), '404')
    }

    const viewerCommit = await gql(
      f.srv.port,
      'files',
      'mutation ($projectId: ID!, $sessionId: ID!) { commitFiles(projectId: $projectId, sessionId: $sessionId, message: "viewer") }',
      { projectId: f.projectId, sessionId: f.sessionId },
      auth(f.viewer)
    )
    assertCode(viewerCommit, '403')

    const outsiderCommit = await gql(
      f.srv.port,
      'files',
      'mutation ($projectId: ID!, $sessionId: ID!) { commitFiles(projectId: $projectId, sessionId: $sessionId, message: "outsider") }',
      { projectId: f.projectId, sessionId: f.sessionId },
      auth(f.outsider)
    )
    assertCode(outsiderCommit, '404')

    const inaccessibleAttribution = await gql(
      f.srv.port,
      'files',
      'mutation ($projectId: ID!, $sessionId: ID!) { commitFiles(projectId: $projectId, sessionId: $sessionId, message: "forged attribution") }',
      { projectId: f.outsiderProjectId, sessionId: f.sessionId },
      auth(f.outsider)
    )
    assertCode(inaccessibleAttribution, '404')

    const unopenedProjectId = await createProject(f.srv.port, f.owner, 'unopened workspace')
    const unopenedRepo = workspacePathFor(workspaceRootFor(f.dir), DEFAULT_TENANT_ID, unopenedProjectId)
    const deniedUnopened = await gql(
      f.srv.port,
      'files',
      `query { files(projectId: "${unopenedProjectId}") }`,
      undefined,
      auth(f.outsider)
    )
    assertCode(deniedUnopened, '404')
    assert.equal(existsSync(unopenedRepo), false, 'denied reads must not initialize a workspace')

    const unknownProject = await gql(
      f.srv.port,
      'files',
      'query { files(projectId: "proj-missing") }',
      undefined,
      auth(f.outsider)
    )
    assertCode(unknownProject, '404')
  } finally {
    await f.close()
  }
})

test('legacy ownerless projects and project-less sessions keep tenant-wide GraphQL access', async () => {
  const f = await fixture()
  try {
    const legacyProjectId = 'proj-graphql-legacy'
    await f.srv.backend.createProject(legacyProjectId, 'legacy')
    await f.srv.backend.append({
      type: 'session.created',
      sessionId: 'ses-graphql-legacy',
      correlationId: 'cor-graphql-legacy',
      at: new Date().toISOString(),
      member: 'the-builder',
      prompt: 'legacy graphql work',
      tenantId: DEFAULT_TENANT_ID,
      projectId: legacyProjectId,
    })

    const projectLess = await gql(
      f.srv.port,
      'session',
      'mutation { createSession(member: "the-builder", prompt: "project-less") { id } }',
      undefined,
      auth(f.owner)
    )
    assert.equal(projectLess.errors, undefined, JSON.stringify(projectLess.errors))
    const projectLessId = (projectLess.data?.createSession as { id: string }).id

    for (const id of ['ses-graphql-legacy', projectLessId]) {
      const read = await gql(
        f.srv.port,
        'session',
        'query ($id: ID!) { session(id: $id) { id } }',
        { id },
        auth(f.outsider)
      )
      assert.deepEqual(read.data?.session, { id })
      assert.equal(read.errors, undefined)
    }

    const legacyWrite = await gql(
      f.srv.port,
      'task',
      'mutation ($projectId: ID!) { createTask(member: "the-builder", prompt: "legacy write", projectId: $projectId) { id projectId } }',
      { projectId: legacyProjectId },
      auth(f.outsider)
    )
    assert.equal(legacyWrite.errors, undefined, JSON.stringify(legacyWrite.errors))
    assert.equal((legacyWrite.data?.createTask as { projectId: string }).projectId, legacyProjectId)
  } finally {
    await f.close()
  }
})
