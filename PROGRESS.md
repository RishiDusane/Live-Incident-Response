# Progress

Updated: 2026-12-27

## Slice 1 — incident entry, roster, access boundary: DONE (verified)

Implemented and verified against the running Docker stack:

- Operator-key-protected incident creation returns an owner token and shareable join link.
- Link holders can join with a name and a role; repeated joins using the same `clientId` return the existing participant instead of adding a second roster row.
- Participants can leave; the owner can end an incident. Invalid and ended join links are rejected.
- The owner and participant roster is sent over an incident-specific Socket.IO namespace. Unauthenticated sockets are denied; bearer tokens are scoped to one incident. Connected/disconnected state is appended as participant connection events.
- Incident events are appended to `/data/events.jsonl`; startup validates hash links and rebuilds folded state. Compose stores the file in the named `incident_data` volume.
- The legacy cockpit device/socket and WHEP negotiation require `OPERATOR_KEY`; the simulator control API remains unauthenticated as requested.
- Playwright verification uses installed Chrome and isolated browser contexts. `npm run verify` wrote a `HEALTHY` report with seven passing steps and five screenshots in `test-results/verify/`.

Verification:

- `npm run typecheck` — passed for backend, simulator, frontend, and protocol.
- `npm test` — passed: 9 test files, 42 tests.
- `npm run verify` — passed against `docker compose up --build -d`; report status `HEALTHY`.
- `curl.exe http://localhost:4000/api/health` — HTTP 200; simulator connected and video up.
- `docker compose config --quiet` — passed.

The existing `/api/control/*` simulator/test endpoints remain open by request. Slice 2 is next: incident-scoped drone telemetry/video, map, and freshness.

## Slice 2 — next

Not implemented yet: linking simulator devices to active incidents, incident-authorized telemetry/video delivery, responder location sharing, map markers, generic telemetry panel, freshness timer, and fault/recovery browser checks.
