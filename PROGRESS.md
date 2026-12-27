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
- Browser health check — HTTP 200; simulator connected and video up.
- `docker compose config --quiet` — passed.

The existing `/api/control/*` simulator/test endpoints remain open by request.

## Slice 2 — shared map, telemetry, video, and freshness: DONE (verified)

Implemented and verified against the running Docker stack:

- Incident creation snapshots the available drone inventory and retained telemetry. Live simulator telemetry is fanned out only to matching incident rooms; incident WHEP URLs are token-protected and scoped to the incident's drone inventory.
- Responders can share browser geolocation or tap the map to set their position. Incident latitude/longitude can be entered at creation; the shared schematic map displays the incident area, drone positions/headings, and participants.
- Drone telemetry is rendered generically. Freshness updates on a timer using the shared protocol thresholds. Video freshness uses advancing browser video-frame callbacks, not connection state or `currentTime` alone.
- Playwright exercises two browser contexts, compares drone position with `/api/control/state`, checks geolocation and tap-to-set propagation, and verifies socket-refuse, socket-delay, socket-drop, video-freeze, and recovery. It also checks cross-incident state and video authorization.

Verification:

- `docker compose up --build -d` — passed; backend healthy, simulator connected, video up.
- `npm run typecheck` — passed for all four workspaces.
- `npm test` — passed: 9 test files, 42 tests.
- `npm run verify` — passed: 13 steps, `HEALTHY`, 8 screenshots in `test-results/verify/`.

Known scope limits: the incident map is a local schematic, not a tiled basemap. Latest telemetry is memory-resident and refreshed from retained values at incident creation; periodic drone samples and participant positions are in the append-only event log. Markers/boundaries editing, messages/acknowledgement, offline resend, late-join summary, and review timeline remain for later slices.

## Slice 3 — next

## Slice 3 — shared markers, communication, and offline resend: DONE (verified)

Implemented and verified against the running Docker stack:

- Participants can add/update map point markers and polygon no-go boundaries. Reusing an id creates a new version and retires the prior version; both users see the same versioned geometry.
- Participants can send messages to everyone or selected people. The server filters private messages/orders in HTTP responses and per-socket state updates.
- Urgent orders record connected-recipient receipt and allow addressed participants to acknowledge; delivery and acknowledgement are appended to the JSONL event chain.
- Failed message/order sends persist in a per-incident browser outbox and retry after reconnection with their original `clientId`.
- Playwright uses three separate browser contexts to verify marker sharing/versioning, recipient privacy, all-user delivery, order acknowledgement, offline resend without duplicates, plus the prior slice checks.

Verification:

- `docker compose up --build -d` — passed; backend healthy, simulator connected, video up.
- `npm run typecheck` — passed for all four workspaces.
- `npm test` — passed: 9 test files, 42 tests.
- `npm run verify` — passed: 18 steps, `HEALTHY`, 8 screenshots in `test-results/verify/`.

## Step 1 — operator key entry: DONE (typecheck and unit tests verified; runtime UNTESTED)

- The legacy control dashboard now asks for an operator key and supplies it to the Socket.IO handshake.
- `/cockpit` starts at a password input, validates the entered key through the protected devices endpoint, then connects the legacy socket. WHEP requests use the same in-memory key.
- Removed the operator key from frontend runtime/build configuration and `config.js`; the operator must type it. The incident-creation key field also starts empty.
- Updated the socket-client unit test to require and assert an explicitly supplied key, and the backend dashboard test to check its key-entry UI.

Verification:

- `npm run typecheck` — passed for backend, simulator, frontend, and protocol.
- `npm test` — passed: 9 test files, 42 tests.
- Docker/browser runtime checks were not run as requested; dashboard/cockpit behavior remains UNTESTED in a running browser.

## Step 2 — verifier improvements: next

Make each failed scenario write its requirement id, steps, and screenshot while allowing later scenarios to continue; clear faults per scenario, print progress, and add an overall timeout. Add the general video identity/frame-progress, private-data, reconnect de-duplication, and control-panel connection checks.
