/**
 * Dev-only fixture for validating the room layout against a real daemon:
 * writes one session through the same store and bridge the runtime uses, so
 * the dashboard reads it over the real API (no mocking in the browser).
 *
 * Run from the repo root: npx tsx scripts/dev/seed-room.ts <userId>
 */
import { resolve } from 'node:path'
import { loadEnvFile } from '../../src/config'
import { createSessionBackend } from '../../src/session/backendFactory'
import { EventLogStore } from '../../src/bridge/EventLogStore'
import { EventBroadcaster } from '../../src/bridge/EventBroadcaster'
import type { SessionEvent } from '../../src/session/types'

const SESSION_ID = 'ses-demo-room'
const CORRELATION_ID = 'cor-demo-room'
const TENANT = 'default'
const USER_ID = process.argv[2] ?? 'demo-user'

const T0 = Date.parse('2026-12-13T20:00:00Z')
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString()

async function main(): Promise<void> {
  loadEnvFile(resolve(process.cwd(), '.env'))
  const dataDir = resolve(process.cwd(), process.env.ATLASLINK_DATA_DIR ?? 'data')
  const backend = await createSessionBackend()
  const log = await EventLogStore.open(dataDir)
  const broadcaster = new EventBroadcaster(log)

  const existing = await backend.get(SESSION_ID)
  if (existing) {
    console.log(`session ${SESSION_ID} already exists at version ${existing.version} — nothing to do`)
    return
  }

  const events: SessionEvent[] = [
    {
      type: 'session.created',
      sessionId: SESSION_ID,
      correlationId: CORRELATION_ID,
      at: at(0),
      tenantId: TENANT,
      member: 'atlas',
      prompt: 'Review my PR for security holes',
    },
    { type: 'session.running', sessionId: SESSION_ID, correlationId: CORRELATION_ID, at: at(1) },
    {
      type: 'session.message',
      sessionId: SESSION_ID,
      correlationId: CORRELATION_ID,
      at: at(40),
      message: 'Also check the token refresh path.',
      authorId: USER_ID,
    },
    {
      type: 'member.event',
      sessionId: SESSION_ID,
      correlationId: CORRELATION_ID,
      at: at(2),
      payload: { type: 'run.started', member: 'the-reviewer', correlationId: CORRELATION_ID, timestamp: at(2), step: 1 },
    },
    {
      type: 'member.event',
      sessionId: SESSION_ID,
      correlationId: CORRELATION_ID,
      at: at(3),
      payload: {
        type: 'tool.called',
        member: 'the-reviewer',
        correlationId: CORRELATION_ID,
        timestamp: at(3),
        step: 2,
        name: 'grep',
        args: { pattern: 'refresh_token' },
      },
    },
    ...['src/auth/token.ts:41', 'src/auth/token.ts:88', 'src/auth/refresh.ts:12'].map((file, i) => ({
      type: 'member.event' as const,
      sessionId: SESSION_ID,
      correlationId: CORRELATION_ID,
      at: at(4 + i),
      payload: {
        type: 'tool.result',
        member: 'the-reviewer',
        correlationId: CORRELATION_ID,
        timestamp: at(4 + i),
        step: 2,
        name: 'grep',
        result: file,
      },
    })),
    {
      type: 'session.awaiting_input',
      sessionId: SESSION_ID,
      correlationId: CORRELATION_ID,
      at: at(60),
      member: 'the-reviewer',
      question: {
        question: 'Found 3 matches in the refresh path. A fix is ready for review.',
        context: 'the fix touches src/auth/token.ts',
      },
    },
    {
      type: 'session.awaiting_input',
      sessionId: SESSION_ID,
      correlationId: CORRELATION_ID,
      at: at(90),
      member: 'atlas',
      question: { question: 'Apply the suggested fix?', context: '3 matches in src/auth/token.ts' },
    },
  ]

  for (const event of events) {
    await backend.append(event)
  }

  // same fan-out the runtime uses: one envelope per event, tenant-scoped
  for (const event of events) {
    const payload = event.type === 'member.event' ? (event.payload ?? {}) : {}
    broadcaster.emit({
      type: event.type === 'member.event' ? String(payload.type ?? 'member.event') : event.type,
      correlationId: CORRELATION_ID,
      sessionId: SESSION_ID,
      tenantId: TENANT,
      at: event.at,
      member: event.member ?? payload.member,
      ...(event.message !== undefined ? { message: event.message, authorId: event.authorId } : {}),
      ...(event.question !== undefined ? { question: event.question.question } : {}),
      ...payload,
    })
  }

  const seeded = await backend.get(SESSION_ID)
  console.log(JSON.stringify({ sessionId: SESSION_ID, version: seeded?.version, status: seeded?.status, interaction: seeded?.interaction.length }))
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
