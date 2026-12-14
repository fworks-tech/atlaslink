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
for (const vp of [{ width: 1440, height: 1000, tag: 'desktop' }, { width: 390, height: 844, tag: 'phone' }]) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } })
  await ctx.addInitScript((a) => {
    localStorage.setItem('atlaslink:ui:tour', 'done')
    localStorage.setItem('atlaslink:auth:jwt', JSON.stringify(a))
    localStorage.setItem('atlaslink:ui:theme', JSON.stringify('dark'))
    sessionStorage.setItem('atlaslink:lastEventId', '0')
  }, auth)
  const page = await ctx.newPage()
  for (const [name, label] of [['diagram', 'Diagram'], ['agents', 'Agents'], ['workspace', 'Workspace']] as const) {
    await page.goto(`${DASH}/atlas?session=ses-demo-room`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(3500)
    const button = page.getByRole('button', { name: label, exact: true })
    if ((await button.count()) === 0) { console.log(`skip ${name}: no ${label} button`); continue }
    await button.first().click()
    await page.waitForTimeout(2500)
    await page.screenshot({ path: `${out}/sheet-${name}-${vp.tag}.png` })
    console.log(`wrote sheet-${name}-${vp.tag}`)
  }
  await ctx.close()
}
await browser.close()
