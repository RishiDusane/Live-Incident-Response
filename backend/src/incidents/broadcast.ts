import { filterState } from '@cockpit/protocol';
import type { IncidentState } from '@cockpit/protocol';
import type { Namespace } from 'socket.io';
import type { IncidentIdentity, IncidentStore } from './store.js';

export async function publishIncidentState(io: Namespace, store: IncidentStore, state: IncidentState): Promise<void> {
  const sockets = await io.in(`incident:${state.id}`).fetchSockets();
  const identities = new Map<string, IncidentIdentity>();
  for (const socket of sockets) {
    const identity = socket.data.identity as IncidentIdentity | undefined;
    if (!identity || identity.incidentId !== state.id) continue;
    identities.set(identity.participantId, identity);
  }
  for (const identity of identities.values()) {
    await store.markDelivered(identity);
  }
  const current = store.getState(state.id) ?? state;
  for (const socket of sockets) {
    const identity = socket.data.identity as IncidentIdentity | undefined;
    if (!identity || identity.incidentId !== state.id) continue;
    socket.emit('incident:state', filterState(current, identity.participantId, false));
  }
}
