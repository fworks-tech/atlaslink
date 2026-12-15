/**
 * Dev-only: renders /atlas in the real Next app against the real daemon and
 * captures the room at desktop + phone widths. Requires the daemon (:3000),
 * the dashboard (:3001) and a seeded session (scripts/dev/seed-room.ts).
 *
 * Needs playwright available (`npm i -D playwright` or a global install) — it is
 * intentionally not a runtime dependency of the dashboard.
 *
 * Run from the repo root: npx tsx scripts/dev/shoot-room.ts
 */
import { readFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import WebSocket from 'ws'

const SESSION_ID = process.env.ROOM_SESSION_ID ?? 'ses-demo-room'
const OUT_DIR = resolve(process.cwd(), 'scripts/dev/out')
const DASHBOARD = process.env.ROOM_DASHBOARD ?? 'http://localhost:3001'
const DAEMON = process.env.ROOM_DAEMON ?? 'http://127.0.0.1:3000'

interface AuthSession {
  jwt: string
  email: string
  userId: string
}

async function login(): Promise<AuthSession> {
  const res = await fetch(`${DAEMON}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'fabio@atlas.link', password: 'atlaslink-demo-2026' }),
  })
  const body = (await res.json()) as { token: string; user: { id: string; email: string } }
  return { jwt: body.token, email: body.user.email, userId: body.user.id }
}

/** A second human in the room, so presence renders the way it does for a team. */
function joinAs(name: string, jwt: string): WebSocket {
  const url = `${DAEMON.replace(/^http/, 'ws')}/v1/sessions/${SESSION_ID}/room?name=${encodeURIComponent(name)}&ticket=${encodeURIComponent(jwt)}`
  const socket = new WebSocket(url)
  socket.on('open', () => console.log(`room: ${name} joined`))
  socket.on('error', (err) => console.error(`room: ${name} failed`, err.message))
  return socket
}

async function openRoom(browser: Browser, auth: AuthSession, viewport: { width: number; height: number }): Promise<Page> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 })
  await context.addInitScript(
    ([session, lastEventId]) => {
      window.localStorage.setItem('atlaslink:auth:jwt', JSON.stringify(session))
      window.sessionStorage.setItem('atlaslink:lastEventId', String(lastEventId))
      window.localStorage.setItem('atlaslink:ui:theme', JSON.stringify('dark'))
      window.localStorage.setItem('atlaslink:ui:tour', 'done')
    },
    [auth, 0] as const,
  )
  const page = await context.newPage()
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('console:', msg.text())
  })
  page.on('pageerror', (err) => console.error('pageerror:', err.message))
  await page.goto(`${DASHBOARD}/atlas?session=${SESSION_ID}`, { waitUntil: 'networkidle' })
  await page.getByTestId('room-view').waitFor({ state: 'visible', timeout: 30_000 })
  // presence polls every 5s and the thread hydrates from the SSE replay
  await page.waitForTimeout(7000)
  return page
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true })
  const auth = await login()
  const sam = joinAs('sam', auth.jwt)
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] })
  try {
    const desktop = await openRoom(browser, auth, { width: 1440, height: 1000 })
    await desktop.screenshot({ path: resolve(OUT_DIR, 'room-desktop.png') })
    console.log(`wrote ${resolve(OUT_DIR, 'room-desktop.png')}`)
    const phone = await openRoom(browser, auth, { width: 390, height: 844 })
    await phone.screenshot({ path: resolve(OUT_DIR, 'room-phone.png') })
    console.log(`wrote ${resolve(OUT_DIR, 'room-phone.png')}`)
  } finally {
    await browser.close()
    sam.close()
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
