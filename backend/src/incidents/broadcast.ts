import { filterState } from '@cockpit/protocol';
import type { IncidentState } from '@cockpit/protocol';
import type { Namespace } from 'socket.io';
import type { IncidentIdentity, IncidentStore } from './store.js';

export function socketStateForParticipant(
  state: IncidentState,
  participantId: string,
  bugMode: IncidentStore['bugMode'],
  replayPending: boolean,
): IncidentState {
  const visible = filterState(state, participantId, bugMode === 'leak');
  if (bugMode !== 'replay-dupe' || !replayPending || visible.messages.length === 0) return visible;
  return { ...visible, messages: [...visible.messages, visible.messages[visible.messages.length - 1]] };
}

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
    const replayPending = socket.data.replayPending === true;
    socket.data.replayPending = false;
    socket.emit('incident:state', socketStateForParticipant(current, identity.participantId, store.bugMode, replayPending));
  }
}
