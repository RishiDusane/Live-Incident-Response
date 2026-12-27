import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { createApp } from '../src/app';

const OPERATOR_KEY = 'test-operator-key';
const apps: Array<ReturnType<typeof createApp>> = [];
const tempDirs: string[] = [];

function makeApp(dataDir: string) {
  const instance = createApp({
    simSharedSecret: 'sim-secret',
    simUrl: 'http://127.0.0.1:1',
    corsOrigin: ['*'],
    orgId: 'flytbase',
    videoApiUrl: 'http://127.0.0.1:1',
    videoRtspInternal: 'rtsp://localhost:8554',
    videoWhepPublicUrl: 'http://localhost:8889',
    videoSampleFiles: [],
    operatorKey: OPERATOR_KEY,
    incidentDataDir: dataDir,
  });
  apps.push(instance);
  return instance;
}

function newDataDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'lir-incidents-'));
  tempDirs.push(directory);
  return directory;
}

async function connect(url: string, namespace: string, auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`${url}${namespace}`, { auth, transports: ['websocket'], reconnection: false });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.io.close();
    if (app.httpServer.listening) await new Promise<void>((resolve) => app.httpServer.close(() => resolve()));
  }
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('incident access and durable event store', () => {
  it('creates, joins idempotently, scopes tokens, leaves, and rejects ended invite links', async () => {
    const dataDir = newDataDir();
    const app = makeApp(dataDir);
    expect((await request(app.app).post('/api/incidents').send({ clientId: 'create-test-001' })).status).toBe(401);
    expect((await request(app.app).get('/api/devices')).status).toBe(401);

    const createdResponse = await request(app.app)
      .post('/api/incidents')
      .set('x-operator-key', OPERATOR_KEY)
      .send({ clientId: 'create-test-001', title: 'Ridge search', location: { latitude: 19, longitude: 72 } });
    expect(createdResponse.status).toBe(201);
    const { incidentId, joinUrl, ownerToken } = createdResponse.body as { incidentId: string; joinUrl: string; ownerToken: string };
    const joinToken = joinUrl.split('/').pop()!;
    const ownerState = await request(app.app).get(`/api/incidents/${incidentId}`).set('authorization', `Bearer ${ownerToken}`);
    expect(ownerState.body.state.participants).toHaveLength(1);
    expect(ownerState.body.state.participants[0].role).toBe('commander');

    const firstJoin = await request(app.app).post('/api/incidents/join').send({
      joinToken,
      clientId: 'join-test-0001',
      name: 'Ada',
      role: 'firefighter',
    });
    const repeatedJoin = await request(app.app).post('/api/incidents/join').send({
      joinToken,
      clientId: 'join-test-0001',
      name: 'Changed name',
      role: 'police',
    });
    expect(firstJoin.status).toBe(200);
    expect(repeatedJoin.body.participantToken).toBe(firstJoin.body.participantToken);
    expect(repeatedJoin.body.state.participants).toHaveLength(2);
    expect(repeatedJoin.body.state.participants[1].name).toBe('Ada');
    expect(JSON.stringify(repeatedJoin.body)).not.toContain('tokenHash');
    const reusedClientId = await request(app.app).post('/api/incidents/join').send({
      joinToken,
      clientId: 'create-test-001',
      name: 'Impersonation attempt',
      role: 'police',
    });
    expect(reusedClientId.status).toBe(409);

    const secondIncident = await request(app.app)
      .post('/api/incidents')
      .set('x-operator-key', OPERATOR_KEY)
      .send({ clientId: 'create-test-002', title: 'Second response' });
    expect(secondIncident.status).toBe(201);
    expect(
      (await request(app.app)
        .get(`/api/incidents/${secondIncident.body.incidentId}`)
        .set('authorization', `Bearer ${firstJoin.body.participantToken}`)).status,
    ).toBe(401);
    expect((await request(app.app).get(`/api/incidents/${incidentId}`)).status).toBe(401);

    await new Promise<void>((resolve) => app.httpServer.listen(0, resolve));
    const address = app.httpServer.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    await expect(connect(baseUrl, '/incident', {})).rejects.toThrow('incident token required');
    const participantSocket = await connect(baseUrl, '/incident', { token: firstJoin.body.participantToken });
    let connectedState: { state: { participants: Array<{ name: string; connected: boolean }> } } | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await request(app.app).get(`/api/incidents/${incidentId}`).set('authorization', `Bearer ${ownerToken}`);
      const currentState = response.body as { state: { participants: Array<{ name: string; connected: boolean }> } };
      connectedState = currentState;
      if (currentState.state.participants.find((person) => person.name === 'Ada')?.connected) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(connectedState?.state.participants.find((person) => person.name === 'Ada')?.connected).toBe(true);
    const nonOwnerEnd = await request(app.app)
      .post(`/api/incidents/${incidentId}/end`)
      .set('authorization', `Bearer ${firstJoin.body.participantToken}`)
      .send({ clientId: 'end-test-0001' });
    expect(nonOwnerEnd.status).toBe(403);

    const disconnected = new Promise<string>((resolve) => participantSocket.once('disconnect', resolve));
    const left = await request(app.app)
      .post(`/api/incidents/${incidentId}/leave`)
      .set('authorization', `Bearer ${firstJoin.body.participantToken}`)
      .send({ clientId: 'leave-test-0001' });
    expect(left.status).toBe(200);
    await expect(disconnected).resolves.toBe('io server disconnect');
    expect(left.body.state.participants.find((person: { name: string }) => person.name === 'Ada').leftAt).not.toBeNull();
    expect(
      (await request(app.app)
        .get(`/api/incidents/${incidentId}`)
        .set('authorization', `Bearer ${firstJoin.body.participantToken}`)).status,
    ).toBe(401);
    participantSocket.close();

    const ended = await request(app.app)
      .post(`/api/incidents/${incidentId}/end`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ clientId: 'end-test-0002' });
    expect(ended.body.state.status).toBe('ended');
    const rejectedJoin = await request(app.app).post('/api/incidents/join').send({
      joinToken,
      clientId: 'join-test-0002',
      name: 'Bea',
      role: 'paramedic',
    });
    expect(rejectedJoin.status).toBe(404);
  });

  it('gives late joiners a scoped summary and owners an ordered review after ending', async () => {
    const app = makeApp(newDataDir());
    const created = await request(app.app)
      .post('/api/incidents')
      .set('x-operator-key', OPERATOR_KEY)
      .send({ clientId: 'review-create-001', title: 'Review exercise' });
    const { incidentId, ownerToken, joinUrl } = created.body as { incidentId: string; ownerToken: string; joinUrl: string };
    const joinToken = joinUrl.split('/').pop()!;
    const ownerAuth = { authorization: `Bearer ${ownerToken}` };

    const existing = await request(app.app).post('/api/incidents/join').send({
      joinToken,
      clientId: 'review-join-0001',
      name: 'Bea',
      role: 'paramedic',
    });
    const beaId = existing.body.state.participants.find((person: { name: string }) => person.name === 'Bea').id;
    const boundary = await request(app.app)
      .post(`/api/incidents/${incidentId}/markers`)
      .set(ownerAuth)
      .send({
        clientId: 'review-marker-0001',
        id: 'review-boundary',
        name: 'River boundary',
        kind: 'boundary',
        geometry: { points: [{ latitude: 19, longitude: 72 }, { latitude: 19.1, longitude: 72 }, { latitude: 19, longitude: 72.1 }] },
        assigneeIds: [],
      });
    expect(boundary.status).toBe(200);
    const publicOrder = await request(app.app)
      .post(`/api/incidents/${incidentId}/orders`)
      .set(ownerAuth)
      .send({ clientId: 'review-order-0001', text: 'Search the north bank', audience: { type: 'all' } });
    expect(publicOrder.status).toBe(200);
    const privateOrder = await request(app.app)
      .post(`/api/incidents/${incidentId}/orders`)
      .set(ownerAuth)
      .send({ clientId: 'review-order-0002', text: 'Bea only', audience: { type: 'direct', participantId: beaId } });
    expect(privateOrder.status).toBe(200);
    expect((await request(app.app).get(`/api/incidents/${incidentId}/review`).set(ownerAuth)).status).toBe(409);

    const lateJoin = await request(app.app).post('/api/incidents/join').send({
      joinToken,
      clientId: 'review-join-0002',
      name: 'Ada',
      role: 'firefighter',
    });
    expect(lateJoin.status).toBe(200);
    expect(lateJoin.body.lateJoinSummary.boundaries.map((marker: { name: string }) => marker.name)).toContain('River boundary');
    expect(lateJoin.body.lateJoinSummary.unackedOrders.map((order: { text: string }) => order.text)).toContain('Search the north bank');
    expect(lateJoin.body.lateJoinSummary.unackedOrders.map((order: { text: string }) => order.text)).not.toContain('Bea only');
    expect(lateJoin.body.lateJoinSummary.recent.map((event: { text: string }) => event.text)).toContain('Order: Search the north bank');
    expect(lateJoin.body.lateJoinSummary.recent.map((event: { text: string }) => event.text)).not.toContain('Order: Bea only');

    const ended = await request(app.app)
      .post(`/api/incidents/${incidentId}/end`)
      .set(ownerAuth)
      .send({ clientId: 'review-end-0001' });
    expect(ended.body.state.status).toBe('ended');
    const lateAuth = { authorization: `Bearer ${lateJoin.body.participantToken}` };
    expect((await request(app.app).get(`/api/incidents/${incidentId}/review`).set(lateAuth)).status).toBe(403);

    const review = await request(app.app).get(`/api/incidents/${incidentId}/review`).set(ownerAuth);
    expect(review.status).toBe(200);
    const events = review.body.events as Array<{ seq: number; type: string; actorId: string; actorName: string; text: string }>;
    expect(events.every((event, index) => index === 0 || event.seq > events[index - 1].seq)).toBe(true);
    expect(events.find((event) => event.type === 'order.post' && event.text === 'Order: Search the north bank')?.actorName).toBe('Incident owner');
    expect(events.find((event) => event.type === 'participant.joined' && event.actorName === 'Ada')?.actorId).toBe(
      lateJoin.body.state.participants.find((person: { name: string }) => person.name === 'Ada').id,
    );
    const lastSeq = ended.body.state.lastSeq;
    const afterReview = await request(app.app).get(`/api/incidents/${incidentId}`).set(ownerAuth);
    expect(afterReview.body.state.lastSeq).toBe(lastSeq);
  });

  it('requires an operator key for the legacy cockpit socket and reconstructs incidents after restart', async () => {
    const dataDir = newDataDir();
    const first = makeApp(dataDir);
    const created = await request(first.app)
      .post('/api/incidents')
      .set('x-operator-key', OPERATOR_KEY)
      .send({ clientId: 'persist-test-001', title: 'Persistent incident' });
    expect(created.status).toBe(201);
    const { incidentId, ownerToken } = created.body as { incidentId: string; ownerToken: string };

    await new Promise<void>((resolve) => first.httpServer.listen(0, resolve));
    const address = first.httpServer.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    await expect(connect(baseUrl, '/', {})).rejects.toThrow('operator key required');
    const operatorSocket = await connect(baseUrl, '/', { operatorKey: OPERATOR_KEY });
    operatorSocket.close();
    first.io.close();
    if (first.httpServer.listening) await new Promise<void>((resolve) => first.httpServer.close(() => resolve()));

    const restarted = makeApp(dataDir);
    const recovered = await request(restarted.app)
      .get(`/api/incidents/${incidentId}`)
      .set('authorization', `Bearer ${ownerToken}`);
    expect(recovered.status).toBe(200);
    expect(recovered.body.state.title).toBe('Persistent incident');
    expect(recovered.body.state.lastSeq).toBe(1);
  });
});
