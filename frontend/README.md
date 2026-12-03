## Digital Twin Data Panel (frontend)

> This is the `frontend/` package of the monorepo. All commands and paths below are
> relative to `frontend/`. See the [root README](../README.md) for the full stack
> (backend simulator + database).

A **Next.js (App Router)** dashboard for exploring digital twin sensor data:

- **Dashboard**: pick a device, sensor and date range. The **chart** or **table** updates as the filters change.
- **Roll-up mode**: query aggregated series (`1h` … `24h`) and get interval suggestions for large ranges.
- **Latest Data**: the latest value and a status for every sensor. Click one to see its history.
- **Chat Agent**: ask questions in plain language. The backend agent answers (streamed), with charts inside the reply; a local **n8n** workflow can be used instead.

Times are shown and entered in the building's time zone (`America/Los_Angeles`), whatever the visitor's zone.

Tech: Next.js, TypeScript, React Query, Recharts, TanStack Table, Tailwind CSS, react-markdown.

---

## Quick start

### Prerequisites

- Node.js 18+ (recommended: 20+)
- npm

### Install

```bash
npm install
```

### Configure environment

Create `.env.local` (or update it) with **placeholders** like:

```bash
# IoT API (optional; app can run in mock mode)
BASE_URL=https://<your-iot-host>
PROJECT_ID=<your-project-id>
API_TOKEN=<your-api-token>

# App
NEXT_PUBLIC_APP_NAME=Demo Hall Dashboard

# Chat agent (optional): api | n8n | off
#   api  the backend's POST /agent/chat (uses BASE_URL + API_TOKEN above)
#   n8n  a local n8n Chat Trigger webhook (N8N_CHAT_WEBHOOK_URL)
#   off  the Agent page shows "Coming soon"
# Unset: n8n if N8N_CHAT_WEBHOOK_URL is set, otherwise off.
CHAT_AGENT=api
# N8N_CHAT_WEBHOOK_URL=http://localhost:5678/webhook/<your-chat-trigger-path>

# Force mock mode (optional)
# USE_MOCK=1
```

Notes:
- **Do not commit** real tokens. `.env.local` is ignored by `.gitignore`.
- If your app runs in Docker and n8n runs on your host, you may need `http://host.docker.internal:5678/...` instead of `localhost`.

### Run

```bash
npm run dev
```

Run on a different port:

```bash
npm run dev -- --port 3005
```

Open:
- `/` — Dashboard
- `/latest-data` — Latest Data explorer
- `/chat-agent` — Chat Agent

---

## Features

### Dashboard (time-series query)

- **Filters**: device, sensor, date range (with Last 24h / 7 days / 30 days), roll-up toggle. The
  interval picker only appears when roll-up is on.
- **Auto query**: changing a filter runs the query; date edits wait 400 ms for a pause. The
  previous result stays on screen (dimmed) while the next one loads, and a refresh button
  re-runs it.
- **Views**:
  - Chart: `components/charts/sensor-line-chart.tsx`, an adapter over the shared
    `components/charts/series-chart.tsx` (Recharts): rounded y axis, average line, min/max
    markers, and the min–max band for roll-ups
  - Table: `components/charts/data-table.tsx` (TanStack Table + CSV export); time columns in
    building time, CSV in ISO
- **Phones**: the filters fold into a one-line summary so the chart is on screen.

Implementation:
- Device list loads from `GET /api/devices`
- Sensor list loads from `GET /api/devices/:deviceId/sensors`
- The date inputs hold building time; `lib/building-time.ts` converts them to instants (DST
  included), and the query runs via `GET /api/sensors/data` using UTC ISO strings with
  microseconds (`toUtcIsoZ` in `lib/utils.ts`)
