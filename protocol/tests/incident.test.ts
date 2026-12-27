import { describe, expect, it } from 'vitest';
import {
  applyIncidentEvent,
  cameraFootprint,
  canSeeEvent,
  classifyAge,
  eventSigningString,
  filterState,
  foldEvents,
  GENESIS_HASH,
  sha256Hex,
  verifyChain,
  type IncidentEvent,
} from '../src/index';

function ev(partial: Partial<IncidentEvent> & Pick<IncidentEvent, 'type' | 'seq'>): IncidentEvent {
  const event: IncidentEvent = {
    seq: partial.seq,
    ts: partial.ts ?? 1_000 + partial.seq,
    incidentId: partial.incidentId ?? 'inc',
    actorId: partial.actorId ?? 'owner',
    clientId: partial.clientId ?? `c-${partial.seq}`,
    type: partial.type,
    payload: partial.payload ?? {},
    prevHash: partial.prevHash ?? GENESIS_HASH,
    hash: partial.hash ?? 'pending',
  };
  return event;
}

describe('freshness', () => {
  it('classifies age and forces disconnected when the viewer link is down', () => {
    expect(classifyAge(1000, true, true)).toBe('live');
    expect(classifyAge(5000, true, true)).toBe('delayed');
    expect(classifyAge(20000, true, true)).toBe('stale');
    expect(classifyAge(100, false, true)).toBe('unavailable');
    expect(classifyAge(100, true, false)).toBe('disconnected');
    expect(classifyAge(-50, true, true)).toBe('live');
  });
});

describe('incident fold', () => {
  it('replays area history, retires the previous marker version, and hides other peoples private messages', async () => {
    const created = ev({
      type: 'incident.created',
      seq: 1,
      payload: { title: 'Plant fire', location: { latitude: 19, longitude: 72, label: 'Site' } },
    });
    const joined = ev({
      type: 'participant.joined',
      seq: 2,
      actorId: 'p2',
      payload: { participantId: 'p2', name: 'Ada', role: 'firefighter' },
    });
    const marker1 = ev({
      type: 'marker.upsert',
      seq: 3,
      payload: { id: 'b1', name: 'No-go', kind: 'boundary', geometry: { points: [{ latitude: 19, longitude: 72 }] } },
    });
    const marker2 = ev({
      type: 'marker.upsert',
      seq: 4,
      payload: { id: 'b1', name: 'No-go', kind: 'boundary', geometry: { points: [{ latitude: 19.1, longitude: 72.1 }] } },
    });
    const secret = ev({
      type: 'message.post',
      seq: 5,
      actorId: 'owner',
      payload: { id: 'm1', text: 'only ada', audience: { type: 'direct', participantId: 'p2' } },
    });
    const state = foldEvents([created, joined, marker1, marker2, secret]);
    expect(state?.title).toBe('Plant fire');
    expect(state?.markers.filter((m) => m.id === 'b1' && m.retired)).toHaveLength(1);
    expect(state?.markers.find((m) => m.id === 'b1' && !m.retired)?.version).toBe(2);
    const hidden = filterState(state!, 'stranger', false);
    expect(hidden.messages).toHaveLength(0);
    const seen = filterState(state!, 'p2', false);
    expect(seen.messages.map((m) => m.text)).toEqual(['only ada']);
    expect(canSeeEvent('stranger', secret, false)).toBe(false);
    expect(canSeeEvent('stranger', secret, true)).toBe(true);

    let prev = GENESIS_HASH;
    const chained: IncidentEvent[] = [];
    for (const event of [created, joined, marker1, marker2, secret]) {
      const body = { ...event, prevHash: prev, hash: '' };
      const hash = await sha256Hex(eventSigningString(body));
      const full = { ...body, hash };
      chained.push(full);
      prev = hash;
    }
    expect(await verifyChain(chained)).toBe(true);
    expect(await verifyChain([{ ...chained[1]!, prevHash: 'nope' }])).toBe(false);
  });

  it('builds a footprint ahead of yaw', () => {
    const wedge = cameraFootprint(19, 72, 0);
    expect(wedge).toHaveLength(3);
    expect(wedge[1]!.latitude).toBeGreaterThan(19);
    expect(wedge[2]!.latitude).toBeGreaterThan(19);
    expect(wedge[1]!.longitude).not.toBeCloseTo(wedge[2]!.longitude, 5);
  });
});
