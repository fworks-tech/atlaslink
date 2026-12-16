/**
 * Dev-only fixture: fills a project with a few sessions across statuses so the
 * project sheet and workspace can be checked against the real daemon.
 *
 * Offline only: stop the daemon before seeding and restart it afterwards —
 * a second event-log writer would share the daemon's files but not its
 * event-ID cursor, duplicating IDs the replay filter then drops.
 *
 * Run from the repo root: npx tsx scripts/dev/seed-project.ts <projectId> <userId>
 */
import { resolve } from 'node:path'
import { loadEnvFile } from '../../src/config'
import { createSessionBackend } from '../../src/session/backendFactory'
import { EventLogStore } from '../../src/bridge/EventLogStore'
import { EventBroadcaster } from '../../src/bridge/EventBroadcaster'
import type { SessionEvent } from '../../src/session/types'

const PROJECT_ID = process.argv[2]
const USER_ID = process.argv[3] ?? 'demo-user'
const TENANT = 'default'

if (!PROJECT_ID) {
  console.error('usage: seed-project.ts <projectId> [userId]')
  process.exit(1)
}

const T0 = Date.parse('2026-12-14T09:00:00Z')
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString()

type Spec = {
  id: string
  prompt: string
  member: string
  minutes: number
  end: 'succeeded' | 'running' | 'awaiting_input'
  output?: string
  question?: string
}

const SPECS: Spec[] = [
  {
    id: 'ses-proj-1',
    prompt: 'Audit the design tokens for contrast regressions',
    member: 'the-reviewer',
    minutes: 0,
    end: 'succeeded',
    output: 'Three pairs fall under 4.5:1 in light mode: muted on surface, gold on surface, ok on raised. Fix proposed in src/design/tokens.ts.',
  },
  {
    id: 'ses-proj-2',
    prompt: 'Split the room view into thread, composer and presence',
    member: 'the-architect',
    minutes: 40,
    end: 'running',
  },
  {
    id: 'ses-proj-3',
    prompt: 'Document the handoff contract for parked asks',
    member: 'atlas',
    minutes: 80,
    end: 'awaiting_input',
    question: 'Should a parked ask survive a daemon restart, or expire with the process?',
  },
]

async function assertDaemonOffline(): Promise<void> {
  const host = process.env.ATLASLINK_HOST ?? '127.0.0.1'
  const port = process.env.ATLASLINK_PORT ?? '3000'
  try {
    await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(1000) })
  } catch {
    return // nothing answering on the daemon port — safe to seed offline
  }
  console.error(`daemon answering at ${host}:${port} — stop it, seed, then restart it`)
  process.exit(1)
}

async function main(): Promise<void> {
  loadEnvFile(resolve(process.cwd(), '.env'))
  await assertDaemonOffline()
  // fixtures include non-terminal sessions: sync persistence stores them
  // before exit instead of buffering until a terminal event that never comes
  process.env.ATLASLINK_DURABILITY = 'sync'
  const dataDir = resolve(process.cwd(), process.env.ATLASLINK_DATA_DIR ?? 'data')
  const backend = await createSessionBackend()
  const log = await EventLogStore.open(dataDir)
  const broadcaster = new EventBroadcaster(log)

  for (const spec of SPECS) {
    if (await backend.get(spec.id)) {
      console.log(`${spec.id} exists — skipped`)
      continue
    }
    const correlationId = `cor-${spec.id}`
    const base = spec.minutes * 60
    const events: SessionEvent[] = [
      {
        type: 'session.created',
        sessionId: spec.id,
        correlationId,
        at: at(base),
        tenantId: TENANT,
        projectId: PROJECT_ID,
        member: spec.member,
        prompt: spec.prompt,
      },
      { type: 'session.running', sessionId: spec.id, correlationId, at: at(base + 1) },
      {
        type: 'member.event',
        sessionId: spec.id,
        correlationId,
        at: at(base + 5),
        payload: { type: 'run.started', member: spec.member, correlationId, timestamp: at(base + 5), step: 1 },
      },
    ]
    if (spec.end === 'succeeded') {
      events.push({ type: 'session.succeeded', sessionId: spec.id, correlationId, at: at(base + 120), output: spec.output })
    }
    if (spec.end === 'awaiting_input') {
      events.push({
        type: 'session.awaiting_input',
        sessionId: spec.id,
        correlationId,
        at: at(base + 60),
        member: 'atlas',
        question: { question: spec.question ?? 'Proceed?', context: 'documentation pass' },
      })
    }
    for (const event of events) await backend.append(event)
    for (const event of events) {
      const payload = event.type === 'member.event' ? (event.payload ?? {}) : {}
      broadcaster.emit({
        type: event.type === 'member.event' ? String(payload.type ?? 'member.event') : event.type,
        correlationId,
        sessionId: spec.id,
        tenantId: TENANT,
        at: event.at,
        member: event.member ?? payload.member,
        ...payload,
      })
    }
    console.log(`seeded ${spec.id} (${spec.end})`)
  }
  console.log('done — restart the daemon to pick up the seeded sessions')
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
