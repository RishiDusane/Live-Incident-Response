# Live Incident Response

A local incident room for responders, built on a drone cockpit and simulator.
Create an incident, share its join link, and use the operator cockpit to inspect
the simulated aircraft, video, locations, markers and messages.

Everything runs locally in Docker. No external account or service is required.

Three useful pages:

| URL | Page | Use it for |
|---|---|---|
| http://localhost:4010 | **Incident response** | Create an incident or join with its private link; see its roster. |
| http://localhost:4010/cockpit | **Operator cockpit** | Type the operator key to open the legacy map, telemetry and video view. |
| http://localhost:4000/dashboard | **Control panel** | Type the operator key to connect; add drones, control flight/video, and inject network/video faults. |

This page gets you running and through your first change. The control API,
fault injection and socket protocol are in [docs/reference.md](docs/reference.md).
If you are an AI coding agent, also read [AGENTS.md](AGENTS.md).

---

## 1. Prerequisites

You need four things on the machine. Nothing else.

| Need | Details |
|---|---|
| **Docker** | macOS: Docker Desktop. Windows: Docker Desktop with the WSL2 backend enabled. Linux: Docker Engine plus the `docker compose` plugin, and your user in the `docker` group (or prefix commands with `sudo`). Start Docker before the next step. |
| **Git** | To clone the repo. |
| **Internet** | For the first image build and for map tiles. Everything else runs locally. |
| **Free ports** | 4000, 4010, 8554, 8889 and 8189 (udp and tcp). |

Not needed: Node, npm, accounts, API keys.

Check Docker is ready:

```bash
docker compose version
```

## 2. Run it

```bash
git clone https://github.com/RishiDusane/Live-Incident-Response.git
cd Live-Incident-Response
docker compose up --build -d
```

The first run builds the images. Open http://localhost:4010 and create an
incident. The local operator key defaults to `local-operator-key`; set
`OPERATOR_KEY` in `.env` to change it. The key is typed into the incident
creator, operator cockpit, or control panel; it is not supplied by frontend
configuration. Stop the services with `docker compose down`.

