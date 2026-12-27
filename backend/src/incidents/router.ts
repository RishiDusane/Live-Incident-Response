import { Router } from 'express';
import express from 'express';
import type { Request, Response } from 'express';
import type { Namespace } from 'socket.io';
import { timingSafeEqual } from 'node:crypto';
import { ROLES } from '@cockpit/protocol';
import { canSeeEvent, filterState, lateJoinSummary, summarizeEvent } from '@cockpit/protocol';
import type { Audience, IncidentState, MarkerGeometry, MarkerKind } from '@cockpit/protocol';
import { IdempotencyConflictError, IncidentStore } from './store.js';
import { publishIncidentState } from './broadcast.js';

function clientId(value: unknown): string | null {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128 ? value : null;
}

function operatorAuthorized(req: Request, key: string): boolean {
  const supplied = Buffer.from(req.header('x-operator-key') ?? '');
  const expected = Buffer.from(key);
  return supplied.length === expected.length && supplied.length > 0 && timingSafeEqual(supplied, expected);
}

function bearer(req: Request): string | null {
  const header = req.header('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

function failure(res: Response, error: unknown) {
  const message = error instanceof Error ? error.message : 'incident request failed';
  return res.status(error instanceof IdempotencyConflictError ? 409 : 500).json({ error: message });
}

function validAudience(value: unknown, state: IncidentState, senderId: string): Audience | null {
  if (value === undefined || (value && typeof value === 'object' && (value as { type?: unknown }).type === 'all')) {
    return { type: 'all' };
  }
  if (!value || typeof value !== 'object') return null;
  const audience = value as { type?: unknown; participantId?: unknown; participantIds?: unknown };
  const ids = audience.type === 'direct' && typeof audience.participantId === 'string'
    ? [audience.participantId]
    : audience.type === 'group' && Array.isArray(audience.participantIds) &&
      audience.participantIds.every((id): id is string => typeof id === 'string')
      ? audience.participantIds
      : null;
  if (!ids || ids.length === 0 || new Set(ids).size !== ids.length) return null;
  const active = new Set(state.participants.filter((person) => person.leftAt === null).map((person) => person.id));
  if (!ids.every((id) => id !== senderId && active.has(id))) return null;
  return audience.type === 'direct'
    ? { type: 'direct', participantId: ids[0] }
    : { type: 'group', participantIds: ids };
}

function markerInput(value: unknown, state: IncidentState): {
  id: string;
  name: string;
  kind: MarkerKind;
  geometry: MarkerGeometry;
  assigneeIds: string[];
} | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const kinds: MarkerKind[] = ['point', 'boundary', 'area', 'sector', 'staging'];
  const kind = input.kind;
  const geometry = input.geometry as { points?: unknown; radiusM?: unknown } | undefined;
  if (!id || id.length > 128 || !name || name.length > 80 || typeof kind !== 'string' || !kinds.includes(kind as MarkerKind)) return null;
  if (!geometry || !Array.isArray(geometry.points) || geometry.points.length > 100) return null;
  const points = geometry.points as Array<{ latitude?: unknown; longitude?: unknown }>;
  if (!points.every((point) =>
    typeof point.latitude === 'number' && Number.isFinite(point.latitude) && point.latitude >= -90 && point.latitude <= 90 &&
    typeof point.longitude === 'number' && Number.isFinite(point.longitude) && point.longitude >= -180 && point.longitude <= 180,
  )) return null;
  const minPoints = kind === 'boundary' || kind === 'sector' ? 3 : 1;
  if (points.length < minPoints) return null;
  const radiusM = geometry.radiusM;
  if (radiusM !== undefined && (typeof radiusM !== 'number' || !Number.isFinite(radiusM) || radiusM <= 0 || radiusM > 100000)) return null;
  if (kind === 'area' && radiusM === undefined) return null;
  const assigneeIds = input.assigneeIds === undefined ? [] : input.assigneeIds;
  if (!Array.isArray(assigneeIds) || !assigneeIds.every((participantId) => typeof participantId === 'string')) return null;
  const active = new Set(state.participants.filter((person) => person.leftAt === null).map((person) => person.id));
  if (new Set(assigneeIds).size !== assigneeIds.length || !assigneeIds.every((participantId) => active.has(participantId))) return null;
  return {
    id,
    name,
    kind: kind as MarkerKind,
    geometry: {
      points: points.map((point) => ({ latitude: point.latitude as number, longitude: point.longitude as number })),
      ...(radiusM === undefined ? {} : { radiusM: radiusM as number }),
    },
    assigneeIds,
  };
}

export function incidentRouter(
  store: IncidentStore,
  operatorKey: string,
  io: Namespace,
  getDroneIds: () => Promise<string[]>,
  getRetainedTelemetry: () => Array<[string, unknown]>,
  videoWhepInternalUrl: string,
  isVideoEnabled: (deviceId: string) => boolean,
): Router {
  const router = Router();
  const publish = (state: IncidentState | null) => state ? publishIncidentState(io, store, state) : Promise.resolve();
  const visibleState = (state: IncidentState, participantId: string) =>
    filterState(store.getState(state.id) ?? state, participantId, false);

  router.post('/', async (req, res) => {
    if (!operatorAuthorized(req, operatorKey)) return res.status(401).json({ error: 'operator key required' });
    const id = clientId(req.body?.clientId);
    if (!id) return res.status(400).json({ error: 'clientId is required' });
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 120) : '';
    const location = req.body?.location;
    const latitude = Number(location?.latitude ?? 0);
    const longitude = Number(location?.longitude ?? 0);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: 'location must contain valid latitude and longitude' });
    }
    try {
      const droneIds = await getDroneIds();
      const initialTelemetry = getRetainedTelemetry().flatMap(([topic, payload]) => {
        const parts = topic.split('/');
        if (parts.length !== 4 || parts[2] !== 'telemetry' || !droneIds.includes(parts[1])) return [];
        return [{ deviceId: parts[1], attribute: parts[3], payload }];
      });
      const result = await store.create({
        clientId: id,
        title: title || 'Emergency response',
        location: { latitude, longitude, label: String(location?.label ?? '').slice(0, 120) },
        droneIds,
        initialTelemetry,
      });
      return res.status(201).json(result);
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post('/join', async (req, res) => {
    const id = clientId(req.body?.clientId);
    const joinToken = typeof req.body?.joinToken === 'string' ? req.body.joinToken : '';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const role = typeof req.body?.role === 'string' ? req.body.role.trim().slice(0, 40) : '';
    if (!id || !name || !ROLES.includes(role as (typeof ROLES)[number])) {
      return res.status(400).json({ error: 'clientId, name and valid role are required' });
    }
    try {
      const result = await store.join(joinToken, id, name, role);
      if (!result) return res.status(404).json({ error: 'join link is invalid or the incident has ended' });
      const identity = store.authenticate(result.participantToken);
      if (!identity) return res.status(500).json({ error: 'participant token could not be resolved' });
      await publish(result.state);
      const state = visibleState(result.state, identity.participantId);
      const summaryState = store.getState(state.id) ?? state;
      const summary = lateJoinSummary(store.eventsFor(state.id), summaryState, identity.participantId, Date.now(), store.bugMode === 'leak');
      return res.status(200).json({ ...result, state, lateJoinSummary: summary });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.get('/:incidentId/review', (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    if (!identity.owner) return res.status(403).json({ error: 'only the incident owner can review this record' });
    const state = store.getState(identity.incidentId);
    if (!state) return res.status(404).json({ error: 'incident not found' });
    if (state.status !== 'ended' || state.endedAt === null) return res.status(409).json({ error: 'review is available after the incident ends' });

    const participants = new Map(state.participants.map((participant) => [participant.id, participant.name]));
    const events = store.eventsFor(identity.incidentId)
      .filter((event) => canSeeEvent(identity.participantId, event, false))
      .map((event) => ({
        seq: event.seq,
        ts: event.ts,
        type: event.type,
        actorId: event.actorId,
        actorName: participants.get(event.actorId) ?? (event.actorId === 'system' ? 'System' : 'Unknown responder'),
        text: summarizeEvent(event),
      }));
    return res.json({ incidentId: state.id, endedAt: state.endedAt, events });
  });

  router.get('/:incidentId', (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const state = store.getState(identity.incidentId);
    if (!state) return res.status(404).json({ error: 'incident not found' });
    return res.json({ state: visibleState(state, identity.participantId), owner: identity.owner, participantId: identity.participantId });
  });

  router.post('/:incidentId/leave', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    if (!id) return res.status(400).json({ error: 'clientId is required' });
    try {
      const state = await store.leave(identity, id);
      if (!state) return res.status(403).json({ error: 'only an active participant can leave' });
      await publish(state);
      const sockets = await io.in(`incident:${identity.incidentId}`).fetchSockets();
      for (const socket of sockets) {
        const connectedIdentity = socket.data.identity as { participantId?: string } | undefined;
        if (connectedIdentity?.participantId === identity.participantId) socket.disconnect(true);
      }
      return res.json({ state: visibleState(state, identity.participantId) });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post('/:incidentId/position', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    const latitude = Number(req.body?.latitude);
    const longitude = Number(req.body?.longitude);
    if (!id || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: 'clientId and valid coordinates are required' });
    }
    try {
      const state = await store.reportPosition(identity, id, latitude, longitude);
      if (!state) return res.status(403).json({ error: 'participant cannot report a position' });
      await publish(state);
      return res.json({ state: visibleState(state, identity.participantId) });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post('/:incidentId/end', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    if (!id) return res.status(400).json({ error: 'clientId is required' });
    try {
      const state = await store.end(identity, id);
      if (!state) return res.status(403).json({ error: 'only the incident owner can end it' });
      await publish(state);
      return res.json({ state });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post('/:incidentId/markers', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    const current = store.getState(identity.incidentId);
    const marker = current ? markerInput(req.body, current) : null;
    if (!id || !marker) return res.status(400).json({ error: 'clientId and valid marker details are required' });
    try {
      const state = await store.upsertMarker(identity, id, marker);
      if (!state) return res.status(403).json({ error: 'only an active participant can edit markers' });
      await publish(state);
      return res.json({ state: visibleState(state, identity.participantId) });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post('/:incidentId/messages', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const current = store.getState(identity.incidentId);
    const audience = current ? validAudience(req.body?.audience, current, identity.participantId) : null;
    if (!id || !text || text.length > 2000 || !audience) {
      return res.status(400).json({ error: 'clientId, message text (1-2000 characters), and valid audience are required' });
    }
    try {
      const state = await store.postMessage(identity, id, text, audience);
      if (!state) return res.status(403).json({ error: 'only an active participant can send messages' });
      await publish(state);
      return res.json({ state: visibleState(state, identity.participantId) });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post('/:incidentId/orders', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const current = store.getState(identity.incidentId);
    const audience = current ? validAudience(req.body?.audience, current, identity.participantId) : null;
    if (!id || !text || text.length > 1000 || !audience) {
      return res.status(400).json({ error: 'clientId, order text (1-1000 characters), and valid audience are required' });
    }
    try {
      const state = await store.postOrder(identity, id, text, audience);
      if (!state) return res.status(403).json({ error: 'only an active participant can send orders' });
      await publish(state);
      return res.json({ state: visibleState(state, identity.participantId) });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post('/:incidentId/orders/:orderId/ack', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    if (!id) return res.status(400).json({ error: 'clientId is required' });
    try {
      const state = await store.acknowledgeOrder(identity, id, req.params.orderId);
      if (!state) return res.status(403).json({ error: 'order is unavailable to this participant' });
      await publish(state);
      return res.json({ state: visibleState(state, identity.participantId) });
    } catch (error) {
      return failure(res, error);
    }
  });

  router.post(
    '/:incidentId/video/:deviceId/whep',
    express.text({ type: 'application/sdp', limit: '1mb' }),
    (req, res, next) => {
      if (req.is('application/sdp')) return next();
      return res.status(415).json({ error: 'WHEP offer must use application/sdp' });
    },
    async (req, res) => {
      const identity = store.authenticate(bearer(req) ?? '');
      if (!identity || identity.incidentId !== req.params.incidentId) {
        return res.status(401).json({ error: 'incident token required' });
      }
      const state = store.getState(identity.incidentId);
      if (!state?.droneIds.includes(req.params.deviceId) || !isVideoEnabled(req.params.deviceId)) {
        return res.status(404).json({ error: 'video stream not found in this incident' });
      }
      try {
        const upstream = await fetch(
          `${videoWhepInternalUrl}/${encodeURIComponent(req.params.deviceId)}/whep`,
          { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: req.body as string },
        );
        res.status(upstream.status);
        const contentType = upstream.headers.get('content-type');
        if (contentType) res.setHeader('content-type', contentType);
        return res.send(await upstream.text());
      } catch (error) {
        return res.status(502).json({ error: `video negotiation failed: ${(error as Error).message}` });
      }
    },
  );

  return router;
}
