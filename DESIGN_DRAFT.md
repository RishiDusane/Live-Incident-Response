# Design draft

## Project direction

Cursor began the project and stopped after reaching its usage limit. Work was
then handed to a VS Code assistant. The handoff instructions required an
ordered, end-to-end implementation, reuse of the existing protocol, free/local
dependencies, no runtime LLM or database service, and truthful test reporting.
The implementation was divided into feature slices. Late-join summary and
owner-only review are implemented, but their browser scenarios are not yet
verified; the seeded random explorer is still pending.

The assistant/model names and versions are **TODO**; they were not recorded.

## Architecture

- **React/Vite frontend:** incident pages and legacy cockpit. It calls public
  backend HTTP endpoints and connects to Socket.IO; it does not own
  authorization or durable incident state.
- **Express/Socket.IO backend:** creates incidents, authenticates owner and
  participant tokens, filters incident state per participant, proxies scoped
  video negotiation, and fans simulator telemetry into matching incidents.
- **Simulator:** deterministic drone/dock state and telemetry publisher.
- **Protocol package:** shared TypeScript event, state, topic, and freshness
  definitions. The backend folds append-only incident events using the existing
  protocol functions.
- **Persistence:** JSONL events are appended in sequence with previous-hash and
  event-hash fields. Startup validates the chain and rebuilds folded state.
  Compose mounts the file on the `incident_data` volume.
- **Video:** local MediaMTX serves bundled clips; incident video is negotiated
  through the backend after checking the incident token and drone inventory.

There are no accounts or database service. The local operator key is used for
incident creation and the legacy cockpit. A secret join link grants access to
one incident; participant tokens do not grant access to another.

## Simplifications

The incident map is a local schematic, not a tiled operational map. Drones use
the simulator and bundled video clips, not physical equipment or live aircraft.
Latest telemetry is memory-resident and refreshed from simulator publishes;
the JSONL history keeps the events needed to rebuild incident state. Participants
store unsent messages/orders in their browser's local outbox. The system is a
local hackathon base, not a hardened public emergency-service deployment.

## How correctness is checked

Vitest covers protocol, backend, simulator, and frontend units. TypeScript
typechecks those four workspaces. `e2e/verify.mjs` uses Chrome browser contexts
and public HTTP/UI behavior; it does not import product code or inspect `BUG`.
Its report records requirement IDs, failures, and screenshots. `BUG` is passed
only to the backend container by the PowerShell runner. A bug is counted as
detected only if its expected verifier requirement fails.

**Covered categories:** join/access boundaries, event-store idempotency and
replay, telemetry/map, freshness, scoped video, markers, message privacy,
orders/acknowledgement, offline retry, reconnect, late-join summary, ended review,
and injected failure modes. Some categories are covered by unit tests; the live
browser scenarios decide whether the running product exposes them correctly.

**Not covered yet:** physical drone behavior, real incident networks, load or
soak behavior, cross-browser compatibility, formal security review, and
operational deployment. The expanded browser verifier (including late-join and
review checks) and all five injected bug runs are currently UNTESTED. An earlier
verifier version passed 18 steps; that result does not cover the current
expanded scenarios.

## Bugs, cost, and flakiness

The backend has opt-in `double-join`, `fake-live`, `wrong-drone`, `replay-dupe`,
and `leak` modes. They default off. Unit coverage exercises their code paths;
`BUGS.md` has no runtime outcomes yet. The five clean baselines and per-bug
browser runs must be done with `scripts/run-all.ps1`.

No paid API, account, or runtime LLM is used. Docker, Chrome, and local
CPU/network are required for the full check; map tiles and the first image
build need internet. Resource usage has not been measured. Browser timing,
simulator ticks, and WebRTC startup can affect integration checks; no clean-run
flakiness rate has been measured yet.

Known tools: TypeScript, Docker Compose, Vitest, Playwright with installed
Chrome, Cursor (initial work), and a VS Code assistant (handoff continuation).
Specific AI model names/versions: **TODO**.

## Next two weeks

1. Run five clean browser baselines, then every injected bug. Fix false
   positives or missed bugs and record actual report paths in `BUGS.md`.
2. Add a deterministic seeded multi-user explorer for the same access,
   messaging, reconnect, and attribution rules; run browser scenarios for the
   late-join summary and owner review.
3. Rerun the full local checks, review mobile behavior, and update the
   documentation from observed results rather than assumptions.
