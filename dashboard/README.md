# Atlaslink: Live Dashboard

Ask Atlas. Together, live. The Next.js front room for an experimental shared workspace where people and AI agents work through tasks together, built on Agenthood: live sessions, human approvals, costs by agent and day.

Next.js 16 (App Router) frontend for the Atlaslink daemon. Renders the live
society diagram, with Atlas as the root node and sessions as delegation graphs, from
the Fastify backend's REST + SSE surface.

## Run

Two terminals, from the repo root:

```bash
# 1. backend daemon (Fastify, port 3000)
npm start

# 2. dashboard (Next.js dev, port 3001)
cd dashboard && npm run dev
```

Open http://localhost:3001 and sign in. The browser stays same-origin: every
`/api/*` request is handled by `src/app/api/[...path]/route.ts`, a small BFF
proxy that forwards the browser bearer to the daemon. Protected routes reject
anonymous or malformed credentials before any upstream request; the BFF never
injects a shared system token. SSE streams back through it verbatim.

`ATLASLINK_API_URL` configures the proxy (see `.env.example`). In production on
Vercel (`atlas.flabs.tech`) it points at the production API
(`https://api.atlas.flabs.tech`). The daemon must set `ATLASLINK_JWT_SECRET`; it
remains responsible for verifying JWTs, API keys, expiry, and tenant scope.

The dashboard polls `GET /api/health` (`hooks/useBackendHealth.ts`, 7s timeout, 1.5s while
waking / 15s while healthy) and shows a blocking overlay
(`components/BackendWakingOverlay.tsx`) until the backend is healthy. The BFF
`src/app/api/[...path]/route.ts` upstream `fetch` has a 30s timeout and maps
timeouts to `504` so the overlay can distinguish waking from down.

## Scripts

| Script        | What                                   |
| ------------- | -------------------------------------- |
| `npm run dev` | Next.js dev server on port 3001        |
| `npm run lint`| ESLint                                 |
| `npm run typecheck` | `tsc --noEmit`                   |
| `npm run build`     | Production build                |

## Milestone status

See [`docs/tasks/m4-live-dashboard.md`](../docs/tasks/m4-live-dashboard.md) for
the branch-by-branch breakdown and learning goals.