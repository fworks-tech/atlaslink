# Atlaslink

### One shared room for human-guided AI work.

Atlaslink is an experimental shared workspace where people and AI agents
work through tasks together. Built on [Agenthood](https://github.com/fworks-tech/agenthood),
it brings coordination, live progress, human decisions, and agent activity
into one session.

**[Try the live demo](https://atlas.flabs.tech) · [Read the docs](docs/architecture/README.md) · [Explore Agenthood](https://github.com/fworks-tech/agenthood)**

[![CI](https://github.com/fworks-tech/atlaslink/actions/workflows/ci.yml/badge.svg)](https://github.com/fworks-tech/atlaslink/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js >= 22.14](https://img.shields.io/badge/node-%3E%3D22.14-339933.svg)](https://nodejs.org)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-yellow.svg)](https://conventionalcommits.org)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

**Live dashboard:** [atlas.flabs.tech](https://atlas.flabs.tech) · **[Architecture](docs/architecture/README.md)** · **[ADRs](docs/adr/)** · **[Issues](https://github.com/fworks-tech/atlaslink/issues)**

---

## What is Atlaslink?

Atlaslink is an experimental shared workspace built on **[Agenthood](https://github.com/fworks-tech/agenthood)**, an agent-team runtime: Agenthood is the core/runtime agents run on; Atlaslink is the shared room where people follow, steer, and decide that work. It turns a black-box pipeline into a live, visual flow you can read, debug, and steer. It also gives you a REST + event surface to drive everything programmatically.

## Features

- **Live diagram-flow composer**: drag agents onto a canvas, wire them together, and watch the execution unfold in real time. The full DAG renders as a society of nodes: reasoning hexagons, tool parallelograms, diamond decisions, and terminal states.
- **Real-time event bridge**: every agent decision and action streams to the browser over Server-Sent Events with `Last-Event-ID` resume, gap detection, and 15-second pings.
- **Human-in-the-loop collaboration**: agents ask single questions via `ask_human`, park the session, and resume from your reply. A per-session WebSocket room lets multiple people observe and steer together.
- **Task, project & GraphQL APIs**: create, list, cancel, reply to, and steer sessions over a bearer-gated REST surface, plus a federated GraphQL plane (`session`, `task`, `insights`, `files`) behind the same auth. Projects group sessions; the event feed is addressable per session or per project.
- **Event-sourced sessions**: every state change is appended to a durable event store: embedded SQLite by default, Postgres in production (same SQL on both). Sessions survive deploys and cold starts.
- **LLM spend by agent and day**: per-session provider and model picks, fast-failed when unknown. Spend is rolled up per agent, per day.
- **Auth & tenancy**: JWT sessions (7-day expiry), SHA-256-hashed API keys, tenant isolation, fail-closed non-loopback binding, and per-user rate limiting.

## Tech stack

| Layer | Technology |
|-------|------------|
| Runtime | Node.js >= 22.14, TypeScript 5.9 (root) / ^6 (dashboard), tsx |
| HTTP server | Fastify 5, `@fastify/cors`, `@fastify/rate-limit`, `@fastify/websocket` |
| Database | SQLite default via `better-sqlite3`, Postgres production via `pg`, `pglite` in CI/tests |
| Event store | Append-only `session_events` (source of truth, ADR-010) + NDJSON agent-run provenance log |
| Frontend | Next.js 16, React 19, Mantine 9, Tailwind CSS v4, React Flow 12, dagre layout |
| Auth | JWT (HS256), API keys (SHA-256 hashed), scrypt passwords |
| Testing | Node built-in test runner (backend), Vitest (dashboard), c8 coverage |
| CI/CD | GitHub Actions, auto-deploy to EC2 + RDS, semantic-release |

## Quick start

```bash
# 1. Install and configure Atlaslink (runs the git-hook wiring on install)
npm install
cp .env.example .env   # set OPENCODE_API_KEY and ATLASLINK_JWT_SECRET

# 2. Run the daemon and dashboard together
npm start                 # backend on :3000
npm --prefix dashboard run dev   # dashboard on :3001 → http://127.0.0.1:3001
```

Visit <http://127.0.0.1:3001> and create your first session. Or skip local setup and open the hosted dashboard at **[atlas.flabs.tech](https://atlas.flabs.tech)**.

> **No LLM key?** `OPENCODE_API_KEY` is the only configured provider
> (`.agenthood/config.json`). Add another provider entry there to enable
> failover; Ollama, if added, needs no key and runs fully offline.

## API reference

All API routes are prefixed with `/v1`; `GET /health` is the only unprefixed route. Auth is via `Authorization: Bearer <token>`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | Liveness + version + uptime |
| `POST` | `/v1/tasks` | Create + enqueue a task |
| `GET` | `/v1/tasks` | List tasks (filter by `projectId`, `status`, `since`, `limit`, `offset`) |
| `GET` | `/v1/tasks/:sessionId` | Get task aggregate |
| `POST` | `/v1/tasks/:sessionId/cancel` | Cancel a task |
| `POST` | `/v1/tasks/:sessionId/reply` | Reply to a parked session |
| `POST` | `/v1/tasks/:sessionId/steer` | Steer/interrupt a running session |
| `POST` | `/v1/tasks/:sessionId/message` | Send an anytime chat message |
| `POST` | `/v1/runs` | Delegate a session to the queue |
| `GET` | `/v1/events` | Global SSE stream (with `Last-Event-ID` resume) |
| `GET` | `/v1/events/:sessionId` | Per-session SSE |
| `GET` | `/v1/projects/:projectId/events` | Per-project SSE |
| `POST` | `/v1/projects` | Create a project |
| `GET` | `/v1/projects` | List projects |
| `GET` | `/v1/projects/:projectId` | Get one project |
| `GET` | `/v1/auth/me` | Current user |
| `DELETE` | `/v1/auth/keys/:keyId` | Revoke an API key |
| `WS` | `/v1/sessions/:id/room` | WebSocket room channel |
| `POST` | `/v1/auth/register` | Register account, returns JWT |
| `POST` | `/v1/auth/login` | Login, returns JWT |
| `POST` | `/v1/auth/keys` | Create API key |

Full spec: [`docs/spec/m3-task-api.md`](docs/spec/m3-task-api.md) · [`docs/spec/auth-api.md`](docs/spec/auth-api.md) · [`docs/spec/m5-federation-workspace.md`](docs/spec/m5-federation-workspace.md) · [OpenAPI](docs/api/openapi.yaml)

GraphQL (`/v1/graphql/session`, `/v1/graphql/task`, `/v1/graphql/insights`, `/v1/graphql/files`) federates over the same daemon via the Cosmo router. Same bearer auth, `Authorization` propagated to subgraphs.

### Example

```bash
# Create a task
curl -X POST http://127.0.0.1:3000/v1/tasks \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ATLASLINK_API_TOKEN" \
  -d '{"member":"scribe","prompt":"draft a commit message"}'

# Stream events
curl -N http://127.0.0.1:3000/v1/events \
  -H "Authorization: Bearer $ATLASLINK_API_TOKEN"
```

## Security

Atlaslink enforces a fail-closed auth model:

- **JWT sessions** (HS256, 7-day expiry) for dashboard users; **API keys** (`ak_`-prefixed, SHA-256 hashed) for programmatic access.
- **Tenant scoping**: every request is scoped by `request.auth.tenantId`; the `x-tenant-id` header is rejected when auth is present. Self-service signups all land in `default`, so accounts on one deployment see each other's data. Set `ATLASLINK_ALLOW_SIGNUP=false` until per-user tenants land (ADR-008).
- **Fail-closed binding**: the daemon refuses to bind a non-loopback address without auth configured.
- **Rate limiting**: 100 requests per minute, keyed by user ID or IP.
- **Secret scanning** via Gitleaks in CI; no secrets in code or logs.

Details: [ADR-008](docs/adr/ADR-008-auth-and-tenancy.md)

## Deployment

### AWS (recommended)

Production and staging run on one EC2 stack (Caddy, daemon, Cosmo router) with
RDS Postgres, SSM secrets, and a GitHub Actions deploy after green CI. Follow
[`docs/runbooks/aws-deploy.md`](docs/runbooks/aws-deploy.md).

```bash
# Local dashboard → production API (sign in through the dashboard)
echo 'ATLASLINK_API_URL=https://api.atlas.flabs.tech' >> dashboard/.env.local
```

### Docker

```bash
docker build -t atlaslink .
docker run -p 3000:3000 --env-file .env atlaslink
```

### Vercel (dashboard)

The dashboard at [atlas.flabs.tech](https://atlas.flabs.tech) is a Next.js app with a BFF proxy (`/api/*` → backend). Set `ATLASLINK_API_URL` as a server-side env var; users authenticate through the dashboard, and the BFF forwards their bearer without a shared-token fallback.

### Oracle Cloud Always Free (retired)

Retired in [#329](https://github.com/fworks-tech/atlaslink/issues/329) and
removed from the repo outright after the full migration to AWS; the archived
guide is kept as historical record only:
[`docs/archive/deploy-oracle-free-tier.md`](docs/archive/deploy-oracle-free-tier.md).

## Roadmap

| Milestone | Scope | Status |
|-----------|-------|--------|
| **M1: Daemon Core** | Long-running Fastify server, per-task `ApplicationContext`, `RunEventBus` subscription | Shipped |
| **M2: Event Bridge** | NDJSON `EventLogStore` → `EventBroadcaster` → SSE with resume, gap detection, 15 s ping | Shipped |
| **M3: Task API** | Bearer-gated `POST/GET /tasks`, cancel, per-session/project SSE, Postgres-backed | Shipped: [spec](docs/spec/m3-task-api.md) |
| **M4: Live Dashboard** | `SocietyDiagram` (`chain\|fanout\|full` DAG), `SessionInspector`, `awaiting_input` ↔ `user_reply` loop, deep-links, composer overlay | Shipped: [tasks](docs/archive/tasks/m4-live-dashboard.md) |
| **M5: HITL Room** | Single-question `ask_human` → park → reply → linked resume, WS room, steer/interrupt, approval inbox | Shipped: [spec](docs/spec/m5-hitl-room.md) |
| **P0: Auth & Tenancy** | JWT sessions + `ak_` API keys, per-tenant isolation, fail-closed bind | Shipped: [ADR-008](docs/adr/ADR-008-auth-and-tenancy.md) |
| **M5: Federation & Workspace** | Cosmo router + `session/task/insights/files` subgraphs, git-backed workspaces | Shipped: [spec](docs/spec/m5-federation-workspace.md) |

Milestones M1–M5, Auth and Federation are shipped on `main`. The backlog focuses on analytics and session export.

## Quality gates

```bash
npm test                 # hermetic test suite (no LLM/API key required)
npm run test:coverage    # c8 coverage
npm run lint             # ESLint
npm run typecheck        # TypeScript tsc --noEmit

npm --prefix dashboard run dev     # dashboard dev server
npm --prefix dashboard run test    # Vitest unit tests
npm --prefix dashboard run lint    # ESLint
npm --prefix dashboard run typecheck
```

## Documentation

- [Architecture overview](docs/architecture/README.md)
- [Decision records (ADRs)](docs/adr/)
- [Full DAG case studies](docs/diagrams/full-dag-case-studies.md) (mermaid)
- [Task API spec](docs/spec/m3-task-api.md)
- [HITL room spec](docs/spec/m5-hitl-room.md)
- [Auth API spec](docs/spec/auth-api.md)
- [Auth-gated app flow + landing](docs/spec/auth-app-flow.md)
- [Federation & Workspace spec](docs/spec/m5-federation-workspace.md)
- [AWS deployment spec](docs/spec/aws-deployment.md) · [AWS runbook](docs/runbooks/aws-deploy.md) · [Router runbook](docs/runbooks/router.md)
- [OpenAPI](docs/api/openapi.yaml)
- [Dashboard README](dashboard/README.md)
- [Disaster recovery runbook](docs/runbooks/disaster-recovery.md)

## Contributing

We welcome contributions. See [CONTRIBUTING.md](CONTRIBUTING.md) for the branch, commit (Conventional Commits), and pull-request workflow. Commit messages and PR titles are checked locally by the hooks in [`.githooks/`](.githooks) and in CI by commitlint; the Society conventions live in [AGENTS.md](AGENTS.md).

## License

Distributed under the [Apache License 2.0](LICENSE). Copyright 2026 Fabio Ritzel Borges.
