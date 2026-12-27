# How it works (simple version)

## The data path

1. The operator opens the incident page and types the local operator key.
   The backend checks it and creates an incident plus a private join link.
2. A responder opens that link, enters a name and role, and gets a token for
   that one incident. No account is created.
3. The browser asks the backend for incident state using that token. It also
   opens an incident socket with the same token. The backend checks incident
   requests and sends each participant only the messages and orders they may see.
4. The simulator sends drone telemetry to the backend. The backend shares it
   only with incidents that contain that drone. A browser can request video
   through the backend; the backend checks the incident and drone before
   forwarding the request to the local video service.
5. Messages, joins, position updates, and other incident actions are appended
   to a JSONL event file. Each event points to the previous event's hash.
   When the backend starts again, it checks the chain and rebuilds the state.
6. If a browser loses its connection while sending a message, the browser keeps
   it in a local outbox and retries with the same client ID. The backend uses
   that ID to avoid appending the same action twice.
7. A new responder receives a summary of recent visible activity, current
   boundaries, and orders they have not acknowledged. After the owner ends the
   incident, the owner can read an ordered timeline with actor attribution.
8. The seeded explorer creates several browser users, chooses actions from a
   repeatable pseudo-random sequence, and checks access, shared state, privacy,
   duplicates, reconnect, and attribution rules after each operation.

## Why these choices?

- **Why no accounts?** Responders join one incident by a private link and
  receive an incident-scoped token.
- **Who controls incident access?** The backend. Hiding a button in the browser
  is not the access check; incident HTTP requests and socket handshakes are
  checked by token. The simulator control API stays open by design.
- **Where are events kept?** In a local JSONL file on a Docker volume, not in a
  database service. The volume survives container replacement.
- **What happens when somebody reconnects?** The browser reconnects and gets
  the latest authorized state. Pending outgoing messages keep their client ID.
- **How is a private message tested?** A separate browser context checks that
  it is absent from both the non-recipient screen and received socket frames.
- **How are intentional bugs tested?** The runner starts the backend with one
  `BUG` mode, removes `BUG` from the verifier environment, and checks whether
  the expected requirement ID fails.
- **Is this a real emergency dispatch system?** No. It uses simulated drones,
  bundled video, a schematic map, and a local operator key. It is a hackathon
  starting point, not a production safety or security certification.

## What has not been confirmed yet?

The current expanded browser verifier and the five-bug run set have not been
run against Docker. The latest known earlier browser run passed 18 steps, but
that does not prove the new checks pass. See [BUGS.md](./BUGS.md) for the
current runtime status and report paths after running the PowerShell script.
