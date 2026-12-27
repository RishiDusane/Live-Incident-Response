import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { topic, verifyChain } from '@cockpit/protocol';
import { BUG_MODES, parseBugMode } from '../src/bug-injections';
import { socketStateForParticipant } from '../src/incidents/broadcast';
import { IncidentStore } from '../src/incidents/store';

const directories: string[] = [];

function makeStore(bugMode: (typeof BUG_MODES)[number] | null = null): IncidentStore {
  const directory = mkdtempSync(join(tmpdir(), 'lir-bug-mode-'));
  directories.push(directory);
  return new IncidentStore(directory, 'test-operator-key', bugMode);
}

function createInput(clientId: string) {
  return {
    clientId,
    title: 'Bug injection test',
    location: { latitude: 18, longitude: 73, label: '' },
    droneIds: ['drone-a', 'drone-b'],
    initialTelemetry: [
      { deviceId: 'drone-a', attribute: 'video', payload: { enabled: true } },
      { deviceId: 'drone-b', attribute: 'video', payload: { enabled: true } },
    ],
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('opt-in bug modes', () => {
  it('accepts only known BUG values and treats an empty value as off', () => {
    expect(parseBugMode(undefined)).toBeNull();
    expect(parseBugMode('')).toBeNull();
    for (const bugMode of BUG_MODES) expect(parseBugMode(bugMode)).toBe(bugMode);
    expect(() => parseBugMode('unknown')).toThrow('BUG must be empty or one of');
  });

  it('keeps duplicate joins idempotent by default and appends a duplicate only in double-join mode', async () => {
    const healthyStore = makeStore();
    const healthyCreated = await healthyStore.create(createInput('create-default-001'));
    const healthyJoinToken = healthyCreated.joinUrl.split('/').pop()!;
    const healthyFirst = await healthyStore.join(healthyJoinToken, 'join-default-001', 'Ada', 'firefighter');
    const healthyRepeat = await healthyStore.join(healthyJoinToken, 'join-default-001', 'Ada', 'firefighter');
    expect(healthyRepeat?.state.participants).toHaveLength(2);
    expect(healthyRepeat?.participantToken).toBe(healthyFirst?.participantToken);

    const buggyStore = makeStore('double-join');
    const buggyCreated = await buggyStore.create(createInput('create-bug-001'));
    const buggyJoinToken = buggyCreated.joinUrl.split('/').pop()!;
    const first = await buggyStore.join(buggyJoinToken, 'join-bug-001', 'Bea', 'paramedic');
    const repeated = await buggyStore.join(buggyJoinToken, 'join-bug-001', 'Bea', 'paramedic');
    expect(repeated?.state.participants).toHaveLength(3);
    expect(repeated?.participantToken).not.toBe(first?.participantToken);
    expect(await verifyChain(buggyStore.eventsFor(buggyCreated.incidentId))).toBe(true);
  });

  it('keeps old telemetry timestamps normally and makes delayed data appear current only in fake-live mode', async () => {
    const healthyStore = makeStore();
    await healthyStore.create(createInput('create-stale-default-001'));
    const oldUpdate = await healthyStore.publishTelemetry(
      topic('flytbase', 'drone-a', 'global_position'),
      { position: { latitude: 18, longitude: 73 } },
      1,
    );
    expect(oldUpdate[0].value.ts).toBe(1);

    const store = makeStore('fake-live');
    const created = await store.create(createInput('create-fake-live-001'));
    const updates = await store.publishTelemetry(
      topic('flytbase', 'drone-a', 'global_position'),
      { position: { latitude: 18, longitude: 73 } },
      1,
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].value.ts).toBeGreaterThan(1);
    expect(store.getState(created.incidentId)?.telemetry['drone-a']?.global_position?.ts).toBe(updates[0].value.ts);
  });

  it('points drone video at itself normally and at another incident drone in wrong-drone mode', async () => {
    const healthy = await makeStore().create(createInput('create-video-default-001'));
    expect(healthy.state.telemetry['drone-a']?.video?.payload).toMatchObject({
      url: `/api/incidents/${healthy.incidentId}/video/drone-a/whep`,
    });

    const buggyStore = makeStore('wrong-drone');
    const buggy = await buggyStore.create(createInput('create-video-bug-001'));
    expect(buggy.state.telemetry['drone-a']?.video?.payload).toMatchObject({
      url: `/api/incidents/${buggy.incidentId}/video/drone-b/whep`,
    });
  });

  it('filters private socket state normally and injects leak and replay duplicates only when selected', async () => {
    const store = makeStore();
    const created = await store.create(createInput('create-socket-bugs-001'));
    const joinToken = created.joinUrl.split('/').pop()!;
    const ada = await store.join(joinToken, 'join-socket-bugs-001', 'Ada', 'firefighter');
    const cara = await store.join(joinToken, 'join-socket-bugs-002', 'Cara', 'police');
    const adaIdentity = store.authenticate(ada!.participantToken)!;
    const caraIdentity = store.authenticate(cara!.participantToken)!;
    const ownerIdentity = store.authenticate(created.ownerToken)!;
    const privateState = await store.postMessage(ownerIdentity, 'message-socket-bugs-001', 'Private', {
      type: 'direct',
      participantId: adaIdentity.participantId,
    });
    const normal = socketStateForParticipant(privateState!, caraIdentity.participantId, null, false);
    const leaked = socketStateForParticipant(privateState!, caraIdentity.participantId, 'leak', false);
    expect(normal.messages).toHaveLength(0);
    expect(leaked.messages.map((message) => message.text)).toEqual(['Private']);

    const replay = socketStateForParticipant(privateState!, adaIdentity.participantId, 'replay-dupe', true);
    expect(replay.messages).toHaveLength(2);
    expect(replay.messages[0].id).toBe(replay.messages[1].id);
    expect(socketStateForParticipant(privateState!, adaIdentity.participantId, 'replay-dupe', false).messages).toHaveLength(1);
  });
});
