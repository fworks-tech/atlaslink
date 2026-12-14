import { chromium } from 'playwright'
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
}, auth)
const page = await ctx.newPage()
await page.goto('http://localhost:3001/atlas?session=ses-demo-room', { waitUntil: 'networkidle' })
await page.waitForTimeout(3000)
await page.getByRole('button', { name: 'Diagram', exact: true }).first().click()
await page.waitForTimeout(2500)
const info = await page.evaluate(() => {
  const canvas = document.querySelector('.react-flow') as HTMLElement | null
  const viewport = document.querySelector('.react-flow__viewport') as HTMLElement | null
  const nodes = Array.from(document.querySelectorAll('.react-flow__node')).map((n) => {
    const el = n as HTMLElement
    const r = el.getBoundingClientRect()
    return { text: el.textContent?.slice(0, 24), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
  })
  return {
    canvas: canvas ? { w: canvas.clientWidth, h: canvas.clientHeight } : null,
    transform: viewport?.style.transform ?? null,
    nodes,
  }
})
console.log(JSON.stringify(info, null, 2))
await browser.close()
