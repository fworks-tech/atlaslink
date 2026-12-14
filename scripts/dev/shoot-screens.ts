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

const targets = [
  { name: 'login', path: '/login', authed: false },
  { name: 'composer', path: '/atlas', authed: true },
  { name: 'room', path: '/atlas?session=ses-demo-room', authed: true },
  { name: 'cost', path: '/cost', authed: true },
  { name: 'tour', path: '/atlas?tour=1', authed: true, keepTour: true },
]

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] })
for (const vp of [{ width: 1440, height: 1000, tag: 'desktop' }, { width: 390, height: 844, tag: 'phone' }]) {
  for (const t of targets) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } })
    if (t.authed) {
      await ctx.addInitScript(([a, keepTour]) => {
        if (!keepTour) localStorage.setItem('atlaslink:ui:tour', 'done')
        localStorage.setItem('atlaslink:auth:jwt', JSON.stringify(a))
        localStorage.setItem('atlaslink:ui:theme', JSON.stringify('dark'))
        localStorage.setItem('atlaslink:ui:tour', 'done')
        sessionStorage.setItem('atlaslink:lastEventId', '0')
      }, [auth, Boolean(t.keepTour)] as const)
    } else {
      await ctx.addInitScript(() => {
        localStorage.setItem('atlaslink:ui:theme', JSON.stringify('dark'))
      })
    }
    const page = await ctx.newPage()
    await page.goto(`${DASH}${t.path}`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(4500)
    await page.screenshot({ path: `${out}/${t.name}-${vp.tag}.png`, fullPage: vp.tag === 'phone' })
    console.log(`wrote ${t.name}-${vp.tag}`)
    await ctx.close()
  }
}
await browser.close()