- The page is prerendered, so the time inputs render only after hydration (otherwise the
  build's "now" would show)

### Roll-up mode + large-range handling

The sensor-data route supports:
- **raw series** (`.../data`)
- **rollup series** (`.../rollups`) with `interval`

For reliability across big windows:
- Suggests a roll-up interval using `lib/sensor-logic.ts`; the dashboard shows it as a banner
  with a one-click "Use … roll-up" button
- Supports cross-month ranges by splitting requests by UTC month and de-duping timestamps in `app/api/sensors/data/route.ts`

### Latest Data (snapshot)

`/latest-data` lists the latest reading of every sensor, loaded from `GET /api/latest-data`
and refreshed every minute.

- **Status** (`lib/sensor-status.ts`, same rules as the backend agent's tools):
  - Offline: the latest value is null
  - Stale: the latest reading is more than 30 minutes old
  - Bad quality: a quality flag other than `QUALITY_GOOD*`
  - No data: no reading at all
  - OK
- A summary line counts each status; **All / Problems** filters the table, and problems sort
  first.
- Columns: status, sensor (with its description), value, and how long ago it reported (the
  exact building time on hover). On phones, value and age move under the sensor name.
- **Click a row** (or focus the sensor name and press Enter) to open
  `components/latest/sensor-chart-dialog.tsx`: that sensor's chart for 24h, 7d or 30d
  (hourly roll-ups beyond 3 days). An offline sensor gets a note instead of an empty chart.

### Chat Agent

`/chat-agent` is a chat UI backed by a Next.js proxy, `POST /api/chat-agent`:

- UI: `components/chat/chat-agent-page.tsx` (supports **Markdown** in agent replies)
- `CHAT_AGENT=api`: forwards `{message, sessionId}` to the backend's `POST /agent/chat` with
  `API_TOKEN` and the visitor's IP as `X-Client-IP` (the backend rate-limits per visitor).
  The page streams the answer from `POST /api/chat-agent/stream` (Server-Sent Events from the
  backend's `/agent/chat/stream`): tool calls appear as they run, the text appears as it is
  written, and **Stop** cancels the request. Each sensor history the agent read gets its own
  chart inside that answer (`components/chat/history-chart.tsx`, with an expand view), drawn
  as soon as the tool call finishes. The conversation (and its session id, which the
  backend's memory is keyed by) is kept in `sessionStorage`, so leaving the page and coming
  back in the same tab restores it; New chat or closing the tab starts over.
  Error messages from the backend (e.g. usage limits, HTTP 429) are shown as is.
- `CHAT_AGENT=n8n`: forwards to `N8N_CHAT_WEBHOOK_URL` (the original local workflow).

For n8n, the proxy sends this payload:

```json
{ "action": "sendMessage", "sessionId": "...", "chatInput": "..." }
```

---

## API routes (server-side proxy)

- `GET /api/devices`
  - **Returns**: `{ source: "api" | "mock", devices: IoTDevice[] }`
  - **File**: `app/api/devices/route.ts`

- `GET /api/devices/:deviceId/sensors`
  - **Returns**: `{ source: "api" | "mock", deviceId, sensors: IoTSensor[] }`
  - **File**: `app/api/devices/[deviceId]/sensors/route.ts`

- `GET /api/sensors/data?deviceId=...&sensorId=...&startDate=...&endDate=...&rollup=0|1&interval=1h`
  - **Returns**: `SensorDataResponse` (raw or rollup)
  - **File**: `app/api/sensors/data/route.ts`

- `GET /api/latest-data`
  - **Returns**: `{ source: "api" | "mock", rows: LatestDataRow[] }`
  - **File**: `app/api/latest-data/route.ts`

- `POST /api/chat-agent`
  - **Body**: `{ "message": "...", "sessionId": "..." }`
  - **Returns**: `{ reply: string, raw?: unknown }`
  - **File**: `app/api/chat-agent/route.ts`

- `POST /api/chat-agent/stream`
  - **Body**: `{ "message": "...", "sessionId": "..." }`
  - **Returns**: Server-Sent Events piped from the backend's `/agent/chat/stream`
    (`start`, `tool_start`, `tool_end`, `delta`, then `done` or `error`). Answers
    `404 { fallback: true }` when `CHAT_AGENT` isn't `api`, and the page then uses
    `POST /api/chat-agent`.
  - **File**: `app/api/chat-agent/stream/route.ts`

---

## Mock mode

The app automatically uses mock data if IoT env vars are missing, or if you force it:

- `USE_MOCK=1`

Mock data lives in:
- `data/mock/devices.json`
- `data/mock/sensors.json`
- `data/mock/sensor-data.json`
- `data/mock/devices-with-sensors.json`

The mock layer is in `lib/server/mock.ts`.

---

## Utility scripts (data cleaning)

These scripts help convert large IoT JSON payloads into n8n-friendly shapes.

### Clean devices JSON (device → sensors list)

- **Input**: raw `devices-*.json` (device objects including `sensors`)
- **Output**: compact structure

```bash
node scripts/clean-devices-json.js <inputPath> <outputPath>
```

Output shape:

```json
[
  {
    "device_name": "DH_AHU1",
    "sensors": [{ "sensor_name": "DH_AHU1_SaTemp", "descprtion": "..." }]
  }
]
```

### Extract device names

```bash
node scripts/extract-device-names.js <inputPath> <outputPath>
```

---

## Project structure

- `app/` — Next.js pages + API routes
  - `app/page.tsx` — dashboard entry
  - `app/latest-data/page.tsx` — latest-data entry
  - `app/chat-agent/page.tsx` — chat agent entry
- `components/` — UI + feature components (filters, charts, tables, chat)
  - `components/site-header.tsx` — the nav shared by every page
  - `components/charts/series-chart.tsx` — the chart used by the dashboard, the Latest Data
    dialog and the agent's answers
- `lib/` — client API wrappers, server IoT client, utils, roll-up logic
  - `lib/building-time.ts` — format and parse times in the building's time zone
  - `lib/sensor-status.ts` — a sensor's status from its latest reading
- `types/` — shared TypeScript types for IoT shapes
- `data/mock/` — mock fixtures used in demo mode
