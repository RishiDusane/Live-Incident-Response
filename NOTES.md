# Implementation notes

- Keep the service boundaries: incident state and authorization live in the backend; the frontend only uses HTTP and Socket.IO; protocol event/state types remain in `protocol/`.
- `IncidentStore` appends one JSON event per line to `INCIDENT_DATA_DIR/events.jsonl` (Compose mounts `/data` as `incident_data`). Startup checks per-incident sequence, previous hash, and hash before folding state. It fails loudly on corrupt lines/chains rather than silently discarding data.
- The protocol's `eventSigningString` and `applyIncidentEvent` are reused for durable event hashing/replay. `incident.created` can seed the owner participant so incident creation is one atomic log entry.
- The local `OPERATOR_KEY` defaults to `local-operator-key`. Owner and participant bearer tokens are derived with HMAC from that key and stored only as SHA-256 digests in event payloads. Do not expose raw log lines through HTTP.
- Incident identity comes from a participant bearer token; room names and incident ids are checked server-side. Leaving revokes the token and disconnects that participant's incident sockets.
- Idempotency uses `clientId`. Reusing an id for a conflicting action returns HTTP 409; a repeat of the original create/join does not append another event.
- Legacy cockpit telemetry sockets, device list, and WHEP negotiation require the operator key. WHEP negotiation is proxied through the backend; MediaMTX WHEP/API host ports bind to loopback. The existing simulator control/test API stays open.
- Browser verification is standalone `e2e/verify.mjs`, uses Playwright with the installed Chrome channel, browser contexts, public HTTP endpoints and UI selectors. It does not import app source or inspect bug flags. It writes JSON status/steps/violations and screenshots under ignored `test-results/verify/`.
- Current incident portal slice only models incidents and roster. It does not yet attach simulator telemetry or video to an incident; that is the next slice and must use the incident token boundary.
