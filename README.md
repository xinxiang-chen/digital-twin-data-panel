# Digital Twin Data Panel

[![CI](https://github.com/xinxiang-chen/digital-twin-data-panel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/xinxiang-chen/digital-twin-data-panel/actions/workflows/ci.yml)
[![Deploy](https://github.com/xinxiang-chen/digital-twin-data-panel/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/xinxiang-chen/digital-twin-data-panel/actions/workflows/deploy.yml)
[![API status](https://img.shields.io/uptimerobot/status/m804864094-a770c06380d31b5e0b7a5db5?label=api)](https://api.twin.seanchen.me/healthz)
[![API uptime (30 days)](https://img.shields.io/uptimerobot/ratio/30/m804864094-a770c06380d31b5e0b7a5db5?label=uptime%2030d)](https://api.twin.seanchen.me/healthz)

**Live demo: [twin.seanchen.me](https://twin.seanchen.me)** · API docs:
[api.twin.seanchen.me/docs](https://api.twin.seanchen.me/docs)

A full-stack dashboard for building IoT sensor data: a Next.js frontend backed by a
FastAPI simulator that serves an API compatible with the original building IoT API,
with readings stored in PostgreSQL + TimescaleDB.

The simulator models one building with 17 devices and 66 sensors: air handling units,
VAV boxes, a rooftop PV array and the main electricity meter. It seeds 90 days of history
at 10-minute resolution and then keeps adding new readings in real time. The values are
deterministic and seeded, and they follow occupancy schedules and the weather, with
occasional faults.

## Features

- **Dashboard**: choose a device, sensor and time range, and the chart (or table) updates as
  you change them. Quick ranges cover 24 hours to 30 days.
- **Roll-ups**: aggregate long ranges into `1h` … `24h` buckets (TimescaleDB `time_bucket`).
  For a range with too many points, the dashboard suggests a roll-up you can turn on in one click.
- **Latest data**: see the most recent value of every sensor, with a status (OK, Offline,
  Stale, Bad quality, No data) and problems listed first. Click a sensor to see its last
  24 hours, 7 days or 30 days.
- **Chat agent**: ask questions in plain language ("Which sensors are offline?", "Did PV1 see
  bad weather last week?"). An OpenAI model calls read-only tools over the same data. The
  answer streams in, shows which tools it used, and charts each history it read inside the
  reply.
- **Building time**: every time is shown and entered in the building's time zone
  (`America/Los_Angeles`, PST/PDT), whatever the visitor's own zone is.

## Architecture

```mermaid
flowchart TB
    user([Browser])
    uptime["UptimeRobot"]

    subgraph vercel["Vercel"]
        next["Next.js app<br/>/api/* route handlers (BFF)"]
    end

    subgraph vm["AWS EC2 · Docker Compose"]
        caddy["Caddy<br/>automatic HTTPS"]
        api["FastAPI<br/>IoT-compatible API<br/>+ /agent/chat"]
        worker["Simulator worker<br/>every 60 s"]
        db[("PostgreSQL 16<br/>+ TimescaleDB")]
        caddy --> api --> db
        worker --> db
    end

    subgraph gh["GitHub Actions"]
        ci["CI<br/>lint · test · build"]
        cd["Deploy workflow"]
        ghcr[("GHCR<br/>backend image")]
        ci -- "passes on main" --> cd -- push --> ghcr
    end

    openai["OpenAI API<br/>Responses · tool calling"]

    user -- HTTPS --> next
    next -- "HTTPS + bearer token" --> caddy
    uptime -. "GET /healthz" .-> caddy
    cd -- "SSH: deploy.sh" --> caddy
    ghcr -. "docker pull" .-> api
    api -- "agent loop" --> openai
```

- The browser only talks to Next.js. Its route handlers call the backend server-side, so the
  API token never reaches the client. If the backend is unreachable, they fall back to
  mock data.
- The backend runs the API and the simulator worker in the same process. Each tick takes a
  Postgres advisory lock, so when several processes are running, only one of them writes
  the new readings.
- Readings are stored in a TimescaleDB hypertable. Roll-ups and latest values are computed
  in SQL with `time_bucket` and `DISTINCT ON`. Chunks older than 14 days are converted to
  compressed columnstore (segmented by sensor, ordered by time). With about 100 days of data,
  the table shrank from 148 MB to 28 MB: old chunks went from 11 MB to 440 KB per week, about
  26× smaller. No queries changed. Data older than one year is dropped a whole chunk at a time
  by a retention policy.
- The chat agent runs in the backend ([`backend/app/agent/`](backend/app/agent/)). The model
  only chooses one of three read-only tools and their arguments; our code runs them through
  the service layer inside a read-only transaction and returns compact results (at most about
  200 rows plus summary stats). The OpenAI key stays on the server.
- Costs are capped in layers: a monthly budget on the OpenAI project, a site-wide daily
  question limit, per-question limits (message length, output tokens, at most 5 model calls),
  and per-visitor and per-conversation limits.

## Repository layout

| Path | What it is |
|---|---|
| [`frontend/`](frontend/) | Next.js app: dashboard, roll-ups, latest data, chat agent UI. See [frontend/README.md](frontend/README.md) |
| [`backend/`](backend/) | FastAPI simulator: IoT-compatible API, SQLAlchemy models, Alembic migrations, seed script |
| [`docker-compose.yml`](docker-compose.yml) | Local TimescaleDB (PostgreSQL 16) on host port 5433; optional backend container |
| [`deploy/`](deploy/) | Production stack for one VM: TimescaleDB + backend + Caddy (automatic HTTPS) |

## Quick start

Prerequisites: Docker, [uv](https://docs.astral.sh/uv/), Node.js 20+.

**1. Database**

```bash
docker compose up -d
```

**2. Backend** (from `backend/`)

```bash
cp .env.example .env      # defaults work with the compose database
uv sync
uv run alembic upgrade head
uv run python -m scripts.seed
uv run uvicorn app.main:app --reload --port 8000
```

API docs: http://localhost:8000/docs

Alternatively, run the backend in Docker instead of step 2's uvicorn (migrations run
on container start; seed once if the database is empty):

```bash
docker compose --profile app up -d --build
docker compose exec backend python -m scripts.seed
```

**3. Frontend** (from `frontend/`)

```bash
npm install
npm run dev
```

Point the frontend at the backend in `frontend/.env.local` (must match the backend's
`PROJECT_ID` / `API_TOKEN`):

```bash
BASE_URL=http://localhost:8000
PROJECT_ID=demo
API_TOKEN=dev
```

Open http://localhost:3000. To check that the data comes from the backend, open
http://localhost:3000/api/devices: `source` is `api`, or `mock` if the backend is
unreachable.

**Chat agent (optional).** Add `OPENAI_API_KEY=...` to `backend/.env` and
`CHAT_AGENT=api` to `frontend/.env.local`, restart both, and open
http://localhost:3000/chat-agent.

## Deployment

The backend and database run on one small VM with
[`deploy/docker-compose.prod.yml`](deploy/docker-compose.prod.yml); Caddy terminates
HTTPS and is the only service exposed. The frontend is deployed to Vercel with
`BASE_URL=https://<your API domain>` and the same `PROJECT_ID` / `API_TOKEN`.

```bash
cd deploy
cp .env.example .env      # DOMAIN, POSTGRES_PASSWORD, API_TOKEN (openssl rand -hex 32)
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml exec backend python -m scripts.seed --days 90
```

With `APP_ENV=production` (set by the prod compose file) the backend refuses to start
with a weak `API_TOKEN`, and `seed --reset` against a non-local database requires `--yes`.

To turn on the chat agent, set `OPENAI_API_KEY` in `deploy/.env` (use a key from a
dedicated OpenAI project that has a monthly budget) and restart the backend. Then set
`CHAT_AGENT=api` on Vercel and redeploy the frontend. Usage limits (`AGENT_DAILY_LIMIT`,
`AGENT_IP_HOURLY_LIMIT`, `AGENT_SESSION_MAX_TURNS`) are listed in
[`deploy/.env.example`](deploy/.env.example).

### Continuous deployment

After CI passes on a push to `main`, [`deploy.yml`](.github/workflows/deploy.yml) checks
whether the commit touched `backend/` or `deploy/`. If it did, it builds the backend image,
pushes it to GHCR as `sha-<commit>` and `latest`, then connects to the VM over SSH and runs
[`deploy/deploy.sh`](deploy/deploy.sh). The script:

1. updates the checkout to the deployed commit;
2. pulls the image;
3. restarts the stack and waits for the healthchecks, rolling back to the previous image if
   the new one never becomes healthy.

Vercel deploys the frontend from the same pushes.

To deploy or roll back by hand, run this on the server:

```bash
deploy/deploy.sh ghcr.io/<owner>/digital-twin-data-panel-backend:sha-<commit>
```

The workflow reads its settings from the `production` environment:

- variables: `DEPLOY_HOST` (the API hostname, also used for SSH) and `DEPLOY_USER`
- secrets: `DEPLOY_SSH_KEY` (a dedicated key) and `DEPLOY_KNOWN_HOSTS` (the output of
  `ssh-keyscan -t ed25519 <host>`)
