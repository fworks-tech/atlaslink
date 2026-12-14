import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

const DASH = 'http://localhost:3001'
const out = 'scripts/dev/out'
mkdirSync(out, { recursive: true })

const login = await fetch('http://127.0.0.1:3000/v1/auth/login', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'fabio@atlas.link', password: 'atlaslink-demo-2026' }),
})
const body = (await login.json()) as { token: string; user: { id: string; email: string } }
const auth = { jwt: body.token, email: body.user.email, userId: body.user.id }

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
await ctx.addInitScript((a) => {
  localStorage.setItem('atlaslink:ui:tour', 'done')
  localStorage.setItem('atlaslink:auth:jwt', JSON.stringify(a))
  localStorage.setItem('atlaslink:ui:theme', JSON.stringify('dark'))
  localStorage.setItem('atlaslink:ui:sidebar-open', 'true')
  sessionStorage.setItem('atlaslink:lastEventId', '0')
}, auth)
const page = await ctx.newPage()

await page.goto(`${DASH}/atlas`, { waitUntil: 'networkidle' })
await page.waitForTimeout(3500)
const open = page.getByRole('button', { name: /^Open atlaslink dashboard$/ })
if (await open.count()) {
  await open.first().click()
  await page.waitForTimeout(2000)
  await page.screenshot({ path: `${out}/sheet-project-sessions.png` })
  const ws = page.getByRole('tab', { name: 'workspace' })
  if (await ws.count()) {
    await ws.first().click()
    await page.waitForTimeout(2500)
    await page.screenshot({ path: `${out}/sheet-project-workspace.png` })
  }
  console.log('project sheet captured')
} else {
  console.log('no open-project button found')
}

await page.goto(`${DASH}/atlas?session=ses-demo-room`, { waitUntil: 'networkidle' })
await page.waitForTimeout(3000)
const diagram = page.getByRole('button', { name: 'Diagram', exact: true })
if (await diagram.count()) {
  await diagram.first().click()
  await page.waitForTimeout(2500)
  await page.screenshot({ path: `${out}/sheet-diagram-wide.png` })
  console.log('diagram captured')
}
await browser.close()
