import { Router } from 'express';
import express from 'express';
import type { Request, Response } from 'express';
import type { Namespace } from 'socket.io';
import { timingSafeEqual } from 'node:crypto';
import { ROLES } from '@cockpit/protocol';
import type { IncidentState } from '@cockpit/protocol';
import { IdempotencyConflictError, IncidentStore } from './store.js';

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
  const publish = (state: IncidentState | null) => {
    if (state) io.to(`incident:${state.id}`).emit('incident:state', state);
  };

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
      publish(result.state);
      return res.status(200).json(result);
    } catch (error) {
      return failure(res, error);
    }
  });

  router.get('/:incidentId', (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const state = store.getState(identity.incidentId);
    if (!state) return res.status(404).json({ error: 'incident not found' });
    return res.json({ state, owner: identity.owner, participantId: identity.participantId });
  });

  router.post('/:incidentId/leave', async (req, res) => {
    const identity = store.authenticate(bearer(req) ?? '');
    if (!identity || identity.incidentId !== req.params.incidentId) return res.status(401).json({ error: 'incident token required' });
    const id = clientId(req.body?.clientId);
    if (!id) return res.status(400).json({ error: 'clientId is required' });
    try {
      const state = await store.leave(identity, id);
      if (!state) return res.status(403).json({ error: 'only an active participant can leave' });
      publish(state);
      const sockets = await io.in(`incident:${identity.incidentId}`).fetchSockets();
      for (const socket of sockets) {
        const connectedIdentity = socket.data.identity as { participantId?: string } | undefined;
        if (connectedIdentity?.participantId === identity.participantId) socket.disconnect(true);
      }
      return res.json({ state });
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
      publish(state);
      return res.json({ state });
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
      publish(state);
      return res.json({ state });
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
