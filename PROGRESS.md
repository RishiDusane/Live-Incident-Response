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

## Step 2 — verifier improvements: implemented; runtime UNTESTED

- Each scenario has a stable requirement ID, prints start/pass/fail as it runs, and records failures without aborting later scenarios. Failure records include the requirement ID, failed step and screenshots of open browser pages.
- Added a five-minute default overall timeout, configurable with `VERIFY_TIMEOUT_MS`.
- Fault scenarios clear all prior faults before starting and clear them again in `finally`.
- Added browser checks for `/cockpit`'s empty operator-key prompt and absence of the local default in `config.js`, plus an authenticated control-dashboard Socket.IO connection.
- Added selected-drone/video URL identity checks and verifies that the selected video presents at least three frames.
- Checks private message text is absent from a non-recipient screen and received Socket.IO frames; after reconnect, checks each relevant participant screen has exactly one copy of each sent message.
- The socket-delay assertion waits for a changed telemetry payload still classified as delayed, so aging old data alone cannot satisfy it.

Verification:

- `node --check e2e/verify.mjs` — passed.
- `npm run typecheck` — passed for backend, simulator, frontend, and protocol.
- `npm test` — passed: 9 test files, 42 tests.
- `npm run verify` and Docker/browser runtime checks were not run as requested; all new verifier behavior remains UNTESTED against the running application.

## Step 3 — opt-in bug injections: implemented; browser verification UNTESTED

- Docker Compose passes `BUG` to the backend at container runtime. Empty/unset disables injection; an unknown non-empty value fails backend configuration with the accepted values.
- `double-join` appends a second participant event when a repeated join uses the same client ID.
- `fake-live` replaces the source observation timestamp with processing time, making delayed telemetry appear fresh.
- `wrong-drone` rewrites a drone's scoped video URL to the next drone in the incident inventory when multiple drones are present.
- `replay-dupe` adds a second copy of the last visible message to a newly connected socket's initial state when messages exist.
- `leak` disables private message/order filtering for incident Socket.IO state frames. HTTP state filtering remains unchanged.
- Added backend unit coverage for default-off behavior and each injection path. This commit contains no `e2e/` changes.

Verification:

- `npm run typecheck` — passed for backend, simulator, frontend, and protocol.
- `npm test` — passed: 10 test files, 47 tests.
- Docker and `npm run verify` were not run as requested; bug detection against the running product remains UNTESTED until step 4's script is run.

## Step 4 — Windows run-all script and bug report: implemented; run outcomes UNTESTED

- Added `scripts/run-all.ps1`: it builds/starts the clean stack, waits up to 120 seconds for `/api/health`, then runs five clean `npm run verify` executions.
- It stops after the first failed clean run, still restores the backend with `BUG` empty, and records the remaining runs as UNTESTED.
- For each bug, it sets `BUG` only for Compose backend recreation, waits for health, removes `BUG` from the verifier process environment, runs verification, archives the report/screenshots, and records whether the expected requirement ID failed.
- It restores the backend to the clean configuration at the end. Artifacts stay under ignored `test-results/run-all/`.
- Added `BUGS.md` with current UNTESTED status; the script updates the table with actual exit codes, verifier outcomes, failing requirement IDs, and archived report paths when run.

Verification:

- PowerShell 5 parser check — passed without executing the script.
- Docker and `scripts/run-all.ps1` were not run as requested. All five clean baselines and all injected bug outcomes remain UNTESTED.

## Step 5 — project documentation: DONE (documentation updated; runtime UNTESTED)

- Updated `README.md` with local Docker setup, incident creation/joining, operator-key entry, local checks, browser verification, and the Windows bug-run command.
- Updated `docs/reference.md` with the backend-only `BUG` values and the verifier/report workflow.
- Added `DESIGN_DRAFT.md` (two-page target) describing the handoff, architecture, simplifications, testing levels and uncovered areas, bug status, costs/flakiness, and a two-week plan. Model names/versions are marked TODO because they were not recorded.
- Added `EXPLAIN.md` describing the data flow and key decisions in simple English.
- Documentation distinguishes earlier verification results from the current expanded verifier and bug runs, which remain UNTESTED.

Verification:

- Documentation-only step; no typecheck, unit test, Docker, or browser run performed.

## Step 6 — late-join summary and ended review: IMPLEMENTED (typecheck/unit tests passed; browser UNTESTED)

- Reused the protocol's existing privacy-aware `lateJoinSummary`; join responses now include the current area, active boundaries, visible outstanding orders, and recent visible events from the configured two-minute window.
- The joining responder sees that summary in the incident UI. Private orders are excluded from the summary for non-recipients.
- Added `GET /api/incidents/:incidentId/review`. It is available only to the incident owner after end, returns ordered event metadata with actor IDs/names and summaries, and filters private events using the protocol's recipient rules.
- The ended owner page renders the record as a read-only timeline. Added a unit/API test for summary contents/privacy, pre-end rejection, owner-only access, ordering, attribution, and no event-store mutation.
- Added browser scenarios `VER-020` and `VER-021` for late-join content and owner-only ordered/attributed review. They were not run because Docker and `npm run verify` are prohibited in this handoff.
- Updated the README and API reference. The protocol/frontend/backend/typecheck and unit checks passed; end-to-end behavior remains UNTESTED.

Verification:

- `node --check e2e/verify.mjs` — passed.
- `npm run typecheck` — passed for backend, simulator, frontend, and protocol.
- `npm test` — passed: 10 test files, 48 tests across the four workspaces.
- Docker and `npm run verify` — not run as requested; late-join and review browser scenarios are UNTESTED.

## Step 7 — seeded multi-user explorer: IMPLEMENTED (syntax/typecheck/unit tests passed; live run UNTESTED)

- Added `npm run explore`, backed by `e2e/explorer.mjs`. It creates an incident and multiple isolated Chrome contexts, joins through the UI, and performs bounded seeded actions using only public HTTP endpoints.
- The seed is printed at startup and in step output; `EXPLORER_SEED` replays a run and `EXPLORER_STEPS` selects 1–100 random actions. Reports and failure screenshots go under `test-results/explorer/`.
- After each random action it checks authorized incident access, cross-incident denial, roster consistency, hash-chain status, state sequence monotonicity, drone video URL scoping, marker and position sharing, message/order visibility and uniqueness, sender/content attribution, order acknowledgements, and UI convergence. Repeated joins and message retries use their original client IDs to test idempotency.
- The scenario also checks browser offline/reconnect without message duplicates, late-join summary contents, and owner-only ordered review attribution.
- Updated README, API reference, design draft, and simple-English explanation with the explorer command and honest runtime status.

Verification:

- `node --check e2e/explorer.mjs` — passed.
- `npm run typecheck` — passed for backend, simulator, frontend, and protocol.
- `npm test` — passed: 10 test files, 48 tests across the four workspaces.
- The explorer, Docker stack, and `npm run verify` were not run as requested. Browser behavior and the explorer report are UNTESTED until run locally.