Have Node 20 and prefer running without Docker? See [Running without Docker](#running-without-docker).

## 3. Create and join

The incident owner creates a room and shares the secret join link. Responders
open that link and enter a name and role; no account is needed. The owner sees
the current participant roster and connection state. Participants can share a
location, view the drone telemetry/video assigned to that incident, add shared
markers and no-go boundaries, send messages, and acknowledge urgent orders.
Unsent messages and orders are kept in that browser's local outbox and retried
when it reconnects.

Late joiners are shown the current area, active boundaries, outstanding orders,
and recent visible activity from the preceding two minutes. After the owner ends
the incident, the owner page shows a read-only event timeline with sequence and
actor attribution. The new late-join and review paths have not yet been run in
the expanded browser verifier; see [PROGRESS.md](PROGRESS.md).

Incident events are appended to a hash-chained JSONL file in the Docker
`incident_data` volume. It is not a database service.

The legacy operator cockpit is at http://localhost:4010/cockpit. Type the
operator key to connect. The simulator/control panel is at
http://localhost:4000/dashboard; it also asks for the key before connecting its
Socket.IO client.

## 4. Test

Use Node 20 for local checks. Install workspace dependencies and run the unit
tests/type checks:

```bash
npm ci
npm run typecheck
npm test
```

Start the Docker stack before running browser verification:

```bash
npm run verify
```

The verifier drives the browser UI and public HTTP API using installed Chrome.
It writes a JSON report and screenshots under `test-results/verify/`; a
requirement failure is recorded as a violation. The expanded verifier and the
Docker bug-run script have not yet been run against the current stack; see
[BUGS.md](BUGS.md) for the honest run status.

On Windows PowerShell 5, run all five clean baselines and one run per injected
bug with:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/run-all.ps1
```

The script stops on a failed clean baseline, records each report path and
outcome in `BUGS.md`, and restores the backend with `BUG` empty. The verifier
process does not receive the selected bug mode.

For a seeded multi-user browser/API exploration, run:

```powershell
$env:EXPLORER_SEED = "12345"
$env:EXPLORER_STEPS = "24"
npm run explore
```

The explorer prints its seed, checks shared-state/access/privacy/idempotency
rules after each action, and writes a report under `test-results/explorer/`.
Omit `EXPLORER_SEED` to generate and print a seed; reuse that value to repeat
the same action sequence. This explorer has not yet been run against the stack.

## 5. Your first change

Keep `docker compose watch` running and the cockpit open. Three steps, each
smaller than the last one looks.

**Step 1: change a label (30 seconds).** Open
`frontend/src/pages/CockpitPage.tsx` and change the text `FlytBase Cockpit` in
the header to anything. Save. The browser tab updates without a reload.

**Step 2: show a value that already arrives (2 minutes).** The battery payload
carries a `temperature` that the panel does not show. Open
`frontend/src/components/TelemetryPanel.tsx`, find the `rows` array and add:

```ts
{ label: 'Battery temp', value: fmt(drone?.battery?.temperature, '°C', 0), testid: 'telemetry-battery-temp' },
```

Save. A new row shows `30 °C`. Everything the simulator sends is already in
the store as `data[deviceId][attribute]`; a panel just reads it.

**Step 3: add a value end to end (5 minutes).** Add a link-quality percentage
to the heartbeat. Three files, one line each:

1. `protocol/src/index.ts`, in `HeartbeatPayload` (optional, because docks send heartbeats too):
   ```ts
   link_quality?: number;
   ```
2. `simulator/src/drone.ts`, replace the `return` line inside `heartbeat()`:
   ```ts
   const away = distanceM(this.home, { latitude: this.latitude, longitude: this.longitude });
   return { connected: true, system_time: now, device_heartbeat_timestamp: now, link_quality: Math.max(0, Math.round(100 - away / 50)) };
   ```
3. `frontend/src/components/TelemetryPanel.tsx`, in `rows`:
   ```ts
   { label: 'Link', value: fmt(drone?.heartbeat?.link_quality, '%', 0), testid: 'telemetry-link' },
   ```

Save all three. The simulator and backend containers restart (a second or
two), the panel shows `Link 100 %`, and it drops as the drone flies away from
its dock. That is the whole pattern: type it in `protocol`, produce it in
`simulator`, read it in `frontend`. Commands, faults and new panels follow the
same three-file shape; see [Where to add things](docs/reference.md#where-to-add-things).

## 6. Editing code

Save the file. That is all.

| You change | What happens |
|---|---|
| `frontend/src/**` | Browser updates in place, no reload |
| `backend/src/**` | Backend container restarts, 1 to 2 s |
| `simulator/src/**` | Simulator container restarts, 1 to 2 s |
| `protocol/src/**` | All three above |
| a `package.json` | That image is rebuilt, about a minute |

Useful commands:

```bash
docker compose logs -f backend               # logs of one service
docker compose up --build                    # run without file syncing
docker compose -f docker-compose.yml up --build   # production-style images (static frontend behind nginx)
docker compose down                          # stop everything
```

## 7. What is in the repo

```
flytbase-ahc-swe-qa-hackathon/
├── frontend/       Cockpit UI. React 18 + Vite + Cesium. Served by nginx on :4010.
├── backend/        Express + socket.io on :4000. Fans telemetry out to browsers,
│                   exposes the control API, serves the control panel.
├── simulator/      Drone and dock state machines. Publishes telemetry to the backend.
├── video/          MediaMTX. Streams one of four bundled clips per drone over WebRTC (WHEP) on :8889.
├── protocol/       TypeScript types shared by all of the above: topics, payloads, commands.
├── docs/reference.md  Control API, faults, socket protocol, where to add things.
├── docker-compose.yml
└── .env.example    Every setting, with its default.
```

How data flows:

```
 Browser :4010            Backend :4000                    Simulator (internal :4100)
┌──────────────┐ socket.io ┌──────────────┐ socket.io /sim ┌──────────────────┐
│ Cockpit      │◄─────────►│ Express +    │◄──────────────│ N docks + drones │
│ React+Cesium │           │ socket.io    │  HTTP control  │ takeoff / land   │
└──────────────┘           │ + dashboard  │───────────────►│ fixed heading    │
       │ WebRTC (WHEP)     └──────┬───────┘                └──────────────────┘
       ▼                          │ MediaMTX API
┌──────────────┐                  ▼
│ Video :8889  │◄─────── one looping clip stream per drone (ffmpeg inside MediaMTX)
└──────────────┘
```

Each folder has its own README with more detail.

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Map is black or blank | Tiles need internet. Try `MAP_TILES=osm` in `.env`. |
| Video tile says `off` | `docker compose logs video backend`. Start it from the control panel. |
| Video stays black on Windows | Docker Desktop needs WSL2. Ports 8889 and 8189 (udp and tcp) must be free. |
| Windows: `frontend` restarts with `99-cockpit-config.sh: not found` | The clone has CRLF line endings. Pull the latest `main` (it ships `.gitattributes` and a Dockerfile fix) and run `docker compose build --no-cache frontend`. |
| Badge says `socket disconnected` | Backend not up yet. `curl localhost:4000/api/health`. |
| Port 4010 or 4000 already in use | Change `ports:` in `docker-compose.yml` and `API_URL` in `.env`. |
| Changes not showing up | Use `docker compose watch`, not `up`. Or rebuild that service: `docker compose up --build -d frontend`. |
| Everything is weird | `docker compose down` then `docker compose up --build -d`. Incident event records remain in the named volume; remove it with `docker compose down -v` only when you intend to delete those records. |

## Running without Docker

If you already have Node 20, the backend, simulator and frontend can run with
npm. Only the video server stays in Docker.

```bash
npm install
docker compose up -d video
npm run dev
```

`npm run dev` starts all three with colour-coded logs. The cockpit is then on
http://localhost:5173 and the control panel on http://localhost:4000/dashboard.
Hot reload works the same way. If the video tile says `off`, the video
container is not running.
